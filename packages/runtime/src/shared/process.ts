import { execFile, spawn, type ChildProcess, type ExecFileOptions, type SpawnOptions } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { executableEnvValue, locateLocalExecutables } from "@haoagent/shared/local-executable";

const execFileAsync = promisify(execFile);
const powerShellShim = { extraWindowsExtensions: [".ps1"] };

export function windowsCommandInterpreter(): string {
  // Use the launcher environment. A CLI's environment can override PATH, ComSpec and SystemRoot.
  for (const key of ["SystemRoot", "windir"]) {
    const root = executableEnvValue(process.env, key, true);
    if (root && path.isAbsolute(root) && path.parse(root).root.length > 1) {
      return path.join(root, "System32", "cmd.exe");
    }
  }
  throw Object.assign(new Error("Windows command interpreter not found"), { code: "ENOENT" });
}

export function withoutElectronRunAsNode(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keys = Object.keys(env).filter((key) => key.toUpperCase() === "ELECTRON_RUN_AS_NODE");
  if (keys.length === 0) return env;
  const result = { ...env };
  for (const key of keys) delete result[key];
  return result;
}

/**
 * Terminates a child process (and its process tree on Windows) without throwing.
 */
export function killProcessTree(child: ChildProcess | null | undefined): void {
  if (!child?.pid) return;
  try {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.once("error", () => {}); // A failed spawn emits asynchronously.
      killer.unref();
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    // ignore cleanup errors
  }
}

export interface CliBinaryProbeResult {
  version: string;
  binaryPath: string;
  rawStdout: string;
}

function isFile(filename: string): boolean {
  try {
    return statSync(filename, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

function directCliInvocation(binaryPath: string, env: NodeJS.ProcessEnv) {
  if (process.platform !== "win32" || !/\.(cmd|bat|ps1)$/i.test(binaryPath)) {
    return { file: binaryPath, args: [], env };
  }

  const directory = path.dirname(binaryPath);
  let shim: string;
  try {
    shim = readFileSync(binaryPath, "utf8");
  } catch {
    return;
  }
  // npm cmd-shim may prepend its endLocal trampoline to the final command.
  const commands = shim.replace(/^endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & /gim, "");
  const ps1 = /\.ps1$/i.test(binaryPath);
  const native = ps1
    ? commands.match(/^\s*& "\$basedir\/([^"\r\n]+\.exe)"[ \t]+\$args[ \t]*\r?$/im)?.[1]
    : commands.match(/^\s*@?"(?:%dp0%|%~dp0)[\\/]([^"\r\n]+\.exe)"[ \t]+%\*[ \t]*\r?$/im)?.[1];
  if (native) {
    const file = path.resolve(directory, native);
    if (isFile(file)) return { file, args: [], env };
  }
  const script = ps1
    ? commands.match(/^\s*& "(?:\$basedir\/)?node\$exe"[ \t]+"\$basedir\/([^"\r\n]+\.(?:js|mjs|cjs))"[ \t]+\$args[ \t]*\r?$/im)?.[1]
    : commands.match(/^\s*@?(?:"%_prog%"|"(?:%dp0%|%~dp0)[\\/]node\.exe"|node(?:\.exe)?)[ \t]+"(?:%dp0%|%~dp0)[\\/]([^"\r\n]+\.(?:js|mjs|cjs))"[ \t]+%\*[ \t]*\r?$/im)?.[1];
  if (script) {
    const entry = path.resolve(directory, script);
    if (isFile(entry)) {
      const sibling = path.join(directory, "node.exe");
      const node = isFile(sibling) ? sibling : locateLocalExecutables("node.exe", { env })[0];
      return {
        file: node ?? process.execPath,
        args: [entry],
        env: !node && process.versions.electron ? { ...env, ELECTRON_RUN_AS_NODE: "1" } : env,
      };
    }
  }
}

export function resolveDirectCli(binary: string, env: NodeJS.ProcessEnv, cwd?: string) {
  env = withoutElectronRunAsNode(env);
  const candidate = locateLocalExecutables(binary, { env, cwd, ...powerShellShim })[0];
  if (!candidate) return { file: binary, args: [], env };
  const invocation = directCliInvocation(candidate, env);
  if (invocation) return invocation;
  throw new Error(`Cannot launch Windows CLI wrapper directly: ${candidate}`);
}

export interface ResolvedCliInvocation {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  windowsVerbatimArguments?: boolean;
}

type CliExecutionPlan =
  | { kind: "direct"; file: string; args: string[]; env: NodeJS.ProcessEnv }
  | { kind: "win-cmd"; file: string; cmdLine: string; env: NodeJS.ProcessEnv };

function resolveCliPlan(
  binary: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string,
  options?: { directOnly?: boolean }
): CliExecutionPlan {
  env = withoutElectronRunAsNode(env);
  const located = locateLocalExecutables(binary, { env, cwd, ...powerShellShim })[0];
  if (!located) {
    return {
      kind: "direct",
      file: binary,
      args: [...args],
      env,
    };
  }
  const direct = directCliInvocation(located, env);
  if (direct) {
    return {
      kind: "direct",
      file: direct.file,
      args: [...direct.args, ...args],
      env: direct.env,
    };
  }
  if (
    options?.directOnly ||
    process.platform !== "win32" ||
    /\.ps1$/i.test(located) ||
    !path.isAbsolute(located) ||
    /[\0"\r\n%]/.test(located) ||
    args.some((arg) => /[\0"\r\n%]/.test(arg))
  ) {
    throw new Error(`Cannot launch Windows CLI wrapper safely: ${located}`);
  }
  const envWithArgs: NodeJS.ProcessEnv = { ...env, HAOAGENT_CLI_CMD: located };
  const argRefs: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const key = `HAOAGENT_CLI_ARG_${index}`;
    envWithArgs[key] = args[index]!;
    argRefs.push(`"%${key}%"`);
  }
  const cmdLine = `""%HAOAGENT_CLI_CMD%"${argRefs.length ? ` ${argRefs.join(" ")}` : ""}"`;
  return {
    kind: "win-cmd",
    file: windowsCommandInterpreter(),
    cmdLine,
    env: envWithArgs,
  };
}

/**
 * Resolves a CLI binary + args for execution without passing raw paths or user arguments
 * through `shell: true`. On Windows, `.cmd`/`.bat` shims are unwrapped to native `.exe` or
 * `node.exe + script` whenever possible; opaque third-party wrappers fall back to
 * `cmd.exe /d /v:off /s /c` with environment-variable argument indirection.
 */
export function resolveCliCommand(
  binary: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string,
  options?: { directOnly?: boolean }
): ResolvedCliInvocation {
  const plan = resolveCliPlan(binary, args, env, cwd, options);
  if (plan.kind === "direct") {
    return {
      file: plan.file,
      args: plan.args,
      env: plan.env,
    };
  }
  return {
    file: plan.file,
    args: ["/d", "/v:off", "/s", "/c", plan.cmdLine],
    env: plan.env,
    windowsVerbatimArguments: true,
  };
}

export function execCli(
  binary: string,
  args: readonly string[],
  options?: Omit<ExecFileOptions, "shell" | "windowsVerbatimArguments"> & { directOnly?: boolean }
): Promise<{ stdout: string; stderr: string }> {
  const env = (options?.env as NodeJS.ProcessEnv | undefined) ?? process.env;
  const cwd = typeof options?.cwd === "string" ? options.cwd : undefined;
  const plan = resolveCliPlan(binary, args, env, cwd, { directOnly: options?.directOnly });
  if (plan.kind === "win-cmd") {
    return execFileAsync(plan.file, ["/d", "/v:off", "/s", "/c", plan.cmdLine], {
      ...options,
      env: plan.env,
      encoding: "utf8",
      windowsHide: options?.windowsHide ?? true,
      shell: false,
      windowsVerbatimArguments: true,
    }) as Promise<{ stdout: string; stderr: string }>;
  }
  return execFileAsync(plan.file, plan.args, {
    ...options,
    env: plan.env,
    encoding: "utf8",
    windowsHide: options?.windowsHide ?? true,
    shell: false,
  }) as Promise<{ stdout: string; stderr: string }>;
}

export function spawnCli(
  binary: string,
  args: readonly string[],
  options?: Omit<SpawnOptions, "shell" | "windowsVerbatimArguments"> & { directOnly?: boolean }
): ChildProcess {
  const env = (options?.env as NodeJS.ProcessEnv | undefined) ?? process.env;
  const cwd = typeof options?.cwd === "string" ? options.cwd : undefined;
  const plan = resolveCliPlan(binary, args, env, cwd, { directOnly: options?.directOnly });
  if (plan.kind === "win-cmd") {
    return spawn(plan.file, ["/d", "/v:off", "/s", "/c", plan.cmdLine], {
      ...options,
      env: plan.env,
      windowsHide: options?.windowsHide ?? true,
      shell: false,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(plan.file, plan.args, {
    ...options,
    env: plan.env,
    windowsHide: options?.windowsHide ?? true,
    shell: false,
  });
}

function versionProbePlan(
  binaryPath: string,
  env: NodeJS.ProcessEnv,
  directOnly: boolean
): CliExecutionPlan {
  const direct = directCliInvocation(binaryPath, env);
  if (direct) return { kind: "direct", ...direct, args: [...direct.args, "--version"] };
  if (directOnly || !path.isAbsolute(binaryPath) || /\.ps1$/i.test(binaryPath) || /[\0"\r\n]/.test(binaryPath)) {
    throw new Error(`Cannot launch Windows CLI wrapper directly: ${binaryPath}`);
  }
  // Some vendor launchers require setup in their batch file. This fallback is limited to the fixed probe.
  return {
    kind: "win-cmd",
    file: windowsCommandInterpreter(),
    cmdLine: '""%HAOAGENT_CLI_VERSION_PATH%" --version"',
    env: { ...env, HAOAGENT_CLI_VERSION_PATH: binaryPath },
  };
}

export const DEFAULT_CLI_PROBE_TIMEOUT_MS = 10_000;
const CLI_PROBE_RETRY_DELAY_MS = 300;

export function isProbeTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { killed?: boolean; code?: string | number; signal?: string | null; message?: string };
  if (err.code === "ETIMEDOUT") return true;
  if (err.killed === true && (!err.signal || err.signal === "SIGTERM" || err.signal === "SIGKILL")) return true;
  if (typeof err.message === "string" && /\b(?:timed?\s*out|ETIMEDOUT)\b/i.test(err.message)) return true;
  return false;
}

export function isBinaryMissingError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: string | number; message?: string };
  if (err.code === "ENOENT") return true;
  if (typeof err.message === "string" && /\bENOENT\b/i.test(err.message)) return true;
  return false;
}

export function isTransientProbeError(error: unknown): boolean {
  if (isProbeTimeoutError(error)) return true;
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: string | number };
  return err.code === "EBUSY" || err.code === "EAGAIN" || err.code === "ETXTBSY";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Probes a CLI binary's `--version` and returns the installed entry point, including shims.
 * Retries once on transient errors (timeout or temporary file lock) when the binary exists.
 */
export async function probeCliBinary(
  bin: string,
  options?: {
    versionTimeoutMs?: number;
    firstLineOnly?: boolean;
    env?: NodeJS.ProcessEnv;
    directOnly?: boolean;
    retries?: number;
    retryDelayMs?: number;
  }
): Promise<CliBinaryProbeResult> {
  const env = withoutElectronRunAsNode(options?.env ?? process.env);
  const binaryPath = locateLocalExecutables(bin, { env, ...powerShellShim })[0] ?? bin;
  const plan = versionProbePlan(binaryPath, env, options?.directOnly ?? false);
  const timeout = options?.versionTimeoutMs ?? DEFAULT_CLI_PROBE_TIMEOUT_MS;
  const maxRetries = options?.retries ?? 1;
  const retryDelayMs = options?.retryDelayMs ?? CLI_PROBE_RETRY_DELAY_MS;

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const { stdout, stderr } =
        plan.kind === "win-cmd"
          ? await execFileAsync(plan.file, ["/d", "/v:off", "/s", "/c", plan.cmdLine], {
              env: plan.env,
              timeout,
              windowsHide: true,
              shell: false,
              windowsVerbatimArguments: true,
            })
          : await execFileAsync(plan.file, plan.args, {
              env: plan.env,
              timeout,
              windowsHide: true,
              shell: false,
            });
      const combined = (stdout || stderr).trim();
      const version =
        options?.firstLineOnly === false
          ? combined || "installed"
          : combined.split(/\r?\n/)[0]?.trim() || "installed";
      return { version, binaryPath, rawStdout: stdout };
    } catch (error) {
      lastError = error;
      const canRetry =
        attempt < maxRetries &&
        !isBinaryMissingError(error) &&
        isTransientProbeError(error) &&
        isFile(binaryPath);
      if (!canRetry) throw error;
      if (retryDelayMs > 0) await sleep(retryDelayMs);
    }
  }
  throw lastError;
}
