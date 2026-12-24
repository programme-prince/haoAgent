import { execFile, spawn, type SpawnOptions } from "node:child_process";
import { readFile, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const INSTALL_TIMEOUT_MS = 360_000;
const MAX_OUTPUT_LENGTH = 256 * 1024;
const MAX_ATTEMPTS = 2;

export type InstallCommand =
  | {
      command: string;
      file: string;
      args: string[];
      options?: Pick<SpawnOptions, "env" | "windowsVerbatimArguments">;
    }
  | {
      command: string;
      shell: "cmd.exe" | "powershell.exe" | "bash";
      shellArgs: string[];
      options?: Pick<SpawnOptions, "env" | "windowsVerbatimArguments">;
    };

export async function findInstalledBinary(detectedPath: string | undefined, bin: string): Promise<string | undefined> {
  const isWin = process.platform === "win32";
  if (detectedPath && path.isAbsolute(detectedPath)) {
    if (!isWin || (await stat(detectedPath).catch(() => undefined))?.isFile()) return path.normalize(detectedPath);
  }
  if (isWin && /["\r\n]/.test(bin)) return undefined;
  try {
    // where.exe otherwise writes in the active Windows code page, which can corrupt a Unicode path.
    const options = { timeout: 3000, windowsHide: true };
    const { stdout } = isWin
      ? await execFileAsync("cmd.exe", ["/d", "/v:off", "/s", "/c",
          'chcp 65001 >nul & where.exe "%HAOAGENT_RUNTIME_LOOKUP%"'], {
          ...options,
          windowsVerbatimArguments: true,
          env: { ...process.env, HAOAGENT_RUNTIME_LOOKUP: bin },
        })
      : await execFileAsync("which", [detectedPath || bin], options);
    const located = stdout.split(/\r?\n/).map((line) => line.trim()).find((line) => path.isAbsolute(line));
    return located ? path.resolve(located) : undefined;
  } catch {
    return undefined;
  }
}

export async function findNpmPrefix(binaryPath: string, packageName: string, bin: string): Promise<string | undefined> {
  const isWin = process.platform === "win32";
  const modules = isWin ? "node_modules" : path.join("lib", "node_modules");
  const packageDir = path.join(modules, packageName);
  const marker = path.sep + packageDir + path.sep;
  const packageIndex = isWin
    ? binaryPath.toLowerCase().lastIndexOf(marker.toLowerCase())
    : binaryPath.lastIndexOf(marker);

  // Some adapters resolve the executable inside the package, rather than the global shim.
  const directory = path.dirname(binaryPath);
  const prefix = packageIndex >= 0
    ? path.resolve(binaryPath.slice(0, packageIndex + 1))
    : isWin ? directory : path.dirname(await realpath(directory).catch(() => directory));
  const shim = packageIndex >= 0
    ? path.join(prefix, isWin ? `${bin}.cmd` : path.join("bin", bin))
    : binaryPath;

  try {
    if (isWin) {
      const extension = path.extname(shim).toLowerCase();
      if (extension && extension !== ".cmd" && extension !== ".ps1") return undefined;
      const contents = await readFile(shim, "utf8");
      const packageTarget = `node_modules/${packageName}/`.toLowerCase();
      return contents.replaceAll("\\", "/").toLowerCase().includes(packageTarget) ? prefix : undefined;
    }

    const shimDir = await realpath(path.dirname(shim));
    if (shimDir !== path.join(prefix, "bin")) return undefined;
    const target = path.resolve(shimDir, await readlink(shim));
    return target.startsWith(path.join(prefix, packageDir) + path.sep) ? prefix : undefined;
  } catch {
    return undefined;
  }
}

export function npmInstallCommand(packageName: string, prefix?: string, registry?: string): InstallCommand {
  // The prefix is a filesystem path discovered by CLI probing. It is expanded by
  // cmd.exe via %HAOAGENT_RUNTIME_NPM_PREFIX%, so a value containing quotes or
  // newlines could escape the surrounding quotes and inject commands
  // (CodeQL js/shell-command-injection-from-environment). Only plain absolute
  // paths are accepted; anything else falls back to npm's default global prefix.
  const safePrefix = prefix && path.isAbsolute(prefix) && !/["\r\n]/.test(prefix) ? prefix : undefined;
  const args = [
    "install", "-g", packageName,
    ...(safePrefix ? ["--prefix", safePrefix] : []),
    ...(registry ? ["--registry", registry] : []),
  ];
  const command = `npm ${args.slice(0, 3).join(" ")}${safePrefix ? ` --prefix "${safePrefix}"` : ""}${
    registry ? ` --registry ${registry}` : ""
  }`;
  if (process.platform !== "win32") {
    return { command, file: "npm", args };
  }

  // cmd runs npm.cmd. Expand the prefix once, inside quotes, so spaces and shell characters
  // in the path are passed as part of the argument.
  return {
    command,
    shell: "cmd.exe",
    shellArgs: ["/d", "/v:off", "/s", "/c", "npm", ...args.slice(0, 3),
      ...(safePrefix ? ["--prefix", '"%HAOAGENT_RUNTIME_NPM_PREFIX%"'] : []),
      ...(registry ? ["--registry", registry] : [])],
    options: {
      windowsVerbatimArguments: true,
      env: { ...process.env, HAOAGENT_RUNTIME_NPM_PREFIX: safePrefix?.endsWith(path.sep) ? safePrefix + "." : safePrefix },
    },
  };
}

async function runInstallAttempt(plan: InstallCommand, attempt: number) {
  const started = performance.now();
  const isWin = process.platform === "win32";
  const spawnOptions: SpawnOptions = {
    ...plan.options,
    detached: !isWin,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  };
  const child = "shell" in plan
    ? // The paths in `shellArgs` come from findInstalledBinary/findNpmPrefix
      // (local CLI discovery, not network input), and npmInstallCommand already
      // rejects quotes/newlines in the prefix. This spawn of a locally probed
      // absolute path is the intended behavior.
      // codeql[js/shell-command-injection-from-environment] — locally probed path, not attacker-controlled
      spawn(plan.shell, plan.shellArgs, spawnOptions)
    // codeql[js/shell-command-injection-from-environment] — locally probed path, not attacker-controlled
    : spawn(plan.file, plan.args, spawnOptions);
  let stdout = "";
  let stderr = "";
  let error: NodeJS.ErrnoException | undefined;
  let timedOut = false;
  let cleanup: Promise<void> | undefined;
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    stdout = (stdout + chunk).slice(-MAX_OUTPUT_LENGTH);
  });
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-MAX_OUTPUT_LENGTH);
  });
  child.on("error", (err) => { error = err; });

  const timeout = setTimeout(() => {
    timedOut = true;
    cleanup = (async () => {
      if (child.pid) {
        try {
          if (isWin) {
            await execFileAsync("taskkill.exe", ["/pid", String(child.pid), "/T", "/F"], {
              timeout: 5000,
              windowsHide: true,
            });
          } else {
            process.kill(-child.pid, "SIGKILL");
          }
        } catch {
          child.kill("SIGKILL");
        }
      }
      child.stdout!.destroy();
      child.stderr!.destroy();
    })();
  }, INSTALL_TIMEOUT_MS);

  const { exitCode, signal } = await new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => child.once("close", (exitCode, signal) => resolve({ exitCode, signal }))
  );
  clearTimeout(timeout);
  await cleanup;
  const details = [
    `第 ${attempt}/${MAX_ATTEMPTS} 次尝试`,
    `exitCode=${exitCode ?? "—"}`,
    `signal=${signal ?? "—"}`,
    `耗时 ${Math.round(performance.now() - started)} ms`,
    timedOut ? `超时（${INSTALL_TIMEOUT_MS / 1000} 秒）` : undefined,
    error?.code ? `error=${error.code}` : undefined,
  ].filter(Boolean).join(" · ");
  return {
    ok: exitCode === 0 && !error && !timedOut,
    output: [details, stdout.trim(), stderr.trim(), error?.message].filter(Boolean).join("\n"),
  };
}

export function isUpdateAlreadyInProgressOutput(output: string): boolean {
  return /\bupdate already in progress\b/i.test(output);
}

export async function runInstallCommand(plan: InstallCommand): Promise<{ ok: boolean; output: string }> {
  const output = [plan.command];
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const result = await runInstallAttempt(plan, attempt);
    output.push(result.output);
    if (result.ok) return { ok: true, output: output.join("\n\n") };
    // Avoid immediately retrying when the CLI itself reports an active update lock.
    if (isUpdateAlreadyInProgressOutput(result.output)) {
      return { ok: false, output: output.join("\n\n") };
    }
  }
  return { ok: false, output: output.join("\n\n") };
}
