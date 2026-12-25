import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import { killProcessTree, spawnCli } from "../shared/process.js";
import type { ProcessTransport, SpawnedTransportProcess } from "../transport.js";

export interface JsonRpcRequestMessage {
  jsonrpc?: "2.0";
  id: number | string;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcNotificationMessage {
  jsonrpc?: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponseMessage {
  jsonrpc?: "2.0";
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

type NotificationHandler = (method: string, params: Record<string, unknown>) => void;
type ServerRequestHandler = (
  id: number | string,
  method: string,
  params: Record<string, unknown>
) => Promise<unknown> | unknown;

/**
 * 通用双向 JSON-RPC 2.0 stdio 客户端（同时服务于 ACP 与 Codex App-Server）
 * 支持：Client->Server 请求、Server->Client 通知流、Server->Client 反向请求（如权限审批）
 */
export class StdioJsonRpcClient {
  private proc: ChildProcessWithoutNullStreams | SpawnedTransportProcess | null = null;
  private isRemoteTransport = false;
  private nextId = 1;
  private readonly pending = new Map<
    number | string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();
  private exitHandler?: (error: Error) => void;
  private readonly notificationHandlers: NotificationHandler[] = [];
  private serverRequestHandler: ServerRequestHandler | null = null;
  private readonly stderrLines: string[] = [];

  constructor(
    private readonly command: string,
    private readonly args: string[],
    private readonly options: { cwd: string; env?: Record<string, string>; transport?: ProcessTransport }
  ) {}

  start(): void {
    if (this.proc) return;
    if (this.options.transport) {
      this.isRemoteTransport = true;
      this.proc = this.options.transport.spawn({
        command: this.command,
        args: this.args,
        cwd: this.options.cwd,
        env: this.options.env,
      });
    } else {
      this.isRemoteTransport = false;
      this.proc = spawnCli(this.command, this.args, {
        cwd: this.options.cwd,
        env: { ...process.env, ...this.options.env },
        stdio: ["pipe", "pipe", "pipe"],
      }) as ChildProcessWithoutNullStreams;
    }

    const rl = readline.createInterface({ input: this.proc.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("{")) return;
      try {
        const msg = JSON.parse(trimmed) as Record<string, unknown>;
        this.handleIncoming(msg);
      } catch {
        // 忽略非 JSON 日志行
      }
    });

    const errRl = readline.createInterface({ input: this.proc.stderr });
    errRl.on("line", (line) => {
      this.stderrLines.push(line);
      if (this.stderrLines.length > 50) this.stderrLines.shift();
    });

    const proc = this.proc;
    const onFailure = (err: Error) => {
      if (this.proc !== proc) return;
      for (const request of this.pending.values()) request.reject(err);
      this.pending.clear();
      this.proc = null;
      this.exitHandler?.(err);
    };
    proc.on("error", onFailure);
    proc.on("exit", (code) => {
      const tail = this.stderrLines.slice(-5).join("\n");
      const err = new Error(`JSON-RPC process exited (code=${code ?? "null"})${tail ? `: ${tail}` : ""}`);
      onFailure(err);
    });
  }

  onExit(handler: (error: Error) => void): void {
    this.exitHandler = handler;
  }

  onNotification(handler: NotificationHandler): void {
    this.notificationHandlers.push(handler);
  }

  onServerRequest(handler: ServerRequestHandler): void {
    this.serverRequestHandler = handler;
  }

  request<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<T> {
    if (!this.proc) this.start();
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? {} });

    let timer: ReturnType<typeof setTimeout> | undefined;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (v) => resolve(v as T), reject });
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`JSON-RPC ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      this.proc!.stdin.write(`${payload}\n`, (err) => {
        if (err) reject(err);
      });
    }).finally(() => {
      clearTimeout(timer);
      this.pending.delete(id);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (!this.proc) return;
    const payload = JSON.stringify({ jsonrpc: "2.0", method, params: params ?? {} });
    this.proc.stdin.write(`${payload}\n`);
  }

  respond(id: number | string, result: unknown): void {
    if (!this.proc) return;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, result });
    this.proc.stdin.write(`${payload}\n`);
  }

  respondError(id: number | string, code: number, message: string): void {
    if (!this.proc) return;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
    this.proc.stdin.write(`${payload}\n`);
  }

  async close(): Promise<void> {
    if (!this.proc) return;
    const proc = this.proc;
    this.proc = null;
    for (const request of this.pending.values()) request.reject(new Error("JSON-RPC client closed"));
    this.pending.clear();
    proc.stdin.end();
    if (this.isRemoteTransport) {
      proc.kill("SIGTERM");
    } else {
      killProcessTree(proc as ChildProcessWithoutNullStreams);
    }
  }

  private handleIncoming(msg: Record<string, unknown>): void {
    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string";

    // 1. Server -> Client 反向请求（例如审批）
    if (hasId && hasMethod) {
      const reqId = msg.id as number | string;
      const method = msg.method as string;
      const params = (msg.params as Record<string, unknown>) ?? {};
      if (!this.serverRequestHandler) {
        this.respondError(reqId, -32601, `Unhandled server request: ${method}`);
        return;
      }
      Promise.resolve(this.serverRequestHandler(reqId, method, params))
        .then((res) => this.respond(reqId, res))
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          this.respondError(reqId, -32000, message);
        });
      return;
    }

    // 2. Client -> Server 请求的响应
    if (hasId && !hasMethod) {
      const reqId = msg.id as number | string;
      const waiter = this.pending.get(reqId);
      if (!waiter) return;
      this.pending.delete(reqId);
      if (msg.error) {
        const errObj = msg.error as { message?: string; code?: number };
        const error = new Error(errObj.message || `JSON-RPC error ${errObj.code ?? ""}`);
        waiter.reject(Object.assign(error, { code: errObj.code }));
      } else {
        waiter.resolve(msg.result);
      }
      return;
    }

    // 3. Server -> Client 通知
    if (hasMethod) {
      const method = msg.method as string;
      const params = (msg.params as Record<string, unknown>) ?? {};
      for (const h of this.notificationHandlers) {
        h(method, params);
      }
    }
  }
}
