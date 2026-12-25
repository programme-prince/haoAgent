import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { Duplex } from "node:stream";
import { unsafeProxyCommand, type RemoteHost } from "@haoagent/shared";
import { locateLocalExecutables } from "@haoagent/shared/local-executable";
import { SshError } from "./ssh-errors.js";

const MAX_JUMP_HOPS = 8;
const HOP_RE = /^(?:[A-Za-z0-9._-]+@)?(?:\[[0-9a-fA-F:.]+\]|[A-Za-z0-9._-]+)(?::\d{1,5})?$/;

export function parseJumpHosts(raw: string): string[] {
  const hops = raw
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  if (hops.length === 0) throw new SshError("config", "跳板主机配置为空");
  if (hops.length > MAX_JUMP_HOPS) {
    throw new SshError("config", `跳板链最多支持 ${MAX_JUMP_HOPS} 跳`);
  }
  for (const hop of hops) {
    if (hop.startsWith("-") || !HOP_RE.test(hop)) {
      throw new SshError("config", `跳板主机格式无效: ${hop}`);
    }
  }
  return hops;
}

export function expandProxyCommand(
  template: string,
  host: string,
  port: number,
  username: string
): string {
  const trimmed = template.trim();
  if (!trimmed || unsafeProxyCommand(trimmed)) {
    throw new SshError("config", "ProxyCommand 包含不支持的字符");
  }
  const safeHost = host.trim();
  const safeUser = username.trim();
  if (!safeHost || unsafeProxyCommand(safeHost) || /[\s'"]/.test(safeHost)) {
    throw new SshError("config", "主机地址无法安全用于 ProxyCommand");
  }
  if (!safeUser || unsafeProxyCommand(safeUser) || /[\s'"]/.test(safeUser)) {
    throw new SshError("config", "用户名无法安全用于 ProxyCommand");
  }
  const tokens: Record<string, string> = {
    "%": "%",
    h: safeHost,
    p: String(port),
    r: safeUser,
  };
  const expanded = trimmed.replace(/%([%a-z])/gi, (_, key: string) => {
    if (tokens[key] === undefined) {
      throw new SshError("config", `ProxyCommand 含不支持的占位符: %${key}`);
    }
    return tokens[key];
  });
  if (/["&|<>^\r\n\0]/.test(expanded) || (process.platform === "win32" && expanded.includes("%"))) {
    throw new SshError("config", "展开后的 ProxyCommand 包含不支持的字符");
  }
  return expanded;
}

function resolveSystemSshBinary(): string {
  if (process.env.HAOAGENT_SYSTEM_SSH_PATH?.trim()) {
    return process.env.HAOAGENT_SYSTEM_SSH_PATH.trim();
  }
  const extraDirs = process.platform === "win32"
    ? [
        path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH"),
        path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "usr", "bin"),
      ]
    : [];
  const found = locateLocalExecutables("ssh", { extraDirs })[0];
  if (found) return found;
  if (process.platform === "win32") {
    return path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH", "ssh.exe");
  }
  return "/usr/bin/ssh";
}

function formatHostPort(host: string, port: number): string {
  const addr = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${addr}:${port}`;
}

export function buildJumpHostArgs(host: Pick<RemoteHost, "host" | "port" | "jumpHost" | "identityFile" | "identitiesOnly">): string[] {
  const hops = parseJumpHosts(host.jumpHost || "");
  const lastHop = hops[hops.length - 1];
  const intermediate = hops.slice(0, -1);
  const args = ["-o", "BatchMode=yes", "-o", "ClearAllForwardings=yes"];
  if (host.identityFile) args.push("-i", host.identityFile);
  if (host.identitiesOnly) args.push("-o", "IdentitiesOnly=yes");
  if (intermediate.length > 0) args.push("-J", intermediate.join(","));
  args.push("-W", formatHostPort(host.host, host.port), "--", lastHop);
  return args;
}

class ChildProcessDuplex extends Duplex {
  private readonly stderrTail: string[] = [];
  private isClosed = false;

  constructor(private readonly child: ChildProcessWithoutNullStreams, signal: AbortSignal) {
    super();

    const onAbort = () => {
      this.destroy(new SshError("cancelled", "连接已取消"));
    };
    signal.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      if (!this.push(chunk)) child.stdout.pause();
    });
    child.stdout.on("end", () => {
      this.push(null);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text) {
        this.stderrTail.push(text);
        if (this.stderrTail.length > 10) this.stderrTail.shift();
      }
    });
    child.on("error", (err) => {
      signal.removeEventListener("abort", onAbort);
      this.destroy(new SshError("network", `代理/跳板进程启动失败: ${err.message}`));
    });
    child.on("exit", (code) => {
      signal.removeEventListener("abort", onAbort);
      if (this.isClosed) return;
      if (code && code !== 0) {
        const detail = this.stderrTail.slice(-3).join(" | ");
        this.destroy(new SshError("network", detail ? `跳板/代理连接失败: ${detail}` : `跳板/代理进程异常退出 (code=${code})`));
      } else {
        this.push(null);
      }
    });
  }

  override _read(): void {
    this.child.stdout.resume();
  }

  override _write(chunk: Buffer, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (this.isClosed || this.child.stdin.destroyed) {
      callback(new SshError("network", "代理通道已关闭"));
      return;
    }
    this.child.stdin.write(chunk, encoding, callback);
  }

  override _final(callback: (error?: Error | null) => void): void {
    try {
      this.child.stdin.end();
    } catch {
      // ignore
    }
    callback();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.isClosed = true;
    try {
      this.child.stdin.destroy();
      this.child.stdout.destroy();
      this.child.stderr.destroy();
      if (this.child.exitCode === null && !this.child.killed) {
        this.child.kill();
      }
    } catch {
      // ignore
    }
    callback(error);
  }
}

export function createSshProxyStream(host: RemoteHost, signal: AbortSignal): Duplex {
  if (signal.aborted) throw new SshError("cancelled", "连接已取消");
  let child: ChildProcessWithoutNullStreams;

  if (host.jumpHost) {
    const sshBin = resolveSystemSshBinary();
    const args = buildJumpHostArgs(host);
    child = spawn(sshBin, args, {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } else if (host.proxyCommand) {
    const cmd = expandProxyCommand(host.proxyCommand, host.host, host.port, host.username);
    if (process.platform === "win32") {
      child = spawn(process.env.COMSPEC || "cmd.exe", ["/d", "/s", "/c", cmd], {
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } else {
      child = spawn("/bin/sh", ["-c", cmd], {
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      });
    }
  } else {
    throw new SshError("config", "未配置跳板主机或 ProxyCommand");
  }

  return new ChildProcessDuplex(child, signal);
}
