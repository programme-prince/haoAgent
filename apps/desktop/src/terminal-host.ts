import { dtCurrent } from "./desktop-locale.js";
import { join } from "node:path";
import { spawn, type IPty } from "node-pty";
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
};

function start({ cwd, shell: kind, hostId, cols, rows, spawnFile, spawnArgs, runAsNode }: HostStartOptions) {
  if (kind === "ssh" || hostId !== undefined) throw new Error(dtCurrent("terminal.localHostNoRemote"));
  const env = { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor" } as NodeJS.ProcessEnv;
  for (const name of Object.keys(env)) {
    if (/^(ELECTRON_|HAOAGENT_|NODE_CHANNEL_|NODE_OPTIONS$|CLAUDECODE$|CLAUDE_CODE_ENTRYPOINT$)/i.test(name)) delete env[name];
  }
  if (runAsNode) env.ELECTRON_RUN_AS_NODE = "1";
  const system = join(env.SystemRoot || "C:\\Windows", "System32");
  // wsl --cd accepts a Windows path as one argv entry, including nonstandard mount roots.
  const file = spawnFile
    ? spawnFile
    : kind === "wsl" ? join(system, "wsl.exe") : kind === "git-bash" ? process.env.HAOAGENT_GIT_BASH! : kind === "cmd" ? join(system, "cmd.exe") : kind === "powershell"
      ? join(system, "WindowsPowerShell", "v1.0", "powershell.exe") : env.SHELL || "/bin/sh";
  if (!spawnFile && kind === "git-bash") env.CHERE_INVOKING = "1";
  const args = spawnFile
    ? (spawnArgs ?? [])
    : kind === "wsl" ? ["--cd", cwd] : kind === "git-bash" ? ["--login", "-i"] : kind === "powershell" ? ["-NoLogo"] : kind === "cmd" ? ["/d"] : [];
  // The bundled ConPTY closes the whole console without racing node-pty's
  // separate AttachConsole helper against an already exiting shell.
  shell = spawn(file, args, { cwd, cols, rows, env, name: env.TERM, useConptyDll: process.platform === "win32" });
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
