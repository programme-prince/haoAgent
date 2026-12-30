import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { stripVTControlCharacters } from "node:util";
import { withoutElectronRunAsNode } from "@haoagent/runtime";
import { appendFallbackRuntimePath } from "@haoagent/shared/local-executable";
import { OutboundSecretGuard } from "./outbound-secret-guard.js";
import { killProcessTreeBestEffort } from "./git-exec.js";
import {
  HOOK_EVENTS,
  CodedError,
  formatMessage,
  UserHookRuleSchema,
  type HookEventName,
  type HookExecutionLogEntry,
  type HookExecutionResult,
  type HooksConfigFile,
  type HooksConfigFileV2,
  type HookAuditEntry,
  type HookRiskLevel,
  type HookScope,
  type ObservationalHookEventName,
  type ResolvedUiLocale,
  type RuntimeType,
  type StoredHookRule,
  type UserHookRule,
  type UserHookRuleWithSource,
} from "@haoagent/shared";

export { HOOK_EVENTS, type HookEventName, type UserHookRule, type HooksConfigFile, type HookExecutionResult };

const DEFAULT_HOOK_TIMEOUT_MS = 30_000;
const MAX_EXECUTION_LOG = 50;
const MAX_OUTPUT_BYTES = 8 * 1024;
const VALID_HOOK_EVENT_SET = new Set<string>(HOOK_EVENTS);

export function buildHookSpawnEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const cleaned = withoutElectronRunAsNode(baseEnv);
  return appendFallbackRuntimePath(cleaned, {
    includeManagedNpm: false,
    includeBundledNode: true,
    requireExisting: true,
  });
}

export interface DispatchBeforePayload {
  kind: "turn" | "send_to_bot" | "dispatch_subsession" | "revision" | "automation" | "tool_free";
  runtimeType: RuntimeType;
  model?: string;
  botId: string;
  botName?: string;
  channelId: string;
  channelType?: "dm" | "group";
  projectId?: string;
  workspaceRoot?: string;
  cwd?: string;
  dispatchId?: string;
  subsessionTaskId?: string;
}

interface HookRunOptions {
  workspaceRoot?: string;
  signal?: AbortSignal;
  locale?: ResolvedUiLocale;
}

function captureOutput() {
  const buffer = Buffer.alloc(MAX_OUTPUT_BYTES);
  let bytes = 0;
  return {
    append(chunk: Buffer) {
      if (bytes > MAX_OUTPUT_BYTES) return;
      if (bytes + chunk.length <= MAX_OUTPUT_BYTES) chunk.copy(buffer, bytes);
      bytes += chunk.length;
    },
    // Never show a truncated stream where only part of a credential could remain.
    text: () => bytes > MAX_OUTPUT_BYTES ? "" : buffer.toString("utf8", 0, bytes),
  };
}

type HookMutation = Partial<Pick<StoredHookRule, "event" | "command" | "args" | "timeoutMs" | "enabled">>;
export type HookActor = string | { actor: string; offerId: string; proposedBy: string };

function migratedId(raw: unknown, index: number): string {
  return `user-migrated-${crypto.createHash("sha256").update(JSON.stringify([raw, index])).digest("hex").slice(0, 16)}`;
}

function riskForCommand(command: string, args: string[] = []): { riskLevel: HookRiskLevel; warnings: string[] } {
  const executable = command.split(/[\\/]/).at(-1)?.toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/, "") ?? "";
  const high = /^(?:rm|del|format|shutdown|reboot|curl|wget|powershell|pwsh|cmd|sudo|ssh|reg)$/.test(executable) ||
    /\b(?:invoke-expression|iex|remove-item|set-content|reg\s+delete)\b/i.test(args.join(" "));
  const medium = /^(?:git|npm|pnpm|yarn|python[\d.]*|node|bash|sh|zsh|fish|ruby|perl)$/.test(executable) ||
    /[\\/]/.test(command);
  return {
    riskLevel: high ? "high" : medium ? "medium" : "low",
    warnings: high ? ["potentially_destructive_or_network_capable"] : [],
  };
}

function readStoredHooksFile(filePath: string, scope: HookScope, workspaceRoot?: string, strict = false): StoredHookRule[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as HooksConfigFile | HooksConfigFileV2;
    if (!parsed || !Array.isArray(parsed.hooks)) throw new Error("invalid_hooks_file");
    const fileTime = fs.statSync(filePath).mtime.toISOString();
    const ids = new Set<string>();
    return parsed.hooks.flatMap((raw, index) => {
      if (!raw || !VALID_HOOK_EVENT_SET.has(raw.event) || typeof raw.command !== "string" || !raw.command.trim()) return [];
      // Read legacy files using the same coercions as the original execution path.
      const rule: UserHookRule = {
        event: raw.event,
        command: raw.command.trim(),
        ...(Array.isArray(raw.args) ? { args: raw.args.filter((arg) => typeof arg === "string") } : {}),
        ...(typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs)
          ? { timeoutMs: Math.min(120_000, Math.max(500, Math.round(raw.timeoutMs))) }
          : {}),
        enabled: raw.enabled === undefined || Boolean(raw.enabled),
      };
      const source: Partial<StoredHookRule> = parsed.version === 2 ? raw : {};
      const id = typeof source.id === "string" && source.id.trim() && !ids.has(source.id) ? source.id : migratedId(raw, index);
      ids.add(id);
      const risk = riskForCommand(rule.command, rule.args);
      return [{
        ...rule,
        id,
        scope,
        ...(workspaceRoot ? { workspaceRoot } : {}),
        createdBy: typeof source.createdBy === "string" && source.createdBy.trim() ? source.createdBy : "user-migrated",
        createdAt: source.createdAt && Number.isFinite(Date.parse(source.createdAt)) ? source.createdAt : fileTime,
        updatedAt: source.updatedAt && Number.isFinite(Date.parse(source.updatedAt)) ? source.updatedAt : fileTime,
        revision: Number.isSafeInteger(source.revision) && Number(source.revision) > 0 ? Number(source.revision) : 1,
        enabled: rule.enabled !== false,
        riskLevel: risk.riskLevel,
      } satisfies StoredHookRule];
    });
  } catch (err) {
    if (strict && (err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return [];
  }
}

function ruleFromStored(hook: UserHookRule): UserHookRule {
  const { event, command, args, timeoutMs, enabled } = hook;
  return { event, command, args, timeoutMs, enabled };
}

export function storedHookFingerprint(hook?: StoredHookRule): string | undefined {
  if (!hook) return undefined;
  return crypto.createHash("sha256").update(JSON.stringify([
    hook.id, hook.scope, hook.workspaceRoot, hook.revision, hook.createdBy, hook.createdAt, hook.updatedAt,
    hook.event, hook.command, hook.args, hook.enabled, hook.timeoutMs,
  ])).digest("hex");
}

function writeAtomic(file: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function normalizeWorkspaceKey(workspaceRoot: string): string {
  const resolved = path.resolve(workspaceRoot);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function listRegisteredHookWorkspaces(db: DatabaseSync): string[] {
  const roots = db.prepare(`
    SELECT root FROM projects WHERE root <> '' AND COALESCE(host_id, '') = ''
    UNION
    SELECT workspace_root AS root FROM channels WHERE workspace_root <> '' AND COALESCE(host_id, '') = ''
  `).all() as Array<{ root: string }>;
  return roots.map(({ root }) => root).filter((root) => path.isAbsolute(root));
}

export function isRegisteredHookWorkspace(db: DatabaseSync, workspaceRoot: string): boolean {
  if (!path.isAbsolute(workspaceRoot)) return false;
  const key = normalizeWorkspaceKey(workspaceRoot);
  return listRegisteredHookWorkspaces(db).some((root) => normalizeWorkspaceKey(root) === key);
}

export function validateHookRules(rules: unknown): { ok: true; rules: UserHookRule[] } | { ok: false; error: string } {
  if (!Array.isArray(rules)) return { ok: false, error: "hooks must be an array" };
  const cleaned: UserHookRule[] = [];
  for (let i = 0; i < rules.length; i++) {
    const raw = rules[i];
    if (!raw || typeof raw !== "object") return { ok: false, error: `hooks[${i}] must be an object` };
    const r = raw as Record<string, unknown>;
    if (typeof r.event !== "string" || !VALID_HOOK_EVENT_SET.has(r.event)) {
      return { ok: false, error: `hooks[${i}].event is invalid` };
    }
    if (typeof r.command !== "string" || !r.command.trim()) {
      return { ok: false, error: `hooks[${i}].command must be non-empty` };
    }
    let args: string[] | undefined;
    if (r.args !== undefined) {
      if (!Array.isArray(r.args) || r.args.some((a) => typeof a !== "string")) {
        return { ok: false, error: `hooks[${i}].args must be an array of strings` };
      }
      args = r.args as string[];
    }
    let timeoutMs: number | undefined;
    if (r.timeoutMs !== undefined) {
      if (typeof r.timeoutMs !== "number" || !Number.isFinite(r.timeoutMs)) {
        return { ok: false, error: `hooks[${i}].timeoutMs must be a number` };
      }
      timeoutMs = Math.min(120_000, Math.max(500, Math.round(r.timeoutMs)));
    }
    const enabled = r.enabled === undefined ? true : Boolean(r.enabled);
    cleaned.push({
      event: r.event as HookEventName,
      command: r.command.trim(),
      ...(args && args.length > 0 ? { args } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      enabled,
    });
  }
  return { ok: true, rules: cleaned };
}

/**
 * Cross-platform user lifecycle hooks runner (`<dataDir>/hooks.json` and
 * explicitly trusted project `<workspace>/.haoagent/hooks.json`).
 *
 * Security invariants:
 * - Untrusted project hooks are NEVER executed.
 * - Spawns commands directly with `shell: false` and strict timeout.
 * - Only dispatch.before can block the requested operation.
 * - Execution logs omit stdin and successful output. Dispatch failures can include
 *   a short diagnostic from the hook process.
 */
export class UserHooksRunner {
  private readonly globalHooksPath: string;
  private readonly trustedWorkspaces = new Map<string, string>();
  private globalAllRules: StoredHookRule[] = [];
  private hasGlobalDispatchHooks = false;
  private readonly executionLog: HookExecutionLogEntry[] = [];
  private readonly auditPath: string;
  private readonly journalPath: string;
  private onEmit?: (event: HookEventName, channelId?: string, failed?: boolean) => void;
  private readonly outputGuard: OutboundSecretGuard;

  constructor(options: {
    globalHooksPath: string;
    trustedWorkspaces?: string[];
    onEmit?: (event: HookEventName, channelId?: string, failed?: boolean) => void;
    outputGuard?: OutboundSecretGuard;
  }) {
    this.globalHooksPath = options.globalHooksPath;
    this.auditPath = `${options.globalHooksPath}.audit.json`;
    this.journalPath = `${options.globalHooksPath}.pending.json`;
    this.onEmit = options.onEmit;
    this.outputGuard = options.outputGuard ?? new OutboundSecretGuard();
    for (const ws of options.trustedWorkspaces ?? []) {
      const trimmed = ws.trim();
      if (trimmed) this.trustedWorkspaces.set(normalizeWorkspaceKey(trimmed), path.resolve(trimmed));
    }
    try {
      this.recoverPendingChange();
    } catch (err) {
      console.warn("[UserHooksRunner] Could not recover pending hook change", (err as NodeJS.ErrnoException).code ?? "invalid journal");
    }
    this.reload();
  }

  setOnEmit(cb?: (event: HookEventName, channelId?: string, failed?: boolean) => void): void {
    this.onEmit = cb;
  }

  trustWorkspace(workspaceRoot: string, persist?: (workspaces: string[]) => void): void {
    const resolved = path.resolve(workspaceRoot);
    this.workspaceHookPath(resolved);
    const key = normalizeWorkspaceKey(resolved);
    if (persist) {
      const next = new Map(this.trustedWorkspaces);
      next.set(key, resolved);
      persist([...next.values()]);
    }
    this.trustedWorkspaces.set(key, resolved);
  }

  untrustWorkspace(workspaceRoot: string, persist?: (workspaces: string[]) => void): boolean {
    const key = normalizeWorkspaceKey(workspaceRoot);
    if (!this.trustedWorkspaces.has(key)) return false;
    if (persist) {
      const next = new Map(this.trustedWorkspaces);
      next.delete(key);
      persist([...next.values()]);
    }
    return this.trustedWorkspaces.delete(key);
  }

  isWorkspaceTrusted(workspaceRoot: string): boolean {
    return this.trustedWorkspaces.has(normalizeWorkspaceKey(workspaceRoot));
  }

  listTrustedWorkspaces(): string[] {
    return [...this.trustedWorkspaces.values()].sort((a, b) => a.localeCompare(b));
  }

  assertWorkspaceAvailable(workspaceRoot: string): void {
    this.resolveHookPath("workspace", workspaceRoot);
  }

  reload(): number {
    this.globalAllRules = readStoredHooksFile(this.globalHooksPath, "global");
    this.hasGlobalDispatchHooks = this.globalAllRules.some(rule => rule.enabled && rule.event === "dispatch.before");
    return this.globalAllRules.length;
  }

  saveGlobalRules(rules: unknown): UserHookRule[] {
    const validation = validateHookRules(rules);
    if (!validation.ok) throw new CodedError("hooks.invalidRule", undefined, 400);
    const existing = readStoredHooksFile(this.globalHooksPath, "global", undefined, true);
    const now = new Date().toISOString();
    const unmatched = new Set(existing);
    const sameRule = (a: UserHookRule, b: UserHookRule) => JSON.stringify({ ...ruleFromStored(a), args: a.args ?? [] }) ===
      JSON.stringify({ ...ruleFromStored(b), args: b.args ?? [] });
    const previous = validation.rules.map((rule) => {
      const match = [...unmatched].find((candidate) => sameRule(candidate, rule));
      if (match) unmatched.delete(match);
      return match;
    });
    const audit: HookAuditEntry[] = [];
    const next = validation.rules.map((rule, index): StoredHookRule => {
      if (previous[index]) return previous[index];
      const before = [...unmatched].find((candidate) =>
        candidate.event === rule.event && candidate.command === rule.command &&
        JSON.stringify(candidate.args ?? []) === JSON.stringify(rule.args ?? []));
      if (before) unmatched.delete(before);
      const after: StoredHookRule = {
        ...rule,
        id: before?.id ?? `hook_${crypto.randomUUID()}`,
        scope: "global",
        createdBy: before?.createdBy ?? "user:rest",
        createdAt: before?.createdAt ?? now,
        updatedAt: now,
        revision: (before?.revision ?? 0) + 1,
        enabled: rule.enabled !== false,
        riskLevel: riskForCommand(rule.command, rule.args).riskLevel,
      };
      audit.push(this.auditEntry(before ? "update" : "create", "user:rest", before, after));
      return after;
    });
    for (const before of unmatched) audit.push(this.auditEntry("delete", "user:rest", before));
    this.persist(this.globalHooksPath, next, audit);
    return this.listGlobalRules();
  }

  listStoredHooks(workspaceRoot?: string): StoredHookRule[] {
    const out = readStoredHooksFile(this.globalHooksPath, "global");
    out.push(...this.listWorkspaceHooks(workspaceRoot));
    return out;
  }

  private listWorkspaceHooks(workspaceRoot?: string): StoredHookRule[] {
    if (!workspaceRoot || !this.isWorkspaceTrusted(workspaceRoot)) return [];
    try {
      const resolved = path.resolve(workspaceRoot);
      return readStoredHooksFile(this.workspaceHookPath(resolved), "workspace", resolved);
    } catch {
      return [];
    }
  }

  validateHook(rule: unknown): { ok: true; rule: UserHookRule; riskLevel: HookRiskLevel; warnings: string[] } | { ok: false; error: string } {
    const validation = UserHookRuleSchema.safeParse(rule);
    if (!validation.success) return { ok: false, error: validation.error.issues[0]?.path.join(".") || "rule" };
    const normalized = validation.data;
    const risk = riskForCommand(normalized.command, normalized.args);
    return { ok: true, rule: normalized, ...risk };
  }

  createHook(params: { scope: HookScope; workspaceRoot?: string; rule: unknown; actor: HookActor }): StoredHookRule {
    const validation = this.validateHook(params.rule);
    if (!validation.ok) throw new CodedError("hooks.invalidRule", undefined, 400);
    const file = this.resolveHookPath(params.scope, params.workspaceRoot);
    const workspaceRoot = params.scope === "workspace" && params.workspaceRoot ? path.resolve(params.workspaceRoot) : undefined;
    const existing = readStoredHooksFile(file, params.scope, workspaceRoot, true);
    const now = new Date().toISOString();
    const stored: StoredHookRule = {
      ...validation.rule,
      id: `hook_${crypto.randomUUID()}`,
      scope: params.scope,
      ...(workspaceRoot ? { workspaceRoot } : {}),
      createdBy: typeof params.actor === "string" ? params.actor : params.actor.proposedBy,
      createdAt: now,
      updatedAt: now,
      revision: 1,
      enabled: validation.rule.enabled !== false,
      riskLevel: validation.riskLevel,
    };
    this.persist(file, [...existing, stored], [this.auditEntry("create", params.actor, undefined, stored)]);
    return stored;
  }

  updateHook(id: string, patch: HookMutation, expectedRevision: number | undefined, actor: HookActor, workspaceRoot?: string): StoredHookRule {
    return this.changeHook("update", id, patch, expectedRevision, actor, workspaceRoot);
  }

  private changeHook(action: "update" | "enable" | "disable", id: string, patch: HookMutation, expectedRevision: number | undefined, actor: HookActor, workspaceRoot?: string): StoredHookRule {
    const found = this.findStoredHook(id, workspaceRoot);
    if (!found) throw new CodedError("hooks.notFound", undefined, 404);
    if (expectedRevision !== undefined && found.hook.revision !== expectedRevision) throw new CodedError("hooks.conflict", undefined, 409);
    const validation = action === "update" ? this.validateHook({ ...found.hook, ...patch }) : null;
    if (validation && !validation.ok) throw new CodedError("hooks.invalidRule", undefined, 400);
    const next: StoredHookRule = {
      ...found.hook, ...validation?.rule,
      updatedAt: new Date().toISOString(),
      revision: found.hook.revision + 1,
      enabled: action === "update" ? validation?.rule.enabled !== false : action === "enable",
      riskLevel: validation?.riskLevel ?? found.hook.riskLevel,
    };
    const rules = found.rules.map((rule) => rule.id === id ? next : rule);
    this.persist(found.file, rules, [this.auditEntry(action, actor, found.hook, next)]);
    return next;
  }

  deleteHook(id: string, expectedRevision: number | undefined, actor: HookActor, workspaceRoot?: string): void {
    const found = this.findStoredHook(id, workspaceRoot);
    if (!found) throw new CodedError("hooks.notFound", undefined, 404);
    if (expectedRevision !== undefined && found.hook.revision !== expectedRevision) throw new CodedError("hooks.conflict", undefined, 409);
    this.persist(found.file, found.rules.filter((rule) => rule.id !== id), [this.auditEntry("delete", actor, found.hook)]);
  }

  setHookEnabled(id: string, enabled: boolean, expectedRevision: number | undefined, actor: HookActor, workspaceRoot?: string): StoredHookRule {
    return this.changeHook(enabled ? "enable" : "disable", id, {}, expectedRevision, actor, workspaceRoot);
  }

  restoreHook(entry: HookAuditEntry, actor: string): StoredHookRule {
    const snapshot = entry.before;
    if (!snapshot) throw new CodedError("hooks.notFound", undefined, 404);
    const file = this.resolveHookPath(snapshot.scope, snapshot.workspaceRoot);
    const rules = readStoredHooksFile(file, snapshot.scope, snapshot.workspaceRoot, true);
    const current = rules.find((rule) => rule.id === snapshot.id);
    if (storedHookFingerprint(current) !== storedHookFingerprint(entry.after)) throw new CodedError("hooks.conflict", undefined, 409);
    const latest = this.getAudit(500).find((row) => row.hookId === snapshot.id &&
      row.scope === snapshot.scope && row.workspaceRoot === snapshot.workspaceRoot);
    if (latest?.id !== entry.id) throw new CodedError("hooks.conflict", undefined, 409);
    const restored = {
      ...snapshot,
      riskLevel: riskForCommand(snapshot.command, snapshot.args).riskLevel,
      updatedAt: new Date().toISOString(),
      revision: (latest.revision ?? snapshot.revision) + 1,
    };
    const next = current ? rules.map((rule) => rule.id === restored.id ? restored : rule) : [...rules, restored];
    this.persist(file, next, [this.auditEntry("restore", actor, current, restored)]);
    return restored;
  }

  getAudit(limit = 100, strict = false): HookAuditEntry[] {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.auditPath, "utf8")) as unknown;
      if (!Array.isArray(parsed)) throw new Error("invalid_hook_audit");
      const bounded = Math.max(1, Math.min(500, Number.isFinite(limit) ? Math.floor(limit) : 100));
      return parsed.slice(-bounded).reverse() as HookAuditEntry[];
    } catch (err) {
      if (strict && (err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      return [];
    }
  }

  private resolveHookPath(scope: HookScope, workspaceRoot?: string): string {
    if (scope === "global") return this.globalHooksPath;
    if (!workspaceRoot || !this.isWorkspaceTrusted(workspaceRoot)) throw new CodedError("hooks.workspaceNotTrusted", undefined, 403);
    return this.workspaceHookPath(workspaceRoot);
  }

  private workspaceHookPath(workspaceRoot: string): string {
    const root = path.resolve(workspaceRoot);
    let canonical: string;
    try {
      canonical = fs.realpathSync.native(root);
      if (!fs.statSync(canonical).isDirectory()) throw new Error("workspace root is not a directory");
    } catch {
      throw new CodedError("hooks.unsafePath", undefined, 400);
    }
    if (normalizeWorkspaceKey(canonical) !== normalizeWorkspaceKey(root)) throw new CodedError("hooks.unsafePath", undefined, 400);
    const directory = path.join(root, ".haoagent");
    const file = path.join(directory, "hooks.json");
    const dirStat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (dirStat && !dirStat.isDirectory()) throw new CodedError("hooks.unsafePath", undefined, 400);
    const fileStat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (fileStat && !fileStat.isFile()) throw new CodedError("hooks.unsafePath", undefined, 400);
    return file;
  }

  private auditEntry(action: HookAuditEntry["action"], actor: HookActor, before?: StoredHookRule, after?: StoredHookRule): HookAuditEntry {
    const hook = (after ?? before)!;
    return {
      id: `aud_${crypto.randomUUID()}`, hookId: hook.id, action,
      ...(typeof actor === "string" ? { actor } : actor),
      at: new Date().toISOString(), scope: hook.scope, workspaceRoot: hook.workspaceRoot,
      revision: hook.revision, before, after, result: "applied",
    };
  }

  private persist(file: string, rules: StoredHookRule[], audit: HookAuditEntry[]): void {
    this.recoverPendingChange();
    const entries = audit.length ? this.getAudit(500, true).reverse() : [];
    const previous = fs.existsSync(file) ? fs.readFileSync(file) : undefined;
    const payload: HooksConfigFileV2 = { version: 2, hooks: rules };
    const content = `${JSON.stringify(payload, null, 2)}\n`;
    if (audit.length) {
      writeAtomic(this.journalPath, JSON.stringify({ digest: this.hookFileDigest(content), entries: audit }));
    }
    try {
      writeAtomic(file, content);
      if (audit.length) writeAtomic(this.auditPath, `${JSON.stringify([...entries, ...audit].slice(-500), null, 2)}\n`);
    } catch (err) {
      if (this.readHookFileDigest(file) === this.hookFileDigest(content)) {
        if (previous) writeAtomic(file, previous);
        else fs.rmSync(file, { force: true });
      }
      fs.rmSync(this.journalPath, { force: true });
      throw err;
    }
    fs.rmSync(this.journalPath, { force: true });
    this.reload();
  }

  private hookFileDigest(content: string | Buffer): string {
    return crypto.createHash("sha256").update(content).digest("hex");
  }

  private readHookFileDigest(file: string): string | undefined {
    return fs.existsSync(file) ? this.hookFileDigest(fs.readFileSync(file)) : undefined;
  }

  private recoverPendingChange(): void {
    if (!fs.existsSync(this.journalPath)) return;
    const journal = JSON.parse(fs.readFileSync(this.journalPath, "utf8")) as { digest: string; entries: HookAuditEntry[] };
    const first = journal.entries[0];
    const file = first.scope === "global" ? this.globalHooksPath : this.workspaceHookPath(first.workspaceRoot!);
    if (this.readHookFileDigest(file) === journal.digest) {
      const existing = this.getAudit(500, true).reverse();
      const ids = new Set(existing.map((entry) => entry.id));
      const entries = [...existing, ...journal.entries.filter((entry) => !ids.has(entry.id))];
      writeAtomic(this.auditPath, `${JSON.stringify(entries.slice(-500), null, 2)}\n`);
    }
    fs.rmSync(this.journalPath, { force: true });
  }

  private findStoredHook(id: string, workspaceRoot?: string): { hook: StoredHookRule; rules: StoredHookRule[]; file: string } | null {
    const scope = workspaceRoot ? "workspace" : "global";
    const file = this.resolveHookPath(scope, workspaceRoot);
    const rules = readStoredHooksFile(file, scope, workspaceRoot ? path.resolve(workspaceRoot) : undefined, true);
    const hook = rules.find((rule) => rule.id === id);
    return hook ? { hook, rules, file } : null;
  }

  listGlobalRules(): UserHookRule[] {
    return this.globalAllRules.map(ruleFromStored);
  }

  listRules(event?: HookEventName, workspaceRoot?: string): UserHookRule[] {
    return this.activeHooks(event, workspaceRoot).map(ruleFromStored);
  }

  private activeHooks(event?: HookEventName, workspaceRoot?: string): StoredHookRule[] {
    return [...this.globalAllRules, ...this.listWorkspaceHooks(workspaceRoot)]
      .filter((rule) => rule.enabled && (!event || rule.event === event));
  }

  listRulesWithSource(workspaceRoot?: string): UserHookRuleWithSource[] {
    return [...this.globalAllRules, ...this.listWorkspaceHooks(workspaceRoot)]
      .map((hook) => ({ ...hook, source: hook.scope }));
  }

  getLog(limit = MAX_EXECUTION_LOG): HookExecutionLogEntry[] {
    const safeLimit = Math.min(MAX_EXECUTION_LOG, Math.max(1, Math.floor(limit)));
    return this.executionLog.slice(-safeLimit).reverse();
  }

  private pushLog(entry: HookExecutionLogEntry): void {
    this.executionLog.push(entry);
    if (this.executionLog.length > MAX_EXECUTION_LOG) {
      this.executionLog.splice(0, this.executionLog.length - MAX_EXECUTION_LOG);
    }
  }

  emit(
    event: ObservationalHookEventName,
    payload: Record<string, unknown>,
    options?: { workspaceRoot?: string }
  ): Promise<HookExecutionResult[]> {
    const rules = this.activeHooks(event, options?.workspaceRoot);
    return rules.length ? this.executeRules(event, rules, payload, options) : Promise.resolve([]);
  }

  /** Undefined means there is no active guard and no asynchronous work to await. */
  checkDispatchBefore(payload: DispatchBeforePayload, options?: HookRunOptions): Promise<void> | undefined {
    if (!this.mayCheckDispatchBefore(options?.workspaceRoot ?? null)) return;
    const event = "dispatch.before";
    const rules = this.activeHooks(event, options?.workspaceRoot);
    if (!rules.length) return;
    return this.executeRules(event, rules, { ...payload }, options).then((results) => {
      options?.signal?.throwIfAborted();
      const last = results.at(-1);
      if (last && !last.ok) {
        throw new CodedError("hooks.dispatchBlocked", {
          hookId: rules[results.length - 1].id,
          reason: last.error ?? formatMessage("hooks.exitCode", options?.locale, { code: last.exitCode ?? -1 }),
        }, 403, options?.locale);
      }
    });
  }

  /** Without a workspace argument, check whether any workspace could have a guard. */
  mayCheckDispatchBefore(workspaceRoot?: string | null): boolean {
    if (this.hasGlobalDispatchHooks) return true;
    if (!this.trustedWorkspaces.size) return false;
    return workspaceRoot === undefined || Boolean(workspaceRoot && this.isWorkspaceTrusted(workspaceRoot));
  }

  private async executeRules(
    event: HookEventName,
    rules: StoredHookRule[],
    payload: Record<string, unknown>,
    options?: HookRunOptions
  ): Promise<HookExecutionResult[]> {
    const serialized = JSON.stringify({ event, at: new Date().toISOString(), payload });
    const results: HookExecutionResult[] = [];
    const channelId = typeof payload.channelId === "string" ? payload.channelId : undefined;
    const blocking = event === "dispatch.before";
    let anyFailed = false;
    for (const rule of rules) {
      if (options?.signal?.aborted) break;
      const res = await this.runSingle(rule, serialized, blocking, options);
      if (!res.ok) anyFailed = true;
      this.pushLog({
        at: new Date().toISOString(),
        event,
        command: rule.command,
        hookId: rule.id,
        scope: rule.scope,
        ...(rule.args && rule.args.length > 0 ? { commandArgs: rule.args } : {}),
        ok: res.ok,
        exitCode: res.exitCode,
        ...(res.error ? { error: res.error } : {}),
        ...(options?.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
      });
      results.push(res);
      if (blocking && !res.ok) break;
    }
    try {
      this.onEmit?.(event, channelId, anyFailed);
    } catch {
      // Non-fatal observer error.
    }
    return results;
  }

  private runSingle(rule: UserHookRule, stdinJson: string, blocking: boolean, options?: HookRunOptions): Promise<HookExecutionResult> {
    const timeoutMs = Math.min(120_000, Math.max(500, rule.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS));
    const signal = options?.signal;
    const locale = options?.locale;
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stdout = blocking ? captureOutput() : undefined;
      const stderr = blocking ? captureOutput() : undefined;
      const processError = (error: unknown) => {
        if (!blocking) return error instanceof Error ? error.message : String(error);
        const code = (error as NodeJS.ErrnoException | null)?.code;
        const detail = typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : "UNKNOWN";
        return formatMessage("hooks.processError", locale, { detail });
      };
      const finish = (res: HookExecutionResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (stderr && stdout && !res.ok && res.exitCode !== null) {
          try {
            const envSecrets = Object.entries(process.env).flatMap(([name, value]) =>
              value && value.length >= 8 && /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API.?KEY|PRIVATE.?KEY/i.test(name) ? [value] : []);
            const summarize = (stream: ReturnType<typeof captureOutput>) => this.outputGuard
              .redact(stripVTControlCharacters(stream.text()), envSecrets)
              .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, 500);
            const output = summarize(stderr) || summarize(stdout);
            if (output) res.error = `${res.error} · ${output}`;
          } catch {
            // Reporting failures must still settle the denial with the exit reason.
          }
        }
        resolve(res);
      };
      let child: ReturnType<typeof spawn>;
      const stop = () => {
        try {
          if (blocking) killProcessTreeBestEffort(child);
          else child.kill();
        } catch {
          // The process may have already exited.
        }
        if (blocking) {
          child.unref();
          child.stdin?.destroy();
          child.stdout?.destroy();
          child.stderr?.destroy();
        }
      };
      const abort = () => {
        stop();
        finish({ command: rule.command, ok: false, exitCode: null, error: processError({ code: "ABORT_ERR" }) });
      };
      try {
        child = spawn(rule.command, rule.args ?? [], {
          shell: false,
          stdio: blocking ? ["pipe", "pipe", "pipe"] : ["pipe", "ignore", "ignore"],
          detached: blocking && process.platform !== "win32",
          windowsHide: true,
          env: buildHookSpawnEnv(process.env),
        });
      } catch (err) {
        finish({
          command: rule.command,
          ok: false,
          exitCode: null,
          error: processError(err),
        });
        return;
      }
      if (stdout && stderr) {
        const failReading = (error: Error) => {
          stop();
          finish({ command: rule.command, ok: false, exitCode: null, error: processError(error) });
        };
        child.stdout?.on("data", stdout.append);
        child.stderr?.on("data", stderr.append);
        child.stdout?.on("error", failReading);
        child.stderr?.on("error", failReading);
      }
      timer = setTimeout(() => {
        stop();
        finish({ command: rule.command, ok: false, exitCode: null,
          error: blocking ? formatMessage("hooks.timeout", locale, { ms: timeoutMs }) : "timeout" });
      }, timeoutMs);
      timer.unref?.();

      child.on("error", (err) => {
        finish({ command: rule.command, ok: false, exitCode: null, error: processError(err) });
      });
      child.on("close", (code, terminationSignal) => {
        const ok = code === 0 && !terminationSignal;
        const error = blocking && !ok
          ? terminationSignal
            ? formatMessage("hooks.signal", locale, { signal: terminationSignal })
            : formatMessage("hooks.exitCode", locale, { code: code ?? -1 })
          : undefined;
        finish({ command: rule.command, ok, exitCode: code, ...(error ? { error } : {}) });
      });
      signal?.addEventListener("abort", abort, { once: true });
      child.stdin?.on("error", () => {
        // Ignore async EPIPE when hook exits before consuming stdin.
      });
      try {
        child.stdin?.end(stdinJson);
      } catch {
        // Ignore broken pipe.
      }
    });
  }
}
