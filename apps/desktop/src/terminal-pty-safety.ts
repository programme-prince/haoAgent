import { execFile } from "node:child_process";
import path from "node:path";
import type {
  TerminalAgentOwnership,
  TerminalKillOutcome,
  TerminalKillRefusedReason,
  TerminalKillRequest,
} from "@haoagent/shared";

export const MAX_KILL_BATCH_SIZE = 256;
export const DEFAULT_POSIX_KILL_GRACE_MS = 3_000;
export const DEFAULT_POSIX_KILL_POLL_MS = 100;
export const DEFAULT_TASKKILL_TIMEOUT_MS = 5_000;

const UUID_RE = /^[a-f0-9-]{36}$/;

export function validPtySessionId(id: unknown): id is string {
  return typeof id === "string" && UUID_RE.test(id);
}

export function sanitizePtyError(raw: unknown): string {
  const msg = raw instanceof Error ? raw.message : String(raw ?? "");
  return msg
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk|ghp|gho|ghu|ghs|ghr|github_pat|AKIA)[A-Za-z0-9_-]{8,}\b/gi, "[REDACTED]")
    .trim()
    .slice(0, 160);
}

export function validateKillRequest(raw: unknown): TerminalKillRequest | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  if (!Array.isArray(candidate.ids)) return null;
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of candidate.ids) {
    if (!validPtySessionId(item) || seen.has(item)) continue;
    seen.add(item);
    ids.push(item);
    if (ids.length >= MAX_KILL_BATCH_SIZE) break;
  }
  if (candidate.requireIdle !== undefined && typeof candidate.requireIdle !== "boolean") return null;
  if (candidate.force !== undefined && typeof candidate.force !== "boolean") return null;
  let expectedStartedAt: Record<string, number> | undefined;
  if (candidate.expectedStartedAt !== undefined) {
    if (!candidate.expectedStartedAt || typeof candidate.expectedStartedAt !== "object" || Array.isArray(candidate.expectedStartedAt)) {
      return null;
    }
    expectedStartedAt = {};
    for (const [k, v] of Object.entries(candidate.expectedStartedAt as Record<string, unknown>)) {
      if (validPtySessionId(k) && typeof v === "number" && Number.isFinite(v) && v > 0) {
        expectedStartedAt[k] = v;
      }
    }
  }
  return {
    ids,
    requireIdle: candidate.requireIdle ?? false,
    force: candidate.force ?? false,
    ...(expectedStartedAt ? { expectedStartedAt } : {}),
  };
}

/**
 * Strict kill gate for PTY termination.
 * Only permits killing a positive integer PID that is explicitly registered as a live PTY
 * owned by this terminal daemon / bridge instance, and never self or parent PID.
 */
export function isPidAllowedByKillGate(
  pid: unknown,
  registeredPids: ReadonlySet<number>,
  selfPid = process.pid,
  parentPid = process.ppid
): pid is number {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  if (pid === selfPid) return false;
  if (typeof parentPid === "number" && parentPid > 0 && pid === parentPid) return false;
  return registeredPids.has(pid);
}

export interface PtyKillCandidate {
  id: string;
  status: "running" | "exited";
  pid?: number;
  attachedClientCount: number;
  agentOwnership: TerminalAgentOwnership;
  startedAt?: number;
  hasActiveWork?: boolean;
}

export interface PtyKillDecisionOptions {
  requireIdle?: boolean;
  force?: boolean;
  expectedStartedAt?: number;
}

export type PtyKillDecision =
  | { allow: true }
  | { allow: false; outcome: Exclude<TerminalKillOutcome, "killed">; reason?: TerminalKillRefusedReason };

export function evaluatePtyKill(
  candidate: PtyKillCandidate | undefined,
  options: PtyKillDecisionOptions = {}
): PtyKillDecision {
  if (!candidate || candidate.status !== "running") {
    return { allow: false, outcome: "already_exited" };
  }
  if (
    options.expectedStartedAt !== undefined &&
    candidate.startedAt !== undefined &&
    options.expectedStartedAt !== candidate.startedAt
  ) {
    return { allow: false, outcome: "refused", reason: "replaced" };
  }
  if (candidate.attachedClientCount > 0 && !options.force) {
    return { allow: false, outcome: "refused", reason: "attached" };
  }
  if (candidate.agentOwnership === "present" && !options.force) {
    return { allow: false, outcome: "refused", reason: "claimed" };
  }
  if (options.requireIdle && candidate.hasActiveWork && !options.force) {
    return { allow: false, outcome: "refused", reason: "running_work" };
  }
  if (options.requireIdle && candidate.agentOwnership === "unknown" && !options.force) {
    return { allow: false, outcome: "unverifiable", reason: "unsupported" };
  }
  return { allow: true };
}

export interface TerminatePtyDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  selfPid?: number;
  parentPid?: number;
  graceMs?: number;
  pollIntervalMs?: number;
  execFileFn?: (
    file: string,
    args: string[],
    options: { timeout: number; windowsHide: boolean }
  ) => Promise<{ exitCode: number; stderr?: string }>;
  killFn?: (pid: number, signal: NodeJS.Signals | 0) => void;
  ptyKill?: () => void;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface TerminatePtyResult {
  ok: boolean;
  outcome: "killed" | "already_exited" | "unverifiable";
  reason?: TerminalKillRefusedReason;
  error?: string;
}

function defaultExecFile(
  file: string,
  args: string[],
  options: { timeout: number; windowsHide: boolean }
): Promise<{ exitCode: number; stderr?: string }> {
  return new Promise((resolve) => {
    execFile(file, args, options, (err, _stdout, stderr) => {
      if (!err) {
        resolve({ exitCode: 0, stderr: String(stderr ?? "") });
        return;
      }
      const code = typeof err.code === "number" ? err.code : 1;
      resolve({ exitCode: code, stderr: String(stderr || err.message || "") });
    });
  });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function resolveTaskkillExe(env: NodeJS.ProcessEnv): string {
  const root = env.SystemRoot || env.windir;
  if (root && path.win32.isAbsolute(root)) {
    return path.win32.join(root, "System32", "taskkill.exe");
  }
  return "taskkill.exe";
}

function isWindowsNotFoundStderr(stderr: string): boolean {
  const lower = stderr.toLowerCase();
  return (
    lower.includes("not found") ||
    lower.includes("no running instance") ||
    stderr.includes("\u627e\u4e0d\u5230") ||
    stderr.includes("\u6ca1\u6709\u627e\u5230")
  );
}

function errnoCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function signalPosixTarget(
  pid: number,
  signal: NodeJS.Signals | 0,
  killFn: (pid: number, signal: NodeJS.Signals | 0) => void
): { sent: boolean; exited: boolean; denied: boolean; error?: unknown } {
  try {
    killFn(-pid, signal);
    return { sent: true, exited: false, denied: false };
  } catch (err) {
    const code = errnoCode(err);
    if (code === "ESRCH") {
      try {
        killFn(pid, signal);
        return { sent: true, exited: false, denied: false };
      } catch (err2) {
        const code2 = errnoCode(err2);
        if (code2 === "ESRCH") return { sent: false, exited: true, denied: false };
        if (code2 === "EPERM") return { sent: false, exited: false, denied: true, error: err2 };
        return { sent: false, exited: false, denied: false, error: err2 };
      }
    }
    if (code === "EPERM") return { sent: false, exited: false, denied: true, error: err };
    return { sent: false, exited: false, denied: false, error: err };
  }
}

function isPosixTargetAlive(
  pid: number,
  killFn: (pid: number, signal: NodeJS.Signals | 0) => void
): boolean {
  const probe = signalPosixTarget(pid, 0, killFn);
  if (probe.exited) return false;
  if (probe.sent || probe.denied) return true;
  return false;
}

/**
 * Terminates a registered PTY process tree after passing the strict kill gate.
 * - Windows: `taskkill.exe /pid <pid> /T /F`
 * - POSIX: `process.kill(-pgid, SIGTERM)` → grace period → `SIGKILL`
 */
export async function terminatePtyProcessTree(
  pid: unknown,
  registeredPids: ReadonlySet<number>,
  deps: TerminatePtyDeps = {}
): Promise<TerminatePtyResult> {
  if (!isPidAllowedByKillGate(pid, registeredPids, deps.selfPid, deps.parentPid)) {
    return {
      ok: false,
      outcome: "unverifiable",
      reason: "unsupported",
      error: "PID denied by kill gate",
    };
  }

  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;

  if (platform === "win32") {
    const execFn = deps.execFileFn ?? defaultExecFile;
    const exe = resolveTaskkillExe(env);
    const res = await execFn(exe, ["/pid", String(pid), "/T", "/F"], {
      timeout: DEFAULT_TASKKILL_TIMEOUT_MS,
      windowsHide: true,
    });
    if (res.exitCode === 0) {
      return { ok: true, outcome: "killed" };
    }
    if (res.exitCode === 128 || isWindowsNotFoundStderr(res.stderr ?? "")) {
      return { ok: true, outcome: "already_exited" };
    }
    if (deps.ptyKill) {
      try {
        deps.ptyKill();
        return { ok: true, outcome: "killed" };
      } catch (err) {
        return {
          ok: false,
          outcome: "unverifiable",
          error: sanitizePtyError(err),
        };
      }
    }
    return {
      ok: false,
      outcome: "unverifiable",
      error: sanitizePtyError(res.stderr || `taskkill exited with code ${res.exitCode}`),
    };
  }

  const killFn = deps.killFn ?? ((p: number, sig: NodeJS.Signals | 0) => { process.kill(p, sig); });
  const sleepFn = deps.sleepFn ?? defaultSleep;
  const graceMs = Math.max(0, Math.min(10_000, deps.graceMs ?? DEFAULT_POSIX_KILL_GRACE_MS));
  const pollMs = Math.max(10, Math.min(500, deps.pollIntervalMs ?? DEFAULT_POSIX_KILL_POLL_MS));

  const term = signalPosixTarget(pid, "SIGTERM", killFn);
  if (term.exited) {
    return { ok: true, outcome: "already_exited" };
  }
  if (term.denied) {
    return { ok: false, outcome: "unverifiable", error: sanitizePtyError(term.error ?? "Permission denied") };
  }
  if (!term.sent && term.error) {
    return { ok: false, outcome: "unverifiable", error: sanitizePtyError(term.error) };
  }

  let waited = 0;
  while (waited < graceMs) {
    if (!isPosixTargetAlive(pid, killFn)) {
      return { ok: true, outcome: "killed" };
    }
    const step = Math.min(pollMs, graceMs - waited);
    await sleepFn(step);
    waited += step;
  }

  if (!isPosixTargetAlive(pid, killFn)) {
    return { ok: true, outcome: "killed" };
  }

  const forceKill = signalPosixTarget(pid, "SIGKILL", killFn);
  if (forceKill.exited) {
    return { ok: true, outcome: "killed" };
  }
  if (forceKill.denied) {
    return { ok: false, outcome: "unverifiable", error: sanitizePtyError(forceKill.error ?? "Permission denied") };
  }
  if (!forceKill.sent && forceKill.error) {
    return { ok: false, outcome: "unverifiable", error: sanitizePtyError(forceKill.error) };
  }
  return { ok: true, outcome: "killed" };
}
