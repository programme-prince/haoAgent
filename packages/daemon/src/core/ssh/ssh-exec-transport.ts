import { EventEmitter } from "node:events";
import net from "node:net";
import { PassThrough } from "node:stream";
import type { Client, ClientChannel } from "ssh2";
import type { ProcessSpawnSpec, ProcessTransport, SpawnedTransportProcess } from "@haoagent/runtime";
import {
  RUNTIME_METADATA,
  validRemoteCwd,
  type RuntimeHealthInfo,
  type RuntimeType,
} from "@haoagent/shared";
import { quotePosixArg } from "./ssh-git.js";
import { SshError } from "./ssh-errors.js";
import { REMOTE_CONFIG_FALLBACK, REMOTE_MODEL_PROBE } from "./remote-model-probe.js";
import type { RemoteShellEnv } from "./remote-shell-env.js";

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BLOCKED_REMOTE_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "PWD",
  "OLDPWD",
  "TMP",
  "TEMP",
  "TMPDIR",
  "COMSPEC",
  "SYSTEMROOT",
  "WINDIR",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PATHEXT",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
  "HOMEDRIVE",
  "HOMEPATH",
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
]);

function looksLikeWindowsPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.includes("\\");
}

export function sanitizeRemoteEnv(env?: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!env) return out;
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    if (!ENV_KEY_RE.test(key)) continue;
    if (BLOCKED_REMOTE_ENV_KEYS.has(key.toUpperCase())) continue;
    if (value.includes("\0") || value.length > 32_768) continue;
    if ((key.endsWith("_DIR") || key.endsWith("_PATH") || key.endsWith("_HOME")) && looksLikeWindowsPath(value)) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

// SSH exec does not source interactive shell rc files, so common per-user
// install locations (n/N_PREFIX, fnm, pnpm, yarn, volta, bun, ...) must be
// added explicitly. N_PREFIX defaults to ~/.n for the `n` version manager.
const REMOTE_PATH_PREAMBLE = [
  'export PATH="${N_PREFIX:-$HOME/.n}/bin:$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.volta/bin:$HOME/.local/share/fnm/aliases/default/bin:$HOME/.fnm/aliases/default/bin:$HOME/.bun/bin:$HOME/.local/share/pnpm:$HOME/.yarn/bin:$HOME/.asdf/shims:$HOME/.local/share/mise/shims:$HOME/.cargo/bin:$HOME/bin:/home/linuxbrew/.linuxbrew/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
  'for _nvm_bin in "$HOME"/.nvm/versions/node/*/bin; do [ -d "$_nvm_bin" ] && PATH="$_nvm_bin:$PATH"; done',
  'export PATH',
].join("; ");

export function remotePathPreamble(shellPath?: string): string {
  const extra = shellPath ? `; export PATH="$PATH":${quotePosixArg(shellPath)}` : "";
  return `${REMOTE_PATH_PREAMBLE}${extra}`;
}

function remoteEnvAssignments(shellEnv?: RemoteShellEnv): string[] {
  return Object.entries(sanitizeRemoteEnv(shellEnv?.env))
    .map(([k, v]) => `${k}=${quotePosixArg(v)}`);
}

export function buildRemoteSpawnCommand(spec: ProcessSpawnSpec, shellEnv?: RemoteShellEnv): string {
  if (!validRemoteCwd(spec.cwd)) {
    throw new SshError("config", `非法的远程工作目录路径: ${spec.cwd}`);
  }
  const cmd = spec.command.trim();
  if (!cmd || cmd.includes("\0") || looksLikeWindowsPath(cmd)) {
    throw new SshError("config", `非法的远程可执行命令: ${spec.command}`);
  }
  // Exports from the user's remote shell (~/.bashrc, ~/.zshrc, ...) are merged
  // first; explicit daemon-supplied env (bot config, hub tokens) wins.
  const envVars = sanitizeRemoteEnv({ ...(shellEnv?.env ?? {}), ...spec.env });
  if (Object.entries(envVars).some(([key, value]) =>
    /^(?:ANTHROPIC_(?:.*_)?MODEL|OPENAI_MODEL|CODEX_MODEL)$/i.test(key) && /^group\//i.test(value.trim()))) {
    throw new SshError("config", "远端 CLI 不能使用本机 group/ 路由别名，请选择远端实际模型");
  }
  const envAssignments = Object.entries(envVars).map(
    ([k, v]) => `${k}=${quotePosixArg(v)}`
  );
  const quotedCmd = quotePosixArg(cmd);
  const quotedArgs = spec.args.map((arg) => quotePosixArg(arg));
  const execParts = [
    ...(envAssignments.length > 0 ? ["env", ...envAssignments] : []),
    quotedCmd,
    ...quotedArgs,
  ];
  return `${remotePathPreamble(shellEnv?.path)}; cd -- ${quotePosixArg(spec.cwd)} && exec ${execParts.join(" ")}`;
}

class SshSpawnedProcess extends EventEmitter implements SpawnedTransportProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  private _killed = false;
  private _exitCode: number | null = null;
  private _signalCode: NodeJS.Signals | null = null;
  private channel: ClientChannel | null = null;
  private finished = false;
  private pendingKillSignal: NodeJS.Signals | null = null;
  private readonly onHostAbort: () => void;
  private readonly onSpecAbort?: () => void;

  get killed(): boolean {
    return this._killed;
  }

  get exitCode(): number | null {
    return this._exitCode;
  }

  get signalCode(): NodeJS.Signals | null {
    return this._signalCode;
  }

  constructor(
    client: Client,
    hostSignal: AbortSignal,
    spec: ProcessSpawnSpec,
    shellEnv?: RemoteShellEnv
  ) {
    super();
    this.onHostAbort = () => this.finish(-1, null, new SshError("channel", "远程 SSH 连接已断开"));
    hostSignal.addEventListener("abort", this.onHostAbort, { once: true });

    if (spec.signal) {
      this.onSpecAbort = () => {
        this.kill("SIGTERM");
      };
      if (spec.signal.aborted) {
        this.pendingKillSignal = "SIGTERM";
        this._killed = true;
      } else {
        spec.signal.addEventListener("abort", this.onSpecAbort, { once: true });
      }
    }

    let command: string;
    try {
      command = buildRemoteSpawnCommand(spec, shellEnv);
    } catch (error) {
      queueMicrotask(() => {
        this.finish(1, null, error instanceof Error ? error : new Error(String(error)));
      });
      return;
    }

    if (hostSignal.aborted) {
      queueMicrotask(() => {
        this.finish(-1, null, new SshError("channel", "远程 SSH 连接已断开"));
      });
      return;
    }

    try {
      client.exec(command, (err, stream) => {
        if (err || !stream) {
          this.finish(-1, null, new SshError("channel", err?.message || "无法在远程主机启动智能体进程"));
          return;
        }
        if (this.finished) {
          try { stream.close(); } catch { /* ignore */ }
          return;
        }
        this.channel = stream;

        this.stdin.pipe(stream);
        stream.pipe(this.stdout);
        stream.stderr.pipe(this.stderr);

        let remoteExitCode: number | null = null;
        let remoteSignal: NodeJS.Signals | null = null;

        stream.once("exit", (code: number | null, signalName?: string) => {
          remoteExitCode = typeof code === "number" ? code : null;
          if (signalName) {
            remoteSignal = (signalName.startsWith("SIG") ? signalName : `SIG${signalName}`) as NodeJS.Signals;
          }
        });
        stream.on("error", (streamErr: Error) => {
          this.finish(remoteExitCode ?? -1, remoteSignal, streamErr);
        });
        stream.once("close", (code?: number | null) => {
          const finalCode = remoteExitCode ?? (typeof code === "number" ? code : 0);
          this.finish(finalCode, remoteSignal);
        });

        if (this.pendingKillSignal) {
          this.deliverKill(this.pendingKillSignal);
        }
      });
    } catch (error) {
      queueMicrotask(() => {
        this.finish(-1, null, error instanceof Error ? error : new Error(String(error)));
      });
    }
  }

  private deliverKill(sig: NodeJS.Signals) {
    if (!this.channel) return;
    const sshSig = sig.replace(/^SIG/, "");
    try {
      this.channel.signal(sshSig);
    } catch {
      // Some SSH servers ignore channel signals; closing stream still tears down remote process.
    }
    try {
      this.channel.end();
      this.channel.close();
    } catch {
      // ignore
    }
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.finished) return false;
    this._killed = true;
    this.pendingKillSignal = signal;
    this.deliverKill(signal);
    return true;
  }

  private finish(code: number | null, signal: NodeJS.Signals | null, error?: Error) {
    if (this.finished) return;
    this.finished = true;
    this._exitCode = code;
    this._signalCode = signal;
    try {
      this.stdout.end();
      this.stderr.end();
      this.stdin.end();
    } catch {
      // ignore
    }
    if (this.channel) {
      try {
        this.stdin.unpipe(this.channel);
        this.channel.unpipe(this.stdout);
        this.channel.stderr.unpipe(this.stderr);
      } catch {
        // ignore
      }
      this.channel = null;
    }
    if (error) {
      this.emit("error", error);
    }
    this.emit("exit", code, signal);
    this.emit("close", code, signal);
  }
}

export function createSshProcessTransport(
  client: Client,
  signal: AbortSignal,
  hostId: string,
  getShellEnv?: () => RemoteShellEnv | undefined
): ProcessTransport {
  return {
    kind: "ssh",
    hostId,
    spawn(spec: ProcessSpawnSpec): SpawnedTransportProcess {
      return new SshSpawnedProcess(client, signal, spec, getShellEnv?.());
    },
  };
}

export interface RemoteHostCapabilities {
  platform: "linux" | "darwin" | "unknown";
  hasGit: boolean;
  hasTmux: boolean;
  hasNode: boolean;
}

export interface RemoteRuntimesProbeResult {
  runtimes: RuntimeHealthInfo[];
  capabilities: RemoteHostCapabilities;
}

export function buildRemoteProbeScript(shellEnv?: RemoteShellEnv): string {
  const assignments = remoteEnvAssignments(shellEnv);
  const envPrefix = assignments.length ? `env ${assignments.join(" ")} ` : "";
  return [
    remotePathPreamble(shellEnv?.path),
    'printf "PLATFORM=%s\\n" "$(uname -s 2>/dev/null || echo unknown)"',
    'set --',
    'for bin in claude codex pi opencode git tmux node; do',
    '  p=$(command -v "$bin" 2>/dev/null || true)',
    '  if [ -n "$p" ]; then',
    '    v=""',
    '    case "$bin" in claude|codex|pi)',
    '      set -- "$@" "$bin"',
    '      if command -v timeout >/dev/null 2>&1; then',
    '        v=$(timeout -k 1 1 "$p" --version 2>/dev/null | head -c 512 | grep -Eo "[0-9]+[.][0-9]+[.][0-9]+" | head -n 1)',
    '      fi ;;',
    '    esac',
    '    printf "BIN=%s\\t%s\\t%s\\n" "$bin" "$p" "$v"',
    '  fi',
    'done',
    'if [ "$#" -gt 0 ] && command -v node >/dev/null 2>&1; then',
    `  ${envPrefix}node - "$@" 2>/dev/null <<'HAOAGENT_MODELS'`,
    REMOTE_MODEL_PROBE,
    'HAOAGENT_MODELS',
    'elif [ "$#" -gt 0 ] && command -v python3 >/dev/null 2>&1; then',
    `  ${envPrefix}python3 -I - "$@" 2>/dev/null <<'HAOAGENT_CONFIG'`,
    REMOTE_CONFIG_FALLBACK,
    'HAOAGENT_CONFIG',
    'fi',
  ].join("\n");
}

const PROBED_RUNTIMES: Array<{
  type: RuntimeType;
  bin: string;
  installCommand: string;
  loginCommand: string;
  docsUrl: string;
  hint: string;
}> = [
  {
    type: "claude-sdk",
    bin: "claude",
    installCommand: "npm install -g @anthropic-ai/claude-code",
    loginCommand: "claude auth login",
    docsUrl: "https://docs.anthropic.com/en/docs/claude-code/overview",
    hint: "远程主机未检测到 claude CLI，请在远程终端安装并登录",
  },
  {
    type: "codex-app",
    bin: "codex",
    installCommand: "npm install -g @openai/codex",
    loginCommand: "codex login",
    docsUrl: "https://github.com/openai/codex",
    hint: "远程主机未检测到 codex CLI，请在远程终端安装并登录",
  },
  {
    type: "pi",
    bin: "pi",
    installCommand: "npm install -g @earendil-works/pi-coding-agent",
    loginCommand: "pi",
    docsUrl: "https://pi.dev/",
    hint: "远程主机未检测到 pi CLI",
  },
  {
    type: "opencode",
    bin: "opencode",
    installCommand: "curl -fsSL https://opencode.ai/install | bash",
    loginCommand: "opencode auth login",
    docsUrl: "https://opencode.ai/",
    hint: "远程主机未检测到 opencode CLI",
  },
];

const EFFORT_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
const normalizeProbeEffort = (value: string | undefined): string | undefined => {
  const effort = (value ?? "").trim().toLowerCase();
  return EFFORT_RE.test(effort) ? effort : undefined;
};

export function parseRemoteProbeOutput(stdout: string): RemoteRuntimesProbeResult {
  let platform: RemoteHostCapabilities["platform"] = "unknown";
  const found = new Map<string, { path: string; version: string }>();

  const models = new Map<string, Map<string, { id: string; label: string; isDefault: boolean }>>();
  const missingEnv = new Map<string, string>();
  const defaultEfforts = new Map<string, string>();
  const modelEfforts = new Map<string, Map<string, { defaultEffort?: string; efforts?: string[] }>>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("PLATFORM=")) {
      const p = line.slice("PLATFORM=".length).toLowerCase();
      if (p.includes("linux")) platform = "linux";
      else if (p.includes("darwin")) platform = "darwin";
    } else if (line.startsWith("BIN=")) {
      const [bin, binPath = "", version = ""] = line.slice("BIN=".length).split("\t");
      if (bin && binPath) {
        found.set(bin, { path: binPath.trim(), version: version.trim() });
      }
    } else if (line.startsWith("MISSING_ENV=")) {
      const [bin, key] = line.slice("MISSING_ENV=".length).split("\t");
      if (key && key.length <= 128 && ENV_KEY_RE.test(key)) missingEnv.set(bin, key);
    } else if (line.startsWith("MODEL=")) {
      const [bin, id, flag] = line.slice("MODEL=".length).split("\t");
      if (!id || !/^[\w][\w.\/:@+\[\]-]{0,119}$/.test(id) || /^(group\/|sk-)/i.test(id)) continue;
      const options = models.get(bin) ?? new Map();
      if (options.size < 96 && !options.has(id)) {
        options.set(id, { id, label: id, isDefault: flag === "default" });
        models.set(bin, options);
      }
    } else if (line.startsWith("EFFORT=")) {
      const [bin, effort] = line.slice("EFFORT=".length).split("\t");
      const normalized = normalizeProbeEffort(effort);
      if (bin && normalized) defaultEfforts.set(bin, normalized);
    } else if (line.startsWith("MODEL_EFFORT=")) {
      const [bin, id, effort = "", list = ""] = line.slice("MODEL_EFFORT=".length).split("\t");
      if (!bin || !id || !/^[\w][\w.\/:@+\[\]-]{0,119}$/.test(id) || /^(group\/|sk-)/i.test(id)) continue;
      const normalized = normalizeProbeEffort(effort);
      const efforts: string[] = [];
      for (const raw of list.split(",")) {
        const item = normalizeProbeEffort(raw);
        if (item && !efforts.includes(item) && efforts.length < 40) efforts.push(item);
      }
      if (!normalized && efforts.length === 0) continue;
      const byModel = modelEfforts.get(bin) ?? new Map();
      byModel.set(id, {
        ...(normalized ? { defaultEffort: normalized } : {}),
        ...(efforts.length > 0 ? { efforts } : {}),
      });
      modelEfforts.set(bin, byModel);
    }
  }

  const runtimes: RuntimeHealthInfo[] = PROBED_RUNTIMES.map((entry) => {
    const hit = found.get(entry.bin);
    const meta = RUNTIME_METADATA[entry.type];
    const unsupported = entry.type === "opencode";
    const key = hit && missingEnv.get(entry.bin);
    const hint = unsupported
      ? "远程 SSH 暂不支持 OpenCode，请选择其他智能体"
      : !hit ? entry.hint
      : key ? `${meta.shortLabel} 缺少环境变量 ${key}，请写入远程 shell 启动文件（如 ~/.bashrc、~/.zshrc）后重新检测` : undefined;
    const runtimeEffort = defaultEfforts.get(entry.bin);
    const effortsFor = modelEfforts.get(entry.bin);
    const probedModels = Array.from(models.get(entry.bin)?.values() ?? []).map((model) => {
      const info = effortsFor?.get(model.id);
      const defaultReasoningEffort = info?.defaultEffort ?? runtimeEffort;
      return {
        ...model,
        ...(info?.efforts ? { reasoningEfforts: info.efforts } : {}),
        ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
      };
    });
    return {
      type: entry.type,
      displayName: meta.displayName,
      description: hint ?? meta.displayName,
      available: !hint,
      ...(hit && { binaryPath: hit.path, version: hit.version || undefined }),
      ...(hint && { hint }),
      ...(key && !unsupported && { authStatus: "unauthenticated", authDetail: hint }),
      installCommand: entry.installCommand,
      loginCommand: entry.loginCommand,
      docsUrl: entry.docsUrl,
      isDebug: false,
      models: !hit || unsupported ? [] : probedModels,
    };
  });

  return {
    runtimes,
    capabilities: {
      platform,
      hasGit: found.has("git"),
      hasTmux: found.has("tmux"),
      hasNode: found.has("node"),
    },
  };
}

export function probeRemoteRuntimes(
  client: Client,
  signal: AbortSignal,
  timeoutMs = 15_000,
  shellEnv?: RemoteShellEnv
): Promise<RemoteRuntimesProbeResult> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new SshError("channel", "远程连接已断开"));
    let settled = false;
    let streamRef: ClientChannel | undefined;
    const chunks: Buffer[] = [];
    let bytes = 0;

    const finish = (err?: SshError, out?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (err) {
        try { streamRef?.close(); } catch { /* ignore */ }
        reject(err);
      } else {
        resolve(parseRemoteProbeOutput(out ?? ""));
      }
    };

    const onAbort = () => finish(new SshError("channel", "远程连接已断开"));
    const timer = setTimeout(() => finish(new SshError("channel", "探测远程智能体环境超时")), timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      client.exec(buildRemoteProbeScript(shellEnv), (err, stream) => {
        if (err || !stream) {
          return finish(new SshError("channel", err?.message || "无法探测远程主机环境"));
        }
        if (settled) return stream.close();
        streamRef = stream;
        stream.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 128 * 1024) return finish(new SshError("channel", "远程环境探测结果过大"));
          chunks.push(chunk);
        });
        stream.stderr.resume();
        stream.once("error", () => finish(new SshError("channel", "远程环境探测通道异常")));
        stream.once("close", () => finish(undefined, Buffer.concat(chunks).toString("utf8")));
      });
    } catch (error) {
      finish(new SshError("channel", error instanceof Error ? error.message : "无法探测远程主机环境"));
    }
  });
}

export interface SshReverseHttpTunnel {
  remotePort: number;
  close(): void;
}

/**
 * Opens an ephemeral reverse TCP forward on the remote host (127.0.0.1:0 -> local 127.0.0.1:localPort)
 * so remote CLI agents can securely reach the local haoAgent Hub MCP endpoint over SSH.
 */
export function openSshReverseHttpTunnel(
  client: Client,
  signal: AbortSignal,
  localPort: number
): Promise<SshReverseHttpTunnel> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new SshError("channel", "远程连接已断开"));
    let closed = false;
    let allocatedPort = 0;
    const sockets = new Set<net.Socket>();

    const onTcpConnection = (
      info: { destIP: string; destPort: number; srcIP: string; srcPort: number },
      accept: () => ClientChannel,
      rejectConn: () => void
    ) => {
      if (closed || info.destPort !== allocatedPort) return;
      const upstream = accept();
      const localSocket = net.connect({ host: "127.0.0.1", port: localPort });
      sockets.add(localSocket);
      const cleanup = () => {
        sockets.delete(localSocket);
        localSocket.destroy();
        try { upstream.close(); } catch { /* ignore */ }
      };
      localSocket.on("error", cleanup);
      upstream.on("error", cleanup);
      localSocket.on("close", cleanup);
      upstream.on("close", cleanup);
      upstream.pipe(localSocket);
      localSocket.pipe(upstream);
      void rejectConn;
    };

    const close = () => {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", close);
      client.off("tcp connection", onTcpConnection);
      for (const s of sockets) s.destroy();
      sockets.clear();
      if (allocatedPort > 0) {
        try {
          client.unforwardIn("127.0.0.1", allocatedPort, () => {});
        } catch {
          // ignore
        }
      }
    };

    signal.addEventListener("abort", close, { once: true });

    try {
      client.forwardIn("127.0.0.1", 0, (err, port) => {
        if (err || !port) {
          close();
          return reject(new SshError("channel", err?.message || "远程主机未允许 SSH 反向端口转发"));
        }
        if (closed) {
          try { client.unforwardIn("127.0.0.1", port, () => {}); } catch { /* ignore */ }
          return reject(new SshError("channel", "远程连接已断开"));
        }
        allocatedPort = port;
        client.on("tcp connection", onTcpConnection);
        resolve({ remotePort: port, close });
      });
    } catch (error) {
      close();
      reject(new SshError("channel", error instanceof Error ? error.message : "无法建立远程 MCP 隧道"));
    }
  });
}

export interface RemoteShellExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

/**
 * Executes a shell command in a validated remote POSIX directory over SSH exec.
 * Callers MUST enforce user approval / policy checks before invoking.
 */
export function execRemoteShellCommand(
  client: Client,
  signal: AbortSignal,
  cwd: string,
  command: string,
  options?: { timeoutMs?: number; maxBuffer?: number }
): Promise<RemoteShellExecResult> {
  if (!validRemoteCwd(cwd)) return Promise.reject(new SshError("config", "非法的远程工作目录路径"));
  const trimmed = command.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.length > 16_384) {
    return Promise.reject(new SshError("config", "远程命令格式无效或过长"));
  }
  const timeoutMs = Math.min(Math.max(options?.timeoutMs ?? 30_000, 1000), 180_000);
  const maxBuffer = Math.min(Math.max(options?.maxBuffer ?? 128 * 1024, 4096), 1024 * 1024);
  const wrapped = `${REMOTE_PATH_PREAMBLE}; cd -- ${quotePosixArg(cwd)} && sh -c ${quotePosixArg(trimmed)}`;

  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new SshError("channel", "远程连接已断开"));
    let settled = false;
    let streamRef: ClientChannel | undefined;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;

    const finish = (err?: SshError, result?: RemoteShellExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (err) {
        try { streamRef?.close(); } catch { /* ignore */ }
        reject(err);
      } else {
        resolve(result!);
      }
    };

    const onAbort = () => finish(new SshError("channel", "远程连接已断开"));
    const timer = setTimeout(() => {
      try { streamRef?.signal("KILL"); } catch { /* ignore */ }
      finish(new SshError("channel", `远程命令执行超时（>${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      client.exec(wrapped, (err, stream) => {
        if (err || !stream) {
          return finish(new SshError("channel", err?.message || "无法启动远程命令"));
        }
        streamRef = stream;
        let exitCode: number | null = null;
        stream.on("data", (chunk: Buffer) => {
          if (stdoutBytes + chunk.length <= maxBuffer) {
            stdoutChunks.push(chunk);
            stdoutBytes += chunk.length;
          } else {
            const remain = maxBuffer - stdoutBytes;
            if (remain > 0) {
              stdoutChunks.push(chunk.subarray(0, remain));
              stdoutBytes += remain;
            }
            truncated = true;
          }
        });
        stream.stderr.on("data", (chunk: Buffer) => {
          if (stderrBytes + chunk.length <= 64 * 1024) {
            stderrChunks.push(chunk);
            stderrBytes += chunk.length;
          } else {
            truncated = true;
          }
        });
        stream.once("exit", (code: number | null) => { exitCode = code; });
        stream.once("error", () => finish(new SshError("channel", "远程命令通道异常")));
        stream.once("close", (code?: number | null) => {
          finish(undefined, {
            exitCode: exitCode ?? code ?? 0,
            stdout: Buffer.concat(stdoutChunks).toString("utf8"),
            stderr: Buffer.concat(stderrChunks).toString("utf8"),
            truncated,
          });
        });
      });
    } catch (error) {
      finish(new SshError("channel", error instanceof Error ? error.message : "无法启动远程命令"));
    }
  });
}

/**
 * Searches literal text inside a remote workspace directory using rg with grep fallback.
 */
export async function searchRemoteWorkspace(
  client: Client,
  signal: AbortSignal,
  rootDir: string,
  query: string,
  targetPath?: string,
  maxResults = 50
): Promise<{ matches: string[]; truncated: boolean }> {
  if (!validRemoteCwd(rootDir)) throw new SshError("config", "非法的远程工作目录路径");
  if (!query || query.includes("\0") || query.length > 1024) {
    throw new SshError("config", "搜索关键词无效");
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
  const res = await execRemoteShellCommand(client, signal, rootDir, script, {
    timeoutMs: 20_000,
    maxBuffer: 128 * 1024,
  });
  const lines = res.stdout.split(/\r?\n/).filter(Boolean);
  const truncated = res.truncated || lines.length > limit;
  return { matches: lines.slice(0, limit), truncated };
}
