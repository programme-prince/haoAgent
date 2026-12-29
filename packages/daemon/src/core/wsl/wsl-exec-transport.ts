import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ProcessSpawnSpec, ProcessTransport, SpawnedTransportProcess } from "@haoagent/runtime";
import { isWslMountPath, validRemoteCwd } from "@haoagent/shared";
import {
  buildRemoteProbeScript,
  parseRemoteProbeOutput,
  remotePathPreamble,
  sanitizeRemoteEnv,
  type RemoteRuntimesProbeResult,
  type RemoteShellExecResult,
} from "../ssh/ssh-exec-transport.js";
import { buildRemoteGitCommand, quotePosixArg } from "../ssh/ssh-git.js";
import { SshError } from "../ssh/ssh-errors.js";
import type { RemoteShellEnv } from "../ssh/remote-shell-env.js";
import {
  decodeWslOutput,
  detectWslAutomountRoot,
  isValidWslDistroName,
  resolveWslExecutable,
} from "./wsl-detector.js";

const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const DEFAULT_GIT_MAX_BUFFER = 8 * 1024 * 1024;
const DEFAULT_CMD_TIMEOUT_MS = 30_000;
const DEFAULT_CMD_MAX_BUFFER = 128 * 1024;

function looksLikeWindowsPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.includes("\\");
}

/**
 * Removes Windows interop mount entries (e.g. `/mnt/c/...` or custom automount root)
 * from a POSIX PATH string so Windows npm shims / `.exe` binaries never masquerade as
 * native Linux CLIs inside WSL.
 */
export function filterWslWindowsPaths(pathValue: string, mountRoot = "/mnt/"): string {
  if (!pathValue) return "";
  return pathValue
    .split(":")
    .filter((entry) => {
      const trimmed = entry.trim();
      if (!trimmed) return false;
      if (isWslMountPath(trimmed, "/mnt/")) return false;
      if (mountRoot && mountRoot !== "/mnt/" && isWslMountPath(trimmed, mountRoot)) return false;
      return true;
    })
    .join(":");
}

/**
 * Builds a pure POSIX shell snippet that strips Windows automount paths from `$PATH`
 * before prepending Linux user-local bin locations.
 */
export function buildWslPathFilterSnippet(mountRoot = "/mnt/"): string {
  const roots = new Set(["/mnt/"]);
  if (mountRoot && mountRoot.startsWith("/")) {
    roots.add(mountRoot.endsWith("/") ? mountRoot : `${mountRoot}/`);
  }
  const conditions: string[] = [];
  for (const root of roots) {
    const cleanRoot = root.replace(/\/+$/, "");
    const prefix = cleanRoot ? `${cleanRoot}/` : "/";
    conditions.push(`"${prefix}"[a-zA-Z]|"${prefix}"[a-zA-Z]/*`);
  }
  const pattern = conditions.join("|");
  return [
    'case $- in *f*) _hao_noglob=1;; *) _hao_noglob=0; set -f;; esac',
    '_hao_clean_path=""',
    '_hao_old_ifs="$IFS"; IFS=":"',
    'for _hao_p in $PATH; do',
    '  case "$_hao_p" in',
    `    ""|${pattern}) ;;`,
    '    *) _hao_clean_path="${_hao_clean_path:+$_hao_clean_path:}$_hao_p" ;;',
    '  esac',
    'done',
    'IFS="$_hao_old_ifs"',
    '[ "$_hao_noglob" = 0 ] && set +f',
    'PATH="$_hao_clean_path"; export PATH',
  ].join("\n");
}

export function wslPathPreamble(shellEnv?: RemoteShellEnv, mountRoot = "/mnt/"): string {
  const filteredShellPath = shellEnv?.path ? filterWslWindowsPaths(shellEnv.path, mountRoot) : undefined;
  return `${buildWslPathFilterSnippet(mountRoot)}\n${remotePathPreamble(filteredShellPath || undefined)}`;
}

/**
 * Builds the POSIX command executed inside `wsl.exe -d <distro> --cd <cwd> -- sh -lc <cmd>`.
 * Reuses `sanitizeRemoteEnv`, filters Windows `/mnt/*` PATH pollution, and rejects
 * Windows interop commands and `group/` model aliases.
 */
export function buildWslSpawnCommand(
  spec: ProcessSpawnSpec,
  shellEnv?: RemoteShellEnv,
  mountRoot = "/mnt/"
): string {
  if (!validRemoteCwd(spec.cwd)) {
    throw new SshError("config", `Invalid WSL working directory: ${spec.cwd}`, "wsl.invalidCwd");
  }
  const cmd = spec.command.trim();
  if (!cmd || cmd.includes("\0") || looksLikeWindowsPath(cmd)) {
    throw new SshError("config", `Invalid WSL executable command: ${spec.command}`, "wsl.invalidCommand");
  }
  if (isWslMountPath(cmd, "/mnt/") || (mountRoot !== "/mnt/" && isWslMountPath(cmd, mountRoot))) {
    throw new SshError("config", `Refusing to execute Windows mounted drive binary in native WSL mode: ${cmd}`, "wsl.mountExecBlocked");
  }
  const envVars = sanitizeRemoteEnv({ ...(shellEnv?.env ?? {}), ...spec.env });
  if (Object.entries(envVars).some(([key, value]) =>
    /^(?:ANTHROPIC_(?:.*_)?MODEL|OPENAI_MODEL|CODEX_MODEL)$/i.test(key) && /^group\//i.test(value.trim()))) {
    throw new SshError("config", "WSL remote CLI cannot use local group/ routing aliases", "wsl.groupModelBlocked");
  }
  const envAssignments = Object.entries(envVars).map(([k, v]) => `${k}=${quotePosixArg(v)}`);
  const execParts = [
    ...(envAssignments.length > 0 ? ["env", ...envAssignments] : []),
    quotePosixArg(cmd),
    ...spec.args.map((arg) => quotePosixArg(arg)),
  ];
  return `${wslPathPreamble(shellEnv, mountRoot)}; cd -- ${quotePosixArg(spec.cwd)} && exec ${execParts.join(" ")}`;
}

export type WslExecSpawnFn = (
  file: string,
  args: string[],
  options: { windowsHide?: boolean; stdio: ["pipe", "pipe", "pipe"]; shell?: false; env?: NodeJS.ProcessEnv }
) => ChildProcessWithoutNullStreams;

class WslSpawnedProcess extends EventEmitter implements SpawnedTransportProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  private _killed = false;
  private _exitCode: number | null = null;
  private _signalCode: NodeJS.Signals | null = null;
  private child: ChildProcessWithoutNullStreams | null = null;
  private finished = false;
  private readonly specSignal?: AbortSignal;
  private readonly onSpecAbort?: () => void;

  get killed(): boolean { return this._killed; }
  get exitCode(): number | null { return this._exitCode; }
  get signalCode(): NodeJS.Signals | null { return this._signalCode; }

  constructor(
    executable: string,
    distro: string,
    spec: ProcessSpawnSpec,
    options?: {
      shellEnv?: RemoteShellEnv;
      mountRoot?: string;
      spawnFn?: WslExecSpawnFn;
    }
  ) {
    super();

    if (spec.signal) {
      this.specSignal = spec.signal;
      this.onSpecAbort = () => this.kill("SIGTERM");
      if (spec.signal.aborted) {
        this._killed = true;
      } else {
        spec.signal.addEventListener("abort", this.onSpecAbort, { once: true });
      }
    }

    let command: string;
    try {
      if (!isValidWslDistroName(distro)) {
        throw new SshError("config", `Invalid WSL distribution name: ${distro}`, "wsl.invalidDistro");
      }
      command = buildWslSpawnCommand(spec, options?.shellEnv, options?.mountRoot);
    } catch (err) {
      queueMicrotask(() => {
        this.finish(1, null, err instanceof Error ? err : new Error(String(err)));
      });
      return;
    }

    if (this._killed) {
      queueMicrotask(() => this.finish(-1, "SIGTERM"));
      return;
    }

    try {
      const spawnFn = options?.spawnFn ?? spawn;
      const child = spawnFn(
        executable,
        ["-d", distro, "--cd", spec.cwd, "--exec", "sh", "-lc", command],
        { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], shell: false, env: { ...process.env, WSL_UTF8: "1" } }
      );
      this.child = child;
      child.stdin.on?.("error", () => {});

      this.stdin.pipe(child.stdin);
      child.stdout.pipe(this.stdout);
      child.stderr.pipe(this.stderr);

      let exitCode: number | null = null;
      let exitSignal: NodeJS.Signals | null = null;
      child.once("exit", (code, sig) => {
        exitCode = typeof code === "number" ? code : null;
        exitSignal = sig;
      });
      child.on("error", (err) => this.finish(exitCode ?? -1, exitSignal, err));
      child.once("close", (code, sig) => {
        this.finish(exitCode ?? (typeof code === "number" ? code : 0), exitSignal ?? sig);
      });
    } catch (err) {
      queueMicrotask(() => {
        this.finish(-1, null, err instanceof Error ? err : new Error(String(err)));
      });
    }
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.finished) return false;
    this._killed = true;
    try { this.child?.kill(signal); } catch { /* ignore */ }
    return true;
  }

  private finish(code: number | null, signal: NodeJS.Signals | null, error?: Error): void {
    if (this.finished) return;
    this.finished = true;
    this._exitCode = code;
    this._signalCode = signal;
    if (this.specSignal && this.onSpecAbort) {
      this.specSignal.removeEventListener("abort", this.onSpecAbort);
    }
    try {
      this.stdout.end();
      this.stderr.end();
      this.stdin.end();
    } catch { /* ignore */ }
    if (this.child) {
      try {
        this.stdin.unpipe(this.child.stdin);
        this.child.stdout.unpipe(this.stdout);
        this.child.stderr.unpipe(this.stderr);
      } catch { /* ignore */ }
      this.child = null;
    }
    if (error) this.emit("error", error);
    this.emit("exit", code, signal);
    this.emit("close", code, signal);
  }
}

export interface WslTransportOptions {
  resolveExecutable?: () => string | null;
  spawnFn?: WslExecSpawnFn;
  getShellEnv?: () => RemoteShellEnv | undefined;
  mountRoot?: string;
}

export function createWslProcessTransport(
  distro: string,
  hostId: string,
  options?: WslTransportOptions
): ProcessTransport {
  const resolveExe = options?.resolveExecutable ?? (() => resolveWslExecutable());
  return {
    kind: "wsl",
    hostId,
    spawn(spec: ProcessSpawnSpec): SpawnedTransportProcess {
      const exe = resolveExe();
      if (!exe) {
        throw new SshError("config", "WSL is not supported on this platform", "wsl.unsupported");
      }
      return new WslSpawnedProcess(exe, distro, spec, {
        shellEnv: options?.getShellEnv?.(),
        mountRoot: options?.mountRoot,
        spawnFn: options?.spawnFn,
      });
    },
  };
}

function runWslShellRaw(
  executable: string,
  distro: string,
  script: string,
  options: {
    timeoutMs: number;
    maxBuffer: number;
    spawnFn?: WslExecSpawnFn;
    cwd?: string;
  }
): Promise<RemoteShellExecResult> {
  return new Promise((resolve, reject) => {
    const spawnFn = options.spawnFn ?? spawn;
    const args = options.cwd && validRemoteCwd(options.cwd)
      ? ["-d", distro, "--cd", options.cwd, "--exec", "sh", "-c", script]
      : ["-d", distro, "--exec", "sh", "-c", script];
    const child = spawnFn(executable, args, {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      env: { ...process.env, WSL_UTF8: "1" },
    });
    child.stdin.on?.("error", () => {});
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let settled = false;

    const finish = (err?: SshError, result?: RemoteShellExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try { child.kill(); } catch { /* ignore */ }
        reject(err);
      } else {
        resolve(result!);
      }
    };

    const timer = setTimeout(() => {
      finish(new SshError("channel", `WSL command timed out (>${Math.round(options.timeoutMs / 1000)}s)`, "wsl.operationTimeout"));
    }, options.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stdoutBytes + buf.length <= options.maxBuffer) {
        stdoutChunks.push(buf);
        stdoutBytes += buf.length;
      } else {
        const remain = options.maxBuffer - stdoutBytes;
        if (remain > 0) {
          stdoutChunks.push(buf.subarray(0, remain));
          stdoutBytes += remain;
        }
        truncated = true;
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stderrBytes + buf.length <= 64 * 1024) {
        stderrChunks.push(buf);
        stderrBytes += buf.length;
      } else {
        truncated = true;
      }
    });
    child.once("error", (err) => finish(new SshError("channel", err.message || "Failed to launch WSL command", "wsl.operationFailed")));
    child.once("close", (code) => {
      finish(undefined, {
        exitCode: code ?? -1,
        stdout: decodeWslOutput(Buffer.concat(stdoutChunks)),
        stderr: decodeWslOutput(Buffer.concat(stderrChunks)),
        truncated,
      });
    });
    child.stdin.end();
  });
}

export async function execWslGit(
  distro: string,
  cwd: string,
  args: readonly string[],
  options?: { maxBuffer?: number; timeoutMs?: number; resolveExecutable?: () => string | null; spawnFn?: WslExecSpawnFn }
): Promise<string> {
  if (!isValidWslDistroName(distro)) throw new SshError("config", `Invalid WSL distribution name: ${distro}`, "wsl.invalidDistro");
  const exe = (options?.resolveExecutable ?? resolveWslExecutable)();
  if (!exe) throw new SshError("config", "WSL is not supported on this platform", "wsl.unsupported");
  const command = buildRemoteGitCommand(cwd, args);
  const res = await runWslShellRaw(exe, distro, command, {
    cwd,
    timeoutMs: options?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    maxBuffer: options?.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER,
    spawnFn: options?.spawnFn,
  });
  if (res.truncated && res.stdout.length >= (options?.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER)) {
    throw new SshError("channel", "Git output too large to preview", "wsl.operationFailed");
  }
  if (res.exitCode === 0) return res.stdout;
  const errText = res.stderr.trim();
  if (errText.includes("not a git repository")) {
    throw new SshError("config", "Target WSL directory is not a Git repository", "wsl.operationFailed");
  }
  throw new SshError("channel", errText.slice(0, 500) || `WSL Git command failed (exit ${res.exitCode})`, "wsl.operationFailed");
}

function inferRepoDirName(url: string): string {
  const cleaned = url.trim().replace(/\/+$/, "");
  const lastSegment = cleaned.split(/[/:]/).pop() ?? "";
  const stripped = lastSegment.replace(/\.git$/i, "").trim();
  if (!stripped || stripped === "." || stripped === ".." || stripped.startsWith("-")) {
    throw new SshError("config", "Could not infer directory name from repository URL", "wsl.invalidCommand");
  }
  return stripped;
}

export async function execWslGitClone(
  distro: string,
  parentDir: string,
  url: string,
  name?: string,
  options?: { resolveExecutable?: () => string | null; spawnFn?: WslExecSpawnFn; timeoutMs?: number }
): Promise<{ path: string; name: string }> {
  if (!isValidWslDistroName(distro)) throw new SshError("config", `Invalid WSL distribution name: ${distro}`, "wsl.invalidDistro");
  if (!validRemoteCwd(parentDir)) throw new SshError("config", "Invalid target parent directory", "wsl.invalidCwd");
  const trimmedUrl = url.trim();
  if (!trimmedUrl || trimmedUrl.startsWith("-") || trimmedUrl.includes("\0")) {
    throw new SshError("config", "Invalid Git repository URL", "wsl.invalidCommand");
  }
  const targetName = name?.trim() || inferRepoDirName(trimmedUrl);
  if (targetName.includes("/") || targetName.includes("\\") || targetName === "." || targetName === ".." || targetName.startsWith("-")) {
    throw new SshError("config", "Invalid target directory name", "wsl.invalidCommand");
  }
  const normParent = parentDir === "/" ? "/" : parentDir.replace(/\/+$/, "");
  const targetPath = normParent === "/" ? `/${targetName}` : `${normParent}/${targetName}`;
  const exe = (options?.resolveExecutable ?? resolveWslExecutable)();
  if (!exe) throw new SshError("config", "WSL is not supported on this platform", "wsl.unsupported");
  const cmd = `GIT_TERMINAL_PROMPT=0 git clone -- ${quotePosixArg(trimmedUrl)} ${quotePosixArg(targetPath)}`;
  const res = await runWslShellRaw(exe, distro, cmd, {
    cwd: normParent,
    timeoutMs: options?.timeoutMs ?? 120_000,
    maxBuffer: 256 * 1024,
    spawnFn: options?.spawnFn,
  });
  if (res.exitCode !== 0) {
    throw new SshError("channel", res.stderr.trim().slice(0, 500) || `WSL Git clone failed (exit ${res.exitCode})`, "wsl.operationFailed");
  }
  return { path: targetPath, name: targetName };
}

export async function execWslShellCommand(
  distro: string,
  cwd: string,
  command: string,
  options?: {
    timeoutMs?: number;
    maxBuffer?: number;
    mountRoot?: string;
    resolveExecutable?: () => string | null;
    spawnFn?: WslExecSpawnFn;
  }
): Promise<RemoteShellExecResult> {
  if (!isValidWslDistroName(distro)) throw new SshError("config", `Invalid WSL distribution name: ${distro}`, "wsl.invalidDistro");
  if (!validRemoteCwd(cwd)) throw new SshError("config", "Invalid WSL working directory", "wsl.invalidCwd");
  const trimmed = command.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.length > 16_384) {
    throw new SshError("config", "Invalid or overly long WSL command", "wsl.invalidCommand");
  }
  const exe = (options?.resolveExecutable ?? resolveWslExecutable)();
  if (!exe) throw new SshError("config", "WSL is not supported on this platform", "wsl.unsupported");
  const mountRoot = options?.mountRoot ?? "/mnt/";
  const timeoutMs = Math.min(Math.max(options?.timeoutMs ?? DEFAULT_CMD_TIMEOUT_MS, 1000), 180_000);
  const maxBuffer = Math.min(Math.max(options?.maxBuffer ?? DEFAULT_CMD_MAX_BUFFER, 4096), 1024 * 1024);
  const wrapped = `${wslPathPreamble(undefined, mountRoot)}; cd -- ${quotePosixArg(cwd)} && sh -c ${quotePosixArg(trimmed)}`;
  return runWslShellRaw(exe, distro, wrapped, {
    cwd,
    timeoutMs,
    maxBuffer,
    spawnFn: options?.spawnFn,
  });
}

export async function searchWslWorkspace(
  distro: string,
  rootDir: string,
  query: string,
  targetPath?: string,
  maxResults = 50,
  options?: { mountRoot?: string; resolveExecutable?: () => string | null; spawnFn?: WslExecSpawnFn }
): Promise<{ matches: string[]; truncated: boolean }> {
  if (!validRemoteCwd(rootDir)) throw new SshError("config", "Invalid WSL working directory", "wsl.invalidCwd");
  if (!query || query.includes("\0") || query.length > 1024) {
    throw new SshError("config", "Invalid search query", "wsl.invalidCommand");
  }
  const limit = Math.min(Math.max(Math.floor(maxResults) || 50, 1), 200);
  const searchTarget = targetPath?.trim() ? targetPath.trim() : ".";
  const qQuery = quotePosixArg(query);
  const qTarget = quotePosixArg(searchTarget);
  const script =
    `if command -v rg >/dev/null 2>&1; then ` +
    `rg -n --no-heading --fixed-strings --max-count ${limit} -- ${qQuery} ${qTarget} | head -n ${limit + 1}; ` +
    `else ` +
    `grep -rnIF --exclude-dir=.git --exclude-dir=node_modules -- ${qQuery} ${qTarget} | head -n ${limit + 1}; ` +
    `fi`;
  const res = await execWslShellCommand(distro, rootDir, script, {
    timeoutMs: 20_000,
    maxBuffer: 128 * 1024,
    mountRoot: options?.mountRoot,
    resolveExecutable: options?.resolveExecutable,
    spawnFn: options?.spawnFn,
  });
  const lines = res.stdout.split(/\r?\n/).filter(Boolean);
  const truncated = res.truncated || lines.length > limit;
  return { matches: lines.slice(0, limit), truncated };
}

/**
 * Builds the runtime probe script for WSL, stripping `/mnt/*` Windows interop paths
 * from `$PATH` before probing `claude`/`codex`/`pi`/`opencode`/`git`/`tmux`/`node`.
 */
export function buildWslProbeScript(
  shellEnv?: RemoteShellEnv,
  includeVersions = true,
  mountRoot = "/mnt/"
): string {
  const sanitizedShellEnv: RemoteShellEnv | undefined = shellEnv
    ? {
        path: shellEnv.path ? filterWslWindowsPaths(shellEnv.path, mountRoot) : undefined,
        env: shellEnv.env,
      }
    : undefined;
  return `${buildWslPathFilterSnippet(mountRoot)}\n${buildRemoteProbeScript(sanitizedShellEnv, includeVersions)}`;
}

export async function resolveWslShellEnv(
  distro: string,
  options?: { mountRoot?: string; resolveExecutable?: () => string | null; spawnFn?: WslExecSpawnFn }
): Promise<RemoteShellEnv> {
  if (!isValidWslDistroName(distro)) return { env: {} };
  const exe = (options?.resolveExecutable ?? resolveWslExecutable)();
  if (!exe) return { env: {} };
  const mountRoot = options?.mountRoot ?? "/mnt/";
  const script = 'printf "__HAO_PATH__=%s\\n" "$PATH"; env';
  try {
    const res = await runWslShellRaw(exe, distro, `sh -lc ${quotePosixArg(script)}`, {
      timeoutMs: 5_000,
      maxBuffer: 128 * 1024,
      spawnFn: options?.spawnFn,
    });
    if (res.exitCode !== 0) return { env: {} };
    let pathVal: string | undefined;
    const rawEnv: Record<string, string> = {};
    for (const line of res.stdout.split("\n")) {
      if (line.startsWith("__HAO_PATH__=")) {
        pathVal = filterWslWindowsPaths(line.slice("__HAO_PATH__=".length).trim(), mountRoot);
        continue;
      }
      const eq = line.indexOf("=");
      if (eq > 0) {
        rawEnv[line.slice(0, eq)] = line.slice(eq + 1);
      }
    }
    return { path: pathVal || undefined, env: sanitizeRemoteEnv(rawEnv) };
  } catch {
    return { env: {} };
  }
}

export async function probeWslRuntimes(
  distro: string,
  options?: {
    timeoutMs?: number;
    shellEnv?: RemoteShellEnv;
    includeVersions?: boolean;
    mountRoot?: string;
    resolveExecutable?: () => string | null;
    spawnFn?: WslExecSpawnFn;
  }
): Promise<RemoteRuntimesProbeResult> {
  if (!isValidWslDistroName(distro)) {
    throw new SshError("config", `Invalid WSL distribution name: ${distro}`, "wsl.invalidDistro");
  }
  const exe = (options?.resolveExecutable ?? resolveWslExecutable)();
  if (!exe) throw new SshError("config", "WSL is not supported on this platform", "wsl.unsupported");
  const mountRoot = options?.mountRoot ?? (await detectWslAutomountRoot(distro, { executable: exe }));
  const script = buildWslProbeScript(options?.shellEnv, options?.includeVersions ?? true, mountRoot);
  const res = await runWslShellRaw(exe, distro, script, {
    timeoutMs: options?.timeoutMs ?? 15_000,
    maxBuffer: 128 * 1024,
    spawnFn: options?.spawnFn,
  });
  return parseRemoteProbeOutput(res.stdout);
}
