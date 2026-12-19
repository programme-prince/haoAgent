import type {
  ApprovalPolicy,
  AttachmentRecord,
  McpServerConfig,
  RuntimeConfig,
  RuntimeEvent,
  RuntimeHealthInfo,
  RuntimeType,
} from "@haoagent/shared";

export interface StartSessionOptions {
  /** One-shot, isolated, tool-free question. Never resume a normal chat. */
  reviewOnly?: true;
  botId: string;
  botName: string;
  channelId: string;
  cwd: string;
  systemPrompt: string;
  mcpServers: McpServerConfig[];
  resumeExternalSessionId?: string;
  runtimeConfig: RuntimeConfig;
  approvalPolicy: ApprovalPolicy;
}

export interface RuntimeSession {
  readonly id: string;
  readonly externalSessionId?: string;
  sendTurn(
    prompt: string,
    attachments?: AttachmentRecord[]
  ): AsyncIterable<RuntimeEvent>;
  resolveApproval(
    approvalId: string,
    decision: "allow" | "deny",
    reason?: string,
    answers?: Record<string, string>
  ): Promise<void>;
  cancelTurn(): Promise<void>;
  writePty?(data: string): void;
  close(): Promise<void>;
}

export interface AgentRuntimeAdapter {
  readonly type: RuntimeType;
  checkHealth(binaryOverride?: string): Promise<RuntimeHealthInfo>;
  createSession(options: StartSessionOptions): Promise<RuntimeSession>;
}

/**
 * 简单异步事件队列：用于把基于回调的子进程事件桥接为 AsyncIterable<RuntimeEvent>
 */
export class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly buffer: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
    } else {
      this.buffer.push(item);
    }
  }

  end(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter({ value: undefined as unknown as T, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.buffer.length > 0) {
          return Promise.resolve({ value: this.buffer.shift()!, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.waiters.push(resolve);
        });
      },
    };
  }
}
