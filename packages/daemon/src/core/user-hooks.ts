import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const HOOK_EVENTS = [
  "turn.completed",
  "subsession.completed",
  "worktree.created",
  "approval.requested",
  "board.card_moved",
] as const;

export type HookEventName = (typeof HOOK_EVENTS)[number];

export interface UserHookRule {
  event: HookEventName;
  command: string;
  args?: string[];
  timeoutMs?: number;
  enabled?: boolean;
}

export interface HooksConfigFile {
  version?: number;
  hooks: UserHookRule[];
}

export interface HookExecutionResult {
  command: string;
  ok: boolean;
  exitCode: number | null;
  error?: string;
}

const DEFAULT_HOOK_TIMEOUT_MS = 30_000;

function readHooksFile(filePath: string): UserHookRule[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as HooksConfigFile;
    if (!parsed || !Array.isArray(parsed.hooks)) return [];
    return parsed.hooks.filter(
      (h): h is UserHookRule =>
        Boolean(h && typeof h.event === "string" && typeof h.command === "string" && h.command.trim())
    );
  } catch {
    return [];
  }
}

/**
 * Cross-platform user lifecycle hooks runner (`~/.haoagent/hooks.json` and
 * explicitly trusted project `<workspace>/.haoagent/hooks.json`).
 *
 * Security invariants:
 * - Untrusted project hooks are NEVER executed.
 * - Spawns commands directly with `shell: false` and strict timeout.
 * - Hook failures never block or crash the main daemon flow.
 */
function normalizeWorkspaceKey(workspaceRoot: string): string {
  const resolved = path.resolve(workspaceRoot);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export class UserHooksRunner {
  private readonly globalHooksPath: string;
  private readonly trustedWorkspaces = new Set<string>();
  private readonly cachedRules = new Map<string, UserHookRule[]>();

  constructor(options: { globalHooksPath: string; trustedWorkspaces?: string[] }) {
    this.globalHooksPath = options.globalHooksPath;
    for (const ws of options.trustedWorkspaces ?? []) {
      this.trustedWorkspaces.add(normalizeWorkspaceKey(ws));
    }
    this.reload();
  }

  trustWorkspace(workspaceRoot: string): void {
    this.trustedWorkspaces.add(normalizeWorkspaceKey(workspaceRoot));
  }

  isWorkspaceTrusted(workspaceRoot: string): boolean {
    return this.trustedWorkspaces.has(normalizeWorkspaceKey(workspaceRoot));
  }

  reload(): number {
    this.cachedRules.clear();
    const globalRules = readHooksFile(this.globalHooksPath);
    for (const rule of globalRules) {
      if (rule.enabled === false) continue;
      const list = this.cachedRules.get(rule.event) ?? [];
      list.push(rule);
      this.cachedRules.set(rule.event, list);
    }
    return globalRules.length;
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

  async emit(
    event: HookEventName,
    payload: Record<string, unknown>,
    options?: { workspaceRoot?: string }
  ): Promise<HookExecutionResult[]> {
    const rules = this.listRules(event, options?.workspaceRoot);
    if (rules.length === 0) return [];
    const serialized = JSON.stringify({ event, at: new Date().toISOString(), payload });
    const results: HookExecutionResult[] = [];
    for (const rule of rules) {
      results.push(await this.runSingle(rule, serialized));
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
