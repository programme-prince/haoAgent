import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  HOOK_EVENTS,
  type HookEventName,
  type HookExecutionLogEntry,
  type HookExecutionResult,
  type HooksConfigFile,
  type HooksConfigFileV2,
  type HookAuditEntry,
  type HookRiskLevel,
  type HookScope,
  type StoredHookRule,
  type UserHookRule,
  type UserHookRuleWithSource,
} from "@haoagent/shared";

export { HOOK_EVENTS, type HookEventName, type UserHookRule, type HooksConfigFile, type HookExecutionResult };

const DEFAULT_HOOK_TIMEOUT_MS = 30_000;
const MAX_EXECUTION_LOG = 50;
const VALID_HOOK_EVENT_SET = new Set<string>(HOOK_EVENTS);

type HookMutation = Partial<Pick<StoredHookRule, "event" | "command" | "args" | "timeoutMs" | "enabled">>;

function migratedId(raw: unknown, index: number): string {
  return `user-migrated-${crypto.createHash("sha256").update(JSON.stringify([raw, index])).digest("hex").slice(0, 16)}`;
}

function riskForCommand(command: string, args: string[] = []): { riskLevel: HookRiskLevel; warnings: string[] } {
  const text = `${command} ${args.join(" ")}`.toLowerCase();
  const high = /(^|[\\/])(?:rm|del|format|shutdown|reboot|curl|wget|powershell|pwsh|cmd)(\.exe)?\b|(?:invoke-expression|iex|remove-item|set-content|reg\s+delete)/i.test(text);
  const medium = /\b(?:git|npm|pnpm|yarn|python|node|bash|sh)\b/i.test(text);
  return {
    riskLevel: high ? "high" : medium ? "medium" : "low",
    warnings: high ? ["Command matches a potentially destructive or network-capable pattern."] : [],
  };
}

function readHooksFile(filePath: string): UserHookRule[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as HooksConfigFile;
    if (!parsed || !Array.isArray(parsed.hooks)) return [];
    return parsed.hooks
      .filter(
        (h): h is UserHookRule =>
          Boolean(
            h &&
              typeof h.event === "string" &&
              VALID_HOOK_EVENT_SET.has(h.event) &&
              typeof h.command === "string" &&
              h.command.trim()
          )
      )
      .map((h) => ({
        event: h.event,
        command: h.command.trim(),
        ...(Array.isArray(h.args) ? { args: h.args.filter((a): a is string => typeof a === "string") } : {}),
        ...(typeof h.timeoutMs === "number" && Number.isFinite(h.timeoutMs)
          ? { timeoutMs: Math.min(120_000, Math.max(500, Math.round(h.timeoutMs))) }
          : {}),
        ...(h.enabled !== undefined ? { enabled: Boolean(h.enabled) } : {}),
      }));
  } catch {
    return [];
  }
}

function readStoredHooksFile(filePath: string, scope: HookScope, workspaceRoot?: string): StoredHookRule[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as HooksConfigFile | HooksConfigFileV2;
    if (!parsed || !Array.isArray(parsed.hooks)) return [];
    const now = new Date().toISOString();
    return parsed.hooks.flatMap((raw, index) => {
      const validation = validateHookRules([raw]);
      if (!validation.ok || validation.rules.length === 0) return [];
      const rule = validation.rules[0];
      const source = raw as Partial<StoredHookRule>;
      const risk = riskForCommand(rule.command, rule.args);
      return [{
        ...rule,
        id: typeof source.id === "string" && source.id.trim() ? source.id : migratedId(raw, index),
        scope,
        ...(workspaceRoot ? { workspaceRoot } : {}),
        createdBy: typeof source.createdBy === "string" && source.createdBy.trim() ? source.createdBy : "user-migrated",
        createdAt: typeof source.createdAt === "string" ? source.createdAt : now,
        updatedAt: typeof source.updatedAt === "string" ? source.updatedAt : now,
        revision: Number.isInteger(source.revision) && Number(source.revision) > 0 ? Number(source.revision) : 1,
        enabled: rule.enabled !== false,
        riskLevel: source.riskLevel === "high" || source.riskLevel === "medium" || source.riskLevel === "low" ? source.riskLevel : risk.riskLevel,
      } satisfies StoredHookRule];
    });
  } catch {
    return [];
  }
}

export function normalizeWorkspaceKey(workspaceRoot: string): string {
  const resolved = path.resolve(workspaceRoot);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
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
 * - Hook failures never block or crash the main daemon flow.
 * - Execution log never records stdin payloads, stdout, or stderr.
 */
export class UserHooksRunner {
  private readonly globalHooksPath: string;
  private readonly trustedWorkspaces = new Map<string, string>();
  private readonly cachedRules = new Map<string, UserHookRule[]>();
  private globalAllRules: UserHookRule[] = [];
  private readonly executionLog: HookExecutionLogEntry[] = [];
  private readonly auditPath: string;
  private onEmit?: (event: HookEventName, channelId?: string, failed?: boolean) => void;

  constructor(options: {
    globalHooksPath: string;
    trustedWorkspaces?: string[];
    onEmit?: (event: HookEventName, channelId?: string, failed?: boolean) => void;
  }) {
    this.globalHooksPath = options.globalHooksPath;
    this.auditPath = `${options.globalHooksPath}.audit.json`;
    this.onEmit = options.onEmit;
    for (const ws of options.trustedWorkspaces ?? []) {
      const trimmed = ws.trim();
      if (trimmed) this.trustedWorkspaces.set(normalizeWorkspaceKey(trimmed), path.resolve(trimmed));
    }
    this.reload();
  }

  setOnEmit(cb?: (event: HookEventName, channelId?: string, failed?: boolean) => void): void {
    this.onEmit = cb;
  }

  trustWorkspace(workspaceRoot: string): void {
    const resolved = path.resolve(workspaceRoot);
    this.trustedWorkspaces.set(normalizeWorkspaceKey(resolved), resolved);
  }

  untrustWorkspace(workspaceRoot: string): boolean {
    return this.trustedWorkspaces.delete(normalizeWorkspaceKey(workspaceRoot));
  }

  isWorkspaceTrusted(workspaceRoot: string): boolean {
    return this.trustedWorkspaces.has(normalizeWorkspaceKey(workspaceRoot));
  }

  listTrustedWorkspaces(): string[] {
    return [...this.trustedWorkspaces.values()].sort((a, b) => a.localeCompare(b));
  }

  reload(): number {
    this.cachedRules.clear();
    const globalRules = readHooksFile(this.globalHooksPath);
    this.globalAllRules = globalRules;
    for (const rule of globalRules) {
      if (rule.enabled === false) continue;
      const list = this.cachedRules.get(rule.event) ?? [];
      list.push(rule);
      this.cachedRules.set(rule.event, list);
    }
    return globalRules.length;
  }

  saveGlobalRules(rules: UserHookRule[]): UserHookRule[] {
    const validation = validateHookRules(rules);
    if (!validation.ok) throw new Error(validation.error);
    fs.mkdirSync(path.dirname(this.globalHooksPath), { recursive: true });
    const tmpPath = `${this.globalHooksPath}.${process.pid}.${Date.now()}.tmp`;
    const existing = readStoredHooksFile(this.globalHooksPath, "global");
    const usedIds = new Set<string>();
    const now = new Date().toISOString();
    const payload: HooksConfigFileV2 = {
      version: 2,
      hooks: validation.rules.map((rule, index) => {
        const prev = existing.find((candidate) => {
          if (usedIds.has(candidate.id)) return false;
          return candidate.event === rule.event && candidate.command === rule.command && JSON.stringify(candidate.args ?? []) === JSON.stringify(rule.args ?? []);
        }) ?? existing[index];
        if (prev) usedIds.add(prev.id);
        return {
          ...rule,
          id: prev?.id ?? `hook_${crypto.randomBytes(8).toString("hex")}`,
          scope: "global",
          createdBy: prev?.createdBy ?? "user",
          createdAt: prev?.createdAt ?? now,
          updatedAt: now,
          revision: (prev?.revision ?? 0) + 1,
          enabled: rule.enabled !== false,
          riskLevel: riskForCommand(rule.command, rule.args).riskLevel,
        };
      }),
    };
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, this.globalHooksPath);
    this.appendAudit({
      id: `aud_${crypto.randomBytes(8).toString("hex")}`,
      action: "update",
      actor: "user",
      at: now,
      scope: "global",
      detail: `saved ${payload.hooks.length} hooks`,
    });
    this.reload();
    return this.globalAllRules;
  }

  listStoredHooks(workspaceRoot?: string): StoredHookRule[] {
    const out = readStoredHooksFile(this.globalHooksPath, "global");
    if (workspaceRoot && this.isWorkspaceTrusted(workspaceRoot)) {
      const resolved = path.resolve(workspaceRoot);
      out.push(...readStoredHooksFile(path.join(resolved, ".haoagent", "hooks.json"), "workspace", resolved));
    }
    return out;
  }

  validateHook(rule: unknown): { ok: true; rule: UserHookRule; riskLevel: HookRiskLevel; warnings: string[] } | { ok: false; error: string } {
    const validation = validateHookRules([rule]);
    if (!validation.ok) return validation;
    const normalized = validation.rules[0];
    const risk = riskForCommand(normalized.command, normalized.args);
    return { ok: true, rule: normalized, ...risk };
  }

  createHook(params: { scope: HookScope; workspaceRoot?: string; rule: unknown; actor: string }): StoredHookRule {
    const validation = this.validateHook(params.rule);
    if (!validation.ok) throw new Error(validation.error);
    const file = this.resolveHookPath(params.scope, params.workspaceRoot);
    const existing = readStoredHooksFile(file, params.scope, params.workspaceRoot ? path.resolve(params.workspaceRoot) : undefined);
    const now = new Date().toISOString();
    const stored: StoredHookRule = {
      ...validation.rule,
      id: `hook_${crypto.randomBytes(8).toString("hex")}`,
      scope: params.scope,
      ...(params.workspaceRoot ? { workspaceRoot: path.resolve(params.workspaceRoot) } : {}),
      createdBy: params.actor,
      createdAt: now,
      updatedAt: now,
      revision: 1,
      enabled: validation.rule.enabled !== false,
      riskLevel: validation.riskLevel,
    };
    this.writeStoredHooksFile(file, [...existing, stored]);
    this.appendAudit({ id: `aud_${crypto.randomBytes(8).toString("hex")}`, hookId: stored.id, action: "create", actor: params.actor, at: now, scope: stored.scope, workspaceRoot: stored.workspaceRoot, revision: 1 });
    this.reload();
    return stored;
  }

  updateHook(id: string, patch: HookMutation, expectedRevision: number | undefined, actor: string, workspaceRoot?: string): StoredHookRule {
    const found = this.findStoredHook(id, workspaceRoot);
    if (!found) throw new Error("not_found");
    if (expectedRevision !== undefined && found.hook.revision !== expectedRevision) throw new Error("conflict");
    const validation = this.validateHook({ ...found.hook, ...patch });
    if (!validation.ok) throw new Error(validation.error);
    const next: StoredHookRule = { ...found.hook, ...validation.rule, updatedAt: new Date().toISOString(), revision: found.hook.revision + 1, enabled: validation.rule.enabled !== false, riskLevel: validation.riskLevel };
    const rules = found.rules.map((r) => (r.id === id ? next : r));
    this.writeStoredHooksFile(found.file, rules);
    this.appendAudit({ id: `aud_${crypto.randomBytes(8).toString("hex")}`, hookId: id, action: "update", actor, at: next.updatedAt, scope: next.scope, workspaceRoot: next.workspaceRoot, revision: next.revision });
    this.reload();
    return next;
  }

  deleteHook(id: string, expectedRevision: number | undefined, actor: string, workspaceRoot?: string): void {
    const found = this.findStoredHook(id, workspaceRoot);
    if (!found) throw new Error("not_found");
    if (expectedRevision !== undefined && found.hook.revision !== expectedRevision) throw new Error("conflict");
    this.writeStoredHooksFile(found.file, found.rules.filter((r) => r.id !== id));
    this.appendAudit({ id: `aud_${crypto.randomBytes(8).toString("hex")}`, hookId: id, action: "delete", actor, at: new Date().toISOString(), scope: found.hook.scope, workspaceRoot: found.hook.workspaceRoot, revision: found.hook.revision });
    this.reload();
  }

  setHookEnabled(id: string, enabled: boolean, expectedRevision: number | undefined, actor: string, workspaceRoot?: string): StoredHookRule {
    return this.updateHook(id, { enabled }, expectedRevision, actor, workspaceRoot);
  }

  getAudit(limit = 100): HookAuditEntry[] {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.auditPath, "utf8")) as unknown;
      return Array.isArray(parsed) ? (parsed.filter((x) => x && typeof x === "object").slice(-Math.max(1, Math.min(500, limit))).reverse() as HookAuditEntry[]) : [];
    } catch {
      return [];
    }
  }

  private resolveHookPath(scope: HookScope, workspaceRoot?: string): string {
    if (scope === "global") return this.globalHooksPath;
    if (!workspaceRoot || !this.isWorkspaceTrusted(workspaceRoot)) throw new Error("workspace_not_trusted");
    return path.join(path.resolve(workspaceRoot), ".haoagent", "hooks.json");
  }

  private writeStoredHooksFile(file: string, rules: StoredHookRule[]): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 2, hooks: rules }, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, file);
  }

  private appendAudit(entry: HookAuditEntry): void {
    const entries = this.getAudit(500);
    entries.push(entry);
    fs.mkdirSync(path.dirname(this.auditPath), { recursive: true });
    const tmp = `${this.auditPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(entries.slice(-500), null, 2)}\n`, "utf8");
    fs.renameSync(tmp, this.auditPath);
  }

  private findStoredHook(id: string, workspaceRoot?: string): { hook: StoredHookRule; rules: StoredHookRule[]; file: string } | null {
    const global = readStoredHooksFile(this.globalHooksPath, "global");
    const globalHook = global.find((r) => r.id === id);
    if (globalHook) return { hook: globalHook, rules: global, file: this.globalHooksPath };
    if (workspaceRoot && this.isWorkspaceTrusted(workspaceRoot)) {
      const resolved = path.resolve(workspaceRoot);
      const file = path.join(resolved, ".haoagent", "hooks.json");
      const rules = readStoredHooksFile(file, "workspace", resolved);
      const hook = rules.find((r) => r.id === id);
      if (hook) return { hook, rules, file };
    }
    return null;
  }

  listGlobalRules(): UserHookRule[] {
    return this.globalAllRules.map((r) => ({ ...r }));
  }

  listRules(event?: HookEventName, workspaceRoot?: string): UserHookRule[] {
    const out: UserHookRule[] = [];
    if (event) {
      out.push(...(this.cachedRules.get(event) ?? []));
    } else {
      for (const list of this.cachedRules.values()) out.push(...list);
    }
    if (workspaceRoot && this.isWorkspaceTrusted(workspaceRoot)) {
      const projPath = path.join(workspaceRoot, ".haoagent", "hooks.json");
      const projRules = readHooksFile(projPath).filter(
        (r) => r.enabled !== false && (!event || r.event === event)
      );
      out.push(...projRules);
    }
    return out;
  }

  listRulesWithSource(workspaceRoot?: string): UserHookRuleWithSource[] {
    const out: UserHookRuleWithSource[] = this.globalAllRules.map((r) => ({
      ...r,
      source: "global" as const,
    }));
    if (workspaceRoot && this.isWorkspaceTrusted(workspaceRoot)) {
      const projPath = path.join(workspaceRoot, ".haoagent", "hooks.json");
      const projRules = readHooksFile(projPath);
      for (const r of projRules) {
        out.push({ ...r, source: "workspace" });
      }
    }
    return out;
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

  async emit(
    event: HookEventName,
    payload: Record<string, unknown>,
    options?: { workspaceRoot?: string }
  ): Promise<HookExecutionResult[]> {
    const rules = this.listRules(event, options?.workspaceRoot);
    if (rules.length === 0) return [];
    const serialized = JSON.stringify({ event, at: new Date().toISOString(), payload });
    const results: HookExecutionResult[] = [];
    const channelId = typeof payload.channelId === "string" ? payload.channelId : undefined;
    let anyFailed = false;
    for (const rule of rules) {
      const res = await this.runSingle(rule, serialized);
      if (!res.ok) anyFailed = true;
      this.pushLog({
        at: new Date().toISOString(),
        event,
        command: rule.command,
        ...(rule.args && rule.args.length > 0 ? { commandArgs: rule.args } : {}),
        ok: res.ok,
        exitCode: res.exitCode,
        ...(res.error ? { error: res.error } : {}),
        ...(options?.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
      });
      results.push(res);
    }
    try {
      this.onEmit?.(event, channelId, anyFailed);
    } catch {
      // Non-fatal observer error.
    }
    return results;
  }

  private runSingle(rule: UserHookRule, stdinJson: string): Promise<HookExecutionResult> {
    const timeoutMs = Math.min(120_000, Math.max(500, rule.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS));
    return new Promise((resolve) => {
      let settled = false;
      const finish = (res: HookExecutionResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };
      let child;
      try {
        child = spawn(rule.command, rule.args ?? [], {
          shell: false,
          stdio: ["pipe", "ignore", "ignore"],
          windowsHide: true,
        });
      } catch (err) {
        finish({
          command: rule.command,
          ok: false,
          exitCode: null,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Ignore kill error.
        }
        finish({ command: rule.command, ok: false, exitCode: null, error: "timeout" });
      }, timeoutMs);
      timer.unref?.();

      child.on("error", (err) => {
        finish({ command: rule.command, ok: false, exitCode: null, error: err.message });
      });
      child.on("close", (code) => {
        finish({ command: rule.command, ok: code === 0, exitCode: code });
      });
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
