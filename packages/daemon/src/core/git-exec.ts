import { spawn, type ChildProcess } from "node:child_process";

export const DEFAULT_GIT_TIMEOUT_MS = 5000;
export const DEFAULT_GIT_MAX_STDOUT_BYTES = 2 * 1024 * 1024;

const GIT_ISOLATION_ENV_KEYS = ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_COMMON_DIR"] as const;

export type GitExecFailureReason =
  | "invalid_cwd"
  | "spawn_error"
  | "timeout"
  | "aborted"
  | "exit"
  | "output_limit";

export interface GitExecOptions {
  /** Working directory for the git command. */
  cwd: string;
  /** Arguments passed to the executable. */
  args: string[];
  /** Hard timeout in milliseconds before the process tree is terminated. */
  timeoutMs?: number;
  /** Maximum stdout bytes buffered before terminating the process tree. */
  maxStdoutBytes?: number;
  /** Executable override (defaults to `"git"`; primarily for tests). */
  command?: string;
  /** Optional abort signal to cancel the command and kill its process tree early. */
  signal?: AbortSignal;
  /** Optional environment override (defaults to `buildSafeGitEnv()`). */
  env?: NodeJS.ProcessEnv;
}

export type GitExecResult =
  | { ok: true; stdout: Buffer }
  | { ok: false; reason: GitExecFailureReason; exitCode?: number | null; error?: unknown };

export type BoundedResult<T> =
  | { ok: true; value: T }
  | { ok: false; timedOut: true }
  | { ok: false; timedOut: false; error: unknown };

/**
 * Returns a copy of `baseEnv` hardened for non-interactive local git queries.
 * Clears repository override variables so commands always target `cwd`.
 */
export function buildSafeGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_PAGER: "cat",
  };
  for (const key of GIT_ISOLATION_ENV_KEYS) {
    delete env[key];
  }
  return env;
}

/**
 * Best-effort termination of a spawned process and its descendants.
 * Prevents orphaned child processes holding inherited stdio pipes from stalling callers.
 */
export function killProcessTreeBestEffort(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      // Terminate the full tree so descendants holding stdio pipes cannot keep handles alive.
      // Do not kill the parent before taskkill runs, or grandchildren become orphaned.
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      let fallbackDone = false;
      const killChild = (timedOut = false) => {
        if (fallbackDone) return;
        fallbackDone = true;
        clearTimeout(fallbackTimer);
        if (timedOut) {
          try {
            killer.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      };
      // Guard against a stalled taskkill so both the helper and direct child are terminated.
      const fallbackTimer = setTimeout(() => killChild(true), 2000);
      fallbackTimer.unref?.();
      killer.once("error", () => killChild(false));
      killer.once("exit", (code) => {
        clearTimeout(fallbackTimer);
        if (code !== 0) killChild(false);
      });
      killer.unref();
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
  } catch {
    // ignore cleanup errors
  }
}

/**
 * Runs an async operation under a hard wall-clock ceiling with an AbortSignal.
 * Always resolves (never throws) so critical lifecycle paths cannot stall or reject.
 */
export async function runWithHardTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number
): Promise<BoundedResult<T>> {
  const safeTimeoutMs = Number.isFinite(timeoutMs) ? Math.max(1, Math.floor(timeoutMs)) : DEFAULT_GIT_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    const task = Promise.resolve().then(() => work(controller.signal));
    return await Promise.race([
      task.then(
        (value): BoundedResult<T> => ({ ok: true, value }),
        (error): BoundedResult<T> => ({ ok: false, timedOut: false, error })
      ),
      new Promise<BoundedResult<T>>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ ok: false, timedOut: true });
        }, safeTimeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Runs a git command with:
 * - hard wall-clock timeout and optional AbortSignal cancellation
 * - cross-platform process-tree termination on timeout/abort/error/non-zero exit/overflow
 * - bounded stdout buffering (stderr ignored to avoid pipe backpressure deadlocks)
 * - listener teardown + unref so late pipe or child events cannot hang or crash Node
 */
export function runGitCommand(options: GitExecOptions): Promise<GitExecResult> {
  if (!options.cwd) return Promise.resolve({ ok: false, reason: "invalid_cwd" });
  if (options.signal?.aborted) return Promise.resolve({ ok: false, reason: "aborted" });

  const safeTimeoutMs = Number.isFinite(options.timeoutMs)
    ? Math.max(1, Math.floor(options.timeoutMs!))
    : DEFAULT_GIT_TIMEOUT_MS;
  const maxStdoutBytes = Number.isFinite(options.maxStdoutBytes)
    ? Math.max(0, Math.floor(options.maxStdoutBytes!))
    : DEFAULT_GIT_MAX_STDOUT_BYTES;
  const command = options.command ?? "git";
  const env = options.env ?? buildSafeGitEnv();

  return new Promise((resolve) => {
    let settled = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    let child: ChildProcess | undefined;
    let timer: NodeJS.Timeout | undefined;

    const onAbort = () => finish({ ok: false, reason: "aborted" }, true);

    const finish = (result: GitExecResult, terminate = false) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
      if (child?.stdout) {
        child.stdout.removeAllListeners();
        child.stdout.once("error", () => {});
        child.stdout.destroy();
      }
      if (terminate && child) {
        killProcessTreeBestEffort(child);
      }
      if (child) {
        child.removeAllListeners();
        // Prevent a late error event after listener teardown from crashing the process.
        child.once("error", () => {});
        child.unref();
      }
      resolve(result);
    };

    try {
      child = spawn(command, options.args, {
        cwd: options.cwd,
        env,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      finish({ ok: false, reason: "spawn_error", error });
      return;
    }

    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
      if (options.signal.aborted) {
        finish({ ok: false, reason: "aborted" }, true);
        return;
      }
    }

    timer = setTimeout(() => finish({ ok: false, reason: "timeout" }, true), safeTimeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxStdoutBytes) {
        chunks.length = 0;
        finish({ ok: false, reason: "output_limit" }, true);
        return;
      }
      chunks.push(buf);
    });

    child.once("error", (error) => finish({ ok: false, reason: "spawn_error", error }, true));
    child.once("exit", (code) => {
      if (code !== 0) {
        // Do not wait for inherited stdio pipes to close after a failed exit.
        finish({ ok: false, reason: "exit", exitCode: code }, true);
      }
    });
    child.once("close", (code) => {
      if (code !== 0) {
        finish({ ok: false, reason: "exit", exitCode: code });
        return;
      }
      finish({ ok: true, stdout: Buffer.concat(chunks) });
    });
  });
}
