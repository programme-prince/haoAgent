import crypto from "node:crypto";
import {
  RUNTIME_METADATA,
  type AttachmentRecord,
  type RuntimeEvent,
  type RuntimeHealthInfo,
  type TerminalControlOwner,
} from "@haoagent/shared";
import {
  AsyncEventQueue,
  type AgentRuntimeAdapter,
  type RuntimeSession,
  type StartSessionOptions,
} from "../interface.js";

export interface PtyTransportHandle {
  readonly pid?: number;
  write(data: string): void;
  resize?(cols: number, rows: number): void;
  kill(): void;
  onData(cb: (chunk: string) => void): () => void;
  onExit(cb: (info: { code: number; error?: string }) => void): () => void;
}

export type PtyTransportFactory = (options: StartSessionOptions) => Promise<PtyTransportHandle> | PtyTransportHandle;

export type PtyControlChangeEvent = {
  owner: TerminalControlOwner;
  reason: string;
  updatedAt: number;
};

/**
 * Interactive PTY fallback session aligned with docs/ARCHITECTURE.md (`PtyFallbackAdapter`).
 *
 * Enforces a strict single-writer guarantee:
 * - While `controlOwner === "agent"`, only agent turn writes are forwarded to the PTY;
 *   direct human `writePty()` calls are rejected until the user explicitly takes over.
 * - While `controlOwner === "human_takeover"`, all automatic agent writes are blocked;
 *   only explicit human `writePty()` calls reach the PTY.
 * - `handback()` returns control to `"agent"`.
 * - `cancelTakeover()` interrupts the foreground process (`\x03`) and hands control back.
 * - Abnormal exit automatically releases the takeover lock and surfaces a structured error event.
 */
export class PtyFallbackSession implements RuntimeSession {
  readonly id = `pty_${crypto.randomBytes(6).toString("hex")}`;
  readonly externalSessionId?: string;
  private controlOwner: TerminalControlOwner = "agent";
  private closed = false;
  private exited = false;
  private activeQueue: AsyncEventQueue<RuntimeEvent> | null = null;
  private readonly unsubData: () => void;
  private readonly unsubExit: () => void;
  private readonly controlListeners = new Set<(event: PtyControlChangeEvent) => void>();

  constructor(
    private readonly transport: PtyTransportHandle,
    private readonly options: StartSessionOptions
  ) {
    this.externalSessionId = `pty:${this.id}`;
    this.unsubData = this.transport.onData((chunk) => {
      if (this.closed) return;
      this.activeQueue?.push({ type: "pty_data", chunk });
    });
    this.unsubExit = this.transport.onExit(({ code, error }) => {
      this.exited = true;
      if (this.controlOwner === "human_takeover") {
        this.setControlOwner("user", error ? `终端异常退出，已自动释放接管锁：${error}` : `终端已退出（退出码 ${code}），接管已结束`);
      }
      if (this.activeQueue) {
        if (code !== 0 || error) {
          this.activeQueue.push({
            type: "error",
            code: "PTY_EXITED",
            message: error || `交互终端异常退出（退出码 ${code}）`,
          });
        }
        this.activeQueue.push({
          type: "turn_complete",
          stopReason: code === 0 && !error ? "end_turn" : "error",
          finalText: "",
        });
        this.activeQueue.end();
        this.activeQueue = null;
      }
    });
  }

  getControlOwner(): TerminalControlOwner {
    return this.controlOwner;
  }

  isAlive(): boolean {
    return !this.closed && !this.exited;
  }

  onControlChange(cb: (event: PtyControlChangeEvent) => void): () => void {
    this.controlListeners.add(cb);
    return () => {
      this.controlListeners.delete(cb);
    };
  }

  private setControlOwner(owner: TerminalControlOwner, reason: string): void {
    if (this.controlOwner === owner) return;
    this.controlOwner = owner;
    const evt: PtyControlChangeEvent = { owner, reason, updatedAt: Date.now() };
    for (const listener of this.controlListeners) listener(evt);
  }

  takeover(reason = "用户主动接管终端输入"): boolean {
    if (!this.isAlive()) return false;
    this.setControlOwner("human_takeover", reason);
    return true;
  }

  handback(reason = "用户归还终端控制权给智能体"): boolean {
    if (!this.isAlive()) return false;
    if (this.controlOwner !== "human_takeover") return false;
    this.setControlOwner("agent", reason);
    return true;
  }

  cancelTakeover(reason = "取消人工接管并中断当前前台任务"): boolean {
    if (!this.isAlive()) return false;
    if (this.controlOwner !== "human_takeover") return false;
    this.transport.write("\x03");
    this.setControlOwner("agent", reason);
    return true;
  }

  writeFromAgent(data: string): { ok: boolean; blockedByTakeover?: boolean; error?: string } {
    if (!this.isAlive()) {
      return { ok: false, error: "PTY 终端已关闭或退出" };
    }
    if (this.controlOwner !== "agent") {
      return {
        ok: false,
        blockedByTakeover: this.controlOwner === "human_takeover",
        error: "终端当前处于人工接管状态，已阻止智能体自动输入",
      };
    }
    this.transport.write(data);
    return { ok: true };
  }

  writePty(data: string): void {
    if (!this.isAlive()) {
      throw new Error("PTY 终端已关闭或退出，无法写入");
    }
    if (this.controlOwner !== "human_takeover" && this.controlOwner !== "user") {
      throw new Error("当前输入控制权归属智能体，请先点击「人工接管」再输入");
    }
    this.transport.write(data);
  }

  sendTurn(
    prompt: string,
    _attachments?: AttachmentRecord[]
  ): AsyncIterable<RuntimeEvent> {
    const queue = new AsyncEventQueue<RuntimeEvent>({
      label: "pty",
      onOverflow: () => {
        queue.push({
          type: "error",
          code: "RUNTIME_QUEUE_OVERFLOW",
          message: "Runtime event queue overflow; aborting turn to prevent memory exhaustion",
        });
        queue.end();
        void this.cancelTurn().catch(() => {});
      },
    });
    this.activeQueue = queue;

    queue.push({ type: "session_ready", externalSessionId: this.externalSessionId! });

    const writeRes = this.writeFromAgent(`${prompt}\r`);
    if (!writeRes.ok) {
      queue.push({
        type: "error",
        code: writeRes.blockedByTakeover ? "HUMAN_TAKEOVER_ACTIVE" : "PTY_WRITE_FAILED",
        message: writeRes.error || "无法向 PTY 写入指令",
      });
      queue.push({ type: "turn_complete", stopReason: "cancelled", finalText: "" });
      queue.end();
      this.activeQueue = null;
      return queue;
    }

    return queue;
  }

  async resolveApproval(): Promise<void> {
    // Interactive PTY approvals happen directly via human takeover in the terminal UI.
  }

  async cancelTurn(): Promise<void> {
    if (this.isAlive()) {
      this.transport.write("\x03");
    }
    if (this.activeQueue) {
      this.activeQueue.push({ type: "turn_complete", stopReason: "cancelled", finalText: "" });
      this.activeQueue.end();
      this.activeQueue = null;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubData();
    this.unsubExit();
    if (!this.exited) {
      try {
        this.transport.kill();
      } catch {
        // already closed
      }
    }
    if (this.activeQueue) {
      this.activeQueue.end();
      this.activeQueue = null;
    }
  }
}

export class PtyFallbackAdapter implements AgentRuntimeAdapter {
  readonly type = "pty" as const;
  readonly capabilities = RUNTIME_METADATA.pty.capabilities;

  constructor(private readonly transportFactory?: PtyTransportFactory) {}

  async checkHealth(): Promise<RuntimeHealthInfo> {
    return {
      type: "pty",
      displayName: "PTY 交互终端兜底",
      description: "基于桌面端独立 PTY 宿主与人工接管控制权的交互式终端兜底适配器",
      available: Boolean(this.transportFactory),
      isDebug: true,
      hint: this.transportFactory
        ? undefined
        : "PTY 兜底会话需通过桌面端交互终端桥接运行（普通无头 HTTP 模式不直接暴露本地 Shell）",
      hintCode: this.transportFactory ? undefined : "runtime.hint.ptyDesktopRequired",
      models: [],
    };
  }

  async createSession(options: StartSessionOptions): Promise<RuntimeSession> {
    if (!this.transportFactory) {
      throw new Error("当前运行环境未绑定受信任的桌面端 PTY 宿主，无法创建 PTY 兜底会话");
    }
    const transport = await this.transportFactory(options);
    return new PtyFallbackSession(transport, options);
  }
}
