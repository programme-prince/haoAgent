import { dtCurrent } from "./desktop-locale.js";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { spawn, type IPty } from "node-pty";
import { applyTerminalRuntimeEnv } from "@haoagent/shared/local-executable";
import type { TerminalAction, TerminalEvent, TerminalStart } from "@haoagent/shared";

// One host per shell. Exit explicitly after the last IPC write: ConPTY workers
// can keep an otherwise idle Electron-as-Node process alive on Windows.
let shell: IPty | undefined;
let ending = false;
let stopping = false;
let outstanding = 0;
const maxInFlight = 16;

function finish(code: number, error?: string) {
  if (ending) return;
  ending = true;
  if (!process.connected) process.exit(0);
  setTimeout(() => process.exit(1), 1000).unref();
  process.send!({ type: "exit", code, error } satisfies TerminalEvent, () => process.exit(0));
}

function stop() {
  if (ending || stopping) return;
  stopping = true;
  if (!shell) return finish(-1);
  setTimeout(() => finish(-1), 1500);
  shell.resume();
  shell.kill();
}

type HostStartOptions = TerminalStart & {
  spawnFile?: string;
  spawnArgs?: string[];
  runAsNode?: boolean;
  bundledNodeDir?: string;
  managedNpmPrefix?: string;
};

function resolveWslExe(env: NodeJS.ProcessEnv): string {
  const candidates: string[] = [];
  for (const dir of (env.PATH || env.Path || "").split(";")) {
    const trimmed = dir.trim().replace(/^"|"$/g, "");
    if (trimmed && isAbsolute(trimmed)) candidates.push(join(trimmed, "wsl.exe"));
  }
  if (env.SystemRoot) candidates.push(join(env.SystemRoot, "System32", "wsl.exe"));
  if (env.windir) candidates.push(join(env.windir, "System32", "wsl.exe"));
  if (env.LOCALAPPDATA) candidates.push(join(env.LOCALAPPDATA, "Microsoft", "WindowsApps", "wsl.exe"));
  for (const cand of candidates) {
    if (statSync(cand, { throwIfNoEntry: false })?.isFile()) return cand;
  }
  return "wsl.exe";
}

function start({ cwd, shell: kind, hostId, wslDistro, cols, rows, spawnFile, spawnArgs, runAsNode, bundledNodeDir, managedNpmPrefix }: HostStartOptions) {
  const isWslDistro = kind === "wsl" && Boolean(wslDistro);
  if (kind === "ssh" || (hostId !== undefined && !isWslDistro)) throw new Error(dtCurrent("terminal.localHostNoRemote"));
  let env = { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor" } as NodeJS.ProcessEnv;
  for (const name of Object.keys(env)) {
    if (/^(ELECTRON_|HAOAGENT_|NODE_CHANNEL_|NODE_OPTIONS$|CLAUDECODE$|CLAUDE_CODE_ENTRYPOINT$)/i.test(name)) delete env[name];
  }
  if (runAsNode) env.ELECTRON_RUN_AS_NODE = "1";
  if (bundledNodeDir || managedNpmPrefix) {
    env = applyTerminalRuntimeEnv(env, { bundledNodeDir, managedNpmPrefix });
  }
  const system = join(env.SystemRoot || "C:\\Windows", "System32");
  // wsl --cd accepts a Windows path or (with -d <distro>) a native Linux POSIX path.
  const file = spawnFile
    ? spawnFile
    : kind === "wsl" ? resolveWslExe(env) : kind === "git-bash" ? process.env.HAOAGENT_GIT_BASH! : kind === "cmd" ? join(system, "cmd.exe") : kind === "powershell"
      ? join(system, "WindowsPowerShell", "v1.0", "powershell.exe") : env.SHELL || "/bin/sh";
  if (!spawnFile && kind === "git-bash") env.CHERE_INVOKING = "1";
  const args = spawnFile
    ? (spawnArgs ?? [])
    : kind === "wsl"
      ? (wslDistro ? ["-d", wslDistro, "--cd", cwd] : ["--cd", cwd])
      : kind === "git-bash" ? ["--login", "-i"] : kind === "powershell" ? ["-NoLogo"] : kind === "cmd" ? ["/d"] : [];
  // For native WSL POSIX cwd, pass a valid Windows directory to node-pty; wsl.exe --cd handles the Linux path.
  const spawnCwd = isWslDistro && process.platform === "win32" ? (env.SystemRoot || homedir()) : cwd;
  // The bundled ConPTY closes the whole console without racing node-pty's
  // separate AttachConsole helper against an already exiting shell.
  shell = spawn(file, args, { cwd: spawnCwd, cols, rows, env, name: env.TERM, useConptyDll: process.platform === "win32" });
  process.send!({ type: "ready", pid: shell.pid } satisfies TerminalEvent);
  shell.onData(data => {
    if (ending || stopping || !process.connected) return;
    if (++outstanding === maxInFlight) shell!.pause();
    process.send!({ type: "output", data } satisfies TerminalEvent);
  });
  shell.onExit(({ exitCode }) => finish(exitCode));
}

process.on("disconnect", stop);
process.on("message", (action: TerminalAction | { type: "start"; options: HostStartOptions }) => {
  if (ending || stopping) return;
  try {
    if (action.type === "stop") stop();
    else if (action.type === "start" && !shell) start(action.options);
    else if (action.type === "input") shell?.write(action.data);
    else if (action.type === "resize") shell?.resize(action.cols, action.rows);
    else if (action.type === "ack" && outstanding > 0) {
      outstanding -= 1;
      if (outstanding === maxInFlight - 1) shell?.resume();
    }
  } catch (error) {
    try { shell?.kill(); } catch { /* already closed */ }
    finish(-1, error instanceof Error ? error.message : dtCurrent("terminal.processError"));
  }
});
