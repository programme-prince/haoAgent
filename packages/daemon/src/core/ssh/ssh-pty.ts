import type { Client, ClientChannel } from "ssh2";
import type { PtyTransportHandle } from "@haoagent/runtime";
import { cancelled, SshError } from "./ssh-errors.js";

type Exit = { code: number; error?: string };
export const MAX_TERMINAL_BYTES = 128 * 1024;

/** Only a desktop-owned socket can acquire this interactive transport. There is no exec operation. */
export class SshPty implements PtyTransportHandle {
  private readonly data = new Set<(chunk: string) => void>();
  private readonly exits = new Set<(info: Exit) => void>();
  private result?: Exit;
  private exitCode = 0;
  private readonly outstanding: number[] = [];
  private bytes = 0;
  private readonly abort = () => this.finish({ code: -1, error: "远程连接已断开，请重新打开终端" });

  constructor(private readonly stream: ClientChannel, private readonly signal: AbortSignal) {
    signal.addEventListener("abort", this.abort, { once: true });
    stream.once("exit", (code: number | null) => { this.exitCode = code ?? -1; });
    stream.once("close", () => this.finish({ code: this.exitCode }));
    stream.on("error", () => this.finish({ code: -1, error: "远程终端通道异常" }));
    stream.stderr.on("error", () => this.finish({ code: -1, error: "远程终端通道异常" }));
    // Do not let a fast shell's first prompt race the desktop's data subscription.
    for (const output of [stream, stream.stderr]) {
      output.pause();
      output.setEncoding("utf8");
      output.on("data", (chunk: string) => {
        if (this.result || !chunk) return;
        const length = Buffer.byteLength(chunk);
        this.bytes += length;
        this.outstanding.push(length);
        if (this.bytes >= MAX_TERMINAL_BYTES || this.outstanding.length >= 16) {
          stream.pause();
          stream.stderr.pause();
        }
        for (const cb of this.data) cb(chunk);
      });
    }
  }

  private finish(info: Exit) {
    if (this.result) return;
    this.result = info;
    this.signal.removeEventListener("abort", this.abort);
    try { this.stream.close(); } catch { /* transport already closed */ }
    for (const cb of this.exits) cb(info);
    this.exits.clear();
    this.data.clear();
    this.outstanding.length = 0;
  }

  private resume() {
    if (!this.result && this.data.size && this.outstanding.length < 16 && this.bytes < MAX_TERMINAL_BYTES) {
      this.stream.resume();
      this.stream.stderr.resume();
    }
  }

  ack() {
    this.bytes -= this.outstanding.shift() ?? 0;
    this.resume();
  }

  write(data: string) {
    if (this.result) return;
    if (this.stream.writableLength + Buffer.byteLength(data) > MAX_TERMINAL_BYTES) {
      this.finish({ code: -1, error: "远程终端输入缓冲区已满" });
      return;
    }
    this.stream.write(data);
  }

  resize(cols: number, rows: number) {
    if (!this.result) this.stream.setWindow(rows, cols, 0, 0);
  }

  kill() { this.finish({ code: -1 }); }
  onData(cb: (chunk: string) => void) {
    this.data.add(cb);
    this.resume();
    return () => { this.data.delete(cb); };
  }
  onExit(cb: (info: Exit) => void) {
    if (this.result) cb(this.result);
    else this.exits.add(cb);
    return () => { this.exits.delete(cb); };
  }
}

export function openSshPty(
  client: Client,
  cols: number,
  rows: number,
  signal: AbortSignal,
  options?: { execCommand?: string }
): Promise<SshPty> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(cancelled());
    let done = false;
    const timer = setTimeout(() => finish(new SshError("channel", "远程终端通道超时")), 15_000);
    const abort = () => finish(cancelled());
    function finish(error?: SshError, channel?: ClientChannel) {
      if (done) { channel?.close(); return; }
      done = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (error || !channel) reject(error ?? new SshError("channel", "无法打开远程交互式终端"));
      else resolve(new SshPty(channel, signal));
    }
    signal.addEventListener("abort", abort, { once: true });
    const ptySpec = { term: "xterm-256color", cols, rows, width: 0, height: 0 };
    try {
      if (options?.execCommand) {
        client.exec(options.execCommand, { pty: ptySpec },
          (err, channel) => err ? finish() : finish(undefined, channel));
      } else {
        client.shell(ptySpec,
          (err, channel) => err ? finish() : finish(undefined, channel));
      }
    } catch {
      finish();
    }
  });
}
