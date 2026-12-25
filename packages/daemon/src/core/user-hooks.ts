import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  HOOK_EVENTS,
  type HookEventName,
  type HookExecutionLogEntry,
  type HookExecutionResult,
  type HooksConfigFile,
  type UserHookRule,
  type UserHookRuleWithSource,
} from "@haoagent/shared";

export { HOOK_EVENTS, type HookEventName, type UserHookRule, type HooksConfigFile, type HookExecutionResult };

const DEFAULT_HOOK_TIMEOUT_MS = 30_000;
const MAX_EXECUTION_LOG = 50;
const VALID_HOOK_EVENT_SET = new Set<string>(HOOK_EVENTS);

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
  private onEmit?: (event: HookEventName, channelId?: string, failed?: boolean) => void;

  constructor(options: {
    globalHooksPath: string;
    trustedWorkspaces?: string[];
    onEmit?: (event: HookEventName, channelId?: string, failed?: boolean) => void;
  }) {
    this.globalHooksPath = options.globalHooksPath;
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
    const payload: HooksConfigFile = { version: 1, hooks: validation.rules };
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, this.globalHooksPath);
    this.reload();
    return this.globalAllRules;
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
