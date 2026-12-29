import type {
  ApprovalPolicy,
  AntigravityOrchestrator,
  AttachmentRecord,
  McpServerConfig,
  RuntimeCapabilities,
  RuntimeConfig,
  RuntimeContextUsage,
  RuntimeEvent,
  RuntimeHealthInfo,
  RuntimeType,
} from "@haoagent/shared";

import type { ProcessTransport } from "./transport.js";

export interface ReadContextUsageOptions {
  externalSessionId: string;
  cwd: string;
  createdAt?: string;
  lastActiveAt?: string;
  env?: Record<string, string>;
}

export interface StartSessionOptions {
  /** One-shot, isolated, tool-free question. Never resume a normal chat. */
  reviewOnly?: true;
  botId: string;
  botName: string;
  channelId: string;
  cwd: string;
  hostId?: string;
  transport?: ProcessTransport;
  /** Read the remote cost-state before a resumed Claude query can append to it. */
  readClaudeCostState?: (sessionId: string) => Promise<string | undefined>;
  disallowedTools?: string[];
  systemPrompt: string;
  /**
   * Optional split of `systemPrompt` into stable session-level instructions vs.
   * turn-specific dynamic context (memory recall, work items, hot-reload notices).
   * Adapters with native instruction channels or session resume use this split to
   * avoid re-prepending static instructions into user messages on every turn.
   */
  staticSystemPrompt?: string;
  dynamicSystemPrompt?: string;
  /**
   * Forces prompt-prefix adapters (ACP / Antigravity / legacy Codex fallback) to include
   * `staticSystemPrompt` on the first turn even when resuming an externally created session.
   */
  forceInitialStaticPrompt?: boolean;
  mcpServers: McpServerConfig[];
  resumeExternalSessionId?: string;
  requireNativeResume?: true;
  /** Validate the storage namespace selected by the effective runtime environment. */
  validateResumeEnvironment?: (env?: Record<string, string>) => Promise<void>;
  runtimeConfig: RuntimeConfig & { orchestrator?: AntigravityOrchestrator };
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
  /**
   * Injects a user steering prompt into an actively running turn without
   * cancelling the turn. Rejects if the turn is not steerable so the host
   * can fall back cleanly.
   */
  steerTurn?(prompt: string, attachments?: AttachmentRecord[]): Promise<void>;
  cancelTurn(): Promise<void>;
  writePty?(data: string): void;
  close(): Promise<void>;
}

export interface AgentRuntimeAdapter {
  readonly type: RuntimeType;
  readonly capabilities: RuntimeCapabilities;
  checkHealth(binaryOverride?: string, env?: Record<string, string>): Promise<RuntimeHealthInfo>;
  createSession(options: StartSessionOptions): Promise<RuntimeSession>;
  readContextUsage?(options: ReadContextUsageOptions): Promise<RuntimeContextUsage | null>;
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
