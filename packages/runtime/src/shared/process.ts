import { execFile, spawn, type ChildProcess } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { executableEnvValue, locateLocalExecutables } from "@haoagent/shared/local-executable";

const execFileAsync = promisify(execFile);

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
  if (process.platform !== "win32" || !/\.(cmd|bat)$/i.test(binaryPath)) {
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
  const native = commands.match(/^\s*@?"(?:%dp0%|%~dp0)[\\/]([^"\r\n]+\.exe)"[ \t]+%\*[ \t]*\r?$/im)?.[1];
  if (native) {
    const file = path.resolve(directory, native);
    if (isFile(file)) return { file, args: [], env };
  }
  const script = commands.match(/^\s*@?(?:"%_prog%"|"(?:%dp0%|%~dp0)[\\/]node\.exe"|node(?:\.exe)?)[ \t]+"(?:%dp0%|%~dp0)[\\/]([^"\r\n]+\.(?:js|mjs|cjs))"[ \t]+%\*[ \t]*\r?$/im)?.[1];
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
  const candidate = locateLocalExecutables(binary, { env, cwd })[0];
  if (!candidate) return { file: binary, args: [], env };
  const invocation = directCliInvocation(candidate, env);
  if (invocation) return invocation;
  throw new Error(`Cannot launch Windows CLI wrapper directly: ${candidate}`);
}

function versionProbeInvocation(binaryPath: string, env: NodeJS.ProcessEnv, directOnly: boolean) {
  const direct = directCliInvocation(binaryPath, env);
  if (direct) return { ...direct, args: [...direct.args, "--version"] };
  if (directOnly || !path.isAbsolute(binaryPath) || /[\0"\r\n]/.test(binaryPath)) {
    throw new Error(`Cannot launch Windows CLI wrapper directly: ${binaryPath}`);
  }
  // Some vendor launchers require setup in their batch file. This fallback is limited to the fixed probe.
  return {
    file: executableEnvValue(env, "ComSpec", true) || "cmd.exe",
    args: ["/d", "/v:off", "/s", "/c", '""%HAOAGENT_CLI_VERSION_PATH%" --version"'],
    env: { ...env, HAOAGENT_CLI_VERSION_PATH: binaryPath },
    windowsVerbatimArguments: true,
  };
}

/**
 * Probes a CLI binary's `--version` and returns the installed entry point, including shims.
 */
export async function probeCliBinary(
  bin: string,
  options?: { versionTimeoutMs?: number; firstLineOnly?: boolean; env?: NodeJS.ProcessEnv; directOnly?: boolean }
): Promise<CliBinaryProbeResult> {
  const env = options?.env ?? process.env;
  const binaryPath = locateLocalExecutables(bin, { env })[0] ?? bin;
  const invocation = versionProbeInvocation(binaryPath, env, options?.directOnly ?? false);
  const { stdout, stderr } = await execFileAsync(invocation.file, invocation.args, {
    env: invocation.env,
    timeout: options?.versionTimeoutMs ?? 4000,
    windowsHide: true,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
  });
  const combined = (stdout || stderr).trim();
  const version =
    options?.firstLineOnly === false
      ? combined || "installed"
      : combined.split(/\r?\n/)[0]?.trim() || "installed";
  return { version, binaryPath, rawStdout: stdout };
}
