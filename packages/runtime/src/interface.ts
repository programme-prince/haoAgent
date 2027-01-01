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

export const DEFAULT_RUNTIME_QUEUE_MAX_ITEMS = 4_000;
export const DEFAULT_RUNTIME_QUEUE_MAX_BYTES = 8 * 1024 * 1024;
const PERF_QUEUE_WARN_INTERVAL_MS = 10_000;

export interface AsyncEventQueueMetrics {
  depth: number;
  bytes: number;
  maxItems: number;
  maxBytes: number;
  oldestEventAgeMs: number;
  overflowCount: number;
  coalescedCount: number;
  droppedCount: number;
  peakDepth: number;
  peakBytes: number;
  closed: boolean;
}

export interface AsyncEventQueueOptions {
  maxItems?: number;
  maxBytes?: number;
  /** Optional label (e.g. adapter name) for diagnostic logs. */
  label?: string;
  /**
   * Called once when the queue overflows. Runtime adapters should use this to
   * cancel the active turn and clean up child processes so memory stops growing.
   */
  onOverflow?: (metrics: AsyncEventQueueMetrics) => void;
}

export interface RuntimeQueueAggregateMetrics {
  activeQueues: number;
  totalDepth: number;
  totalBytes: number;
  maxOldestEventAgeMs: number;
  totalOverflowCount: number;
  totalDroppedCount: number;
  totalCoalescedCount: number;
  defaultMaxItems: number;
  defaultMaxBytes: number;
}

const activeAsyncQueues = new Set<AsyncEventQueue<unknown>>();
let lifetimeQueueOverflows = 0;
let lifetimeQueueDropped = 0;
let lifetimeQueueCoalesced = 0;

function readQueueIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = typeof process !== "undefined" ? process.env?.[name] : undefined;
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function getRuntimeQueueAggregateMetrics(): RuntimeQueueAggregateMetrics {
  let totalDepth = 0;
  let totalBytes = 0;
  let maxOldestEventAgeMs = 0;
  for (const queue of activeAsyncQueues) {
    const m = queue.getMetrics();
    totalDepth += m.depth;
    totalBytes += m.bytes;
    if (m.oldestEventAgeMs > maxOldestEventAgeMs) {
      maxOldestEventAgeMs = m.oldestEventAgeMs;
    }
  }
  return {
    activeQueues: activeAsyncQueues.size,
    totalDepth,
    totalBytes,
    maxOldestEventAgeMs,
    totalOverflowCount: lifetimeQueueOverflows,
    totalDroppedCount: lifetimeQueueDropped,
    totalCoalescedCount: lifetimeQueueCoalesced,
    defaultMaxItems: readQueueIntEnv(
      "HAOAGENT_RUNTIME_QUEUE_MAX_ITEMS",
      DEFAULT_RUNTIME_QUEUE_MAX_ITEMS,
      1,
      200_000
    ),
    defaultMaxBytes: readQueueIntEnv(
      "HAOAGENT_RUNTIME_QUEUE_MAX_BYTES",
      DEFAULT_RUNTIME_QUEUE_MAX_BYTES,
      1024,
      256 * 1024 * 1024
    ),
  };
}

interface QueuedEntry<T> {
  item: T;
  bytes: number;
  enqueuedAtMs: number;
}

type ReplayableKind = "text_delta" | "thought_delta" | "tool_output";

function getReplayableKind(item: unknown): ReplayableKind | null {
  if (!item || typeof item !== "object") return null;
  const t = (item as { type?: unknown }).type;
  if (t === "text_delta" || t === "thought_delta" || t === "tool_output") return t;
  return null;
}

function isStructuralRuntimeEvent(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const t = (item as { type?: unknown }).type;
  return (
    typeof t === "string" &&
    t !== "text_delta" &&
    t !== "thought_delta" &&
    t !== "tool_output"
  );
}

function estimateQueueItemBytes(item: unknown): number {
  try {
    const serialized = JSON.stringify(item);
    if (typeof serialized === "string") return serialized.length * 2 + 64;
  } catch {
    // Circular or otherwise non-serializable values are rare runtime failures.
    // Reserve a conservative amount so they cannot bypass the byte cap.
  }
  return 1024;
}

function tryCoalesceTail(tailItem: unknown, incoming: unknown): number | null {
  const tailKind = getReplayableKind(tailItem);
  if (!tailKind || tailKind !== getReplayableKind(incoming)) return null;
  const tail = tailItem as Record<string, unknown>;
  const inc = incoming as Record<string, unknown>;
  if (tailKind === "tool_output") {
    if (tail.callId !== inc.callId) return null;
    if (typeof tail.output === "string" && typeof inc.output === "string") {
      tail.output += inc.output;
      return inc.output.length * 2;
    }
    if (typeof tail.delta === "string" && typeof inc.delta === "string") {
      tail.delta += inc.delta;
      return inc.delta.length * 2;
    }
    return null;
  }
  if (typeof tail.text === "string" && typeof inc.text === "string") {
    tail.text += inc.text;
    return inc.text.length * 2;
  }
  return null;
}

/**
 * 有界异步事件队列：用于把基于回调的子进程事件桥接为 AsyncIterable<RuntimeEvent>。
 * 支持条目数与字节数硬上限、相邻可重放 delta 合并、优先淘汰可重放事件保护结构事件、
 * overflow 回调中止回合以及实时队列指标。
 */
export class AsyncEventQueue<T> implements AsyncIterable<T> {
  private buffer: Array<QueuedEntry<T> | undefined> = [];
  private head = 0;
  private bytes = 0;
  private itemCount = 0;
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;
  private readonly maxItems: number;
  private readonly maxBytes: number;
  private readonly label?: string;
  private readonly onOverflow?: (metrics: AsyncEventQueueMetrics) => void;
  private overflowCount = 0;
  private coalescedCount = 0;
  private droppedCount = 0;
  private peakDepth = 0;
  private peakBytes = 0;
  private overflowNotified = false;
  private lastWarnAtMs = 0;
  private registered = false;

  constructor(options: AsyncEventQueueOptions = {}) {
    this.maxItems = Math.max(
      1,
      options.maxItems ??
        readQueueIntEnv(
          "HAOAGENT_RUNTIME_QUEUE_MAX_ITEMS",
          DEFAULT_RUNTIME_QUEUE_MAX_ITEMS,
          1,
          200_000
        )
    );
    this.maxBytes = Math.max(
      128,
      options.maxBytes ??
        readQueueIntEnv(
          "HAOAGENT_RUNTIME_QUEUE_MAX_BYTES",
          DEFAULT_RUNTIME_QUEUE_MAX_BYTES,
          1024,
          256 * 1024 * 1024
        )
    );
    this.label = options.label;
    this.onOverflow = options.onOverflow;
  }

  get depth(): number {
    return this.itemCount;
  }

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
      return;
    }

    if (!this.registered) {
      this.registered = true;
      activeAsyncQueues.add(this as AsyncEventQueue<unknown>);
    }

    const now = Date.now();
    const itemBytes = estimateQueueItemBytes(item);

    // Coalesce adjacent replayable deltas/outputs when within byte cap to minimize depth.
    if (this.depth > 0) {
      const tailEntry = this.buffer[this.buffer.length - 1];
      if (tailEntry) {
        const addedBytes = tryCoalesceTail(tailEntry.item, item);
        if (addedBytes !== null && this.bytes + addedBytes <= this.maxBytes) {
          tailEntry.bytes += addedBytes;
          this.bytes += addedBytes;
          this.coalescedCount += 1;
          lifetimeQueueCoalesced += 1;
          if (this.bytes > this.peakBytes) this.peakBytes = this.bytes;
          return;
        }
      }
    }

    const incomingReplayable = getReplayableKind(item) !== null;
    const incomingStructural = isStructuralRuntimeEvent(item);

    if (this.depth >= this.maxItems || this.bytes + itemBytes > this.maxBytes) {
      if (incomingStructural) {
        // Evict buffered replayable entries first so structural / final events survive.
        this.evictReplayableFor(itemBytes);
        if (this.closed) return;
        if (this.depth >= this.maxItems || this.bytes + itemBytes > this.maxBytes) {
          this.recordOverflow(true);
          return;
        }
      } else if (incomingReplayable) {
        this.recordOverflow(true);
        return;
      } else {
        // Generic untyped queue (e.g. raw items): drop oldest entries to enforce hard cap.
        while (this.depth > 0 && (this.depth >= this.maxItems || this.bytes + itemBytes > this.maxBytes)) {
          this.dropOldestEntry();
        }
        this.recordOverflow(false);
        if (this.depth >= this.maxItems || this.bytes + itemBytes > this.maxBytes) {
          this.droppedCount += 1;
          lifetimeQueueDropped += 1;
          return;
        }
      }
    }

    if (this.closed) return;

    this.buffer.push({ item, bytes: itemBytes, enqueuedAtMs: now });
    this.itemCount += 1;
    this.bytes += itemBytes;
    const depth = this.depth;
    if (depth > this.peakDepth) this.peakDepth = depth;
    if (this.bytes > this.peakBytes) this.peakBytes = this.bytes;
  }

  private evictReplayableFor(neededBytes: number): void {
    let evicted = false;
    for (let i = this.head; i < this.buffer.length; i += 1) {
      if (this.depth < this.maxItems && this.bytes + neededBytes <= this.maxBytes) break;
      const entry = this.buffer[i];
      if (!entry || getReplayableKind(entry.item) === null) continue;
      this.bytes = Math.max(0, this.bytes - entry.bytes);
      this.buffer[i] = undefined;
      this.itemCount = Math.max(0, this.itemCount - 1);
      this.droppedCount += 1;
      lifetimeQueueDropped += 1;
      evicted = true;
    }
    this.compact();
    if (evicted) {
      this.recordOverflow(false);
    }
  }

  private dropOldestEntry(): void {
    while (this.head < this.buffer.length) {
      const entry = this.buffer[this.head];
      this.buffer[this.head] = undefined;
      this.head += 1;
      if (entry) {
        this.bytes = Math.max(0, this.bytes - entry.bytes);
        this.itemCount = Math.max(0, this.itemCount - 1);
        this.droppedCount += 1;
        lifetimeQueueDropped += 1;
        break;
      }
    }
    this.compact();
  }

  private shiftEntry(): QueuedEntry<T> | undefined {
    while (this.head < this.buffer.length) {
      const entry = this.buffer[this.head];
      this.buffer[this.head] = undefined;
      this.head += 1;
      if (entry) {
        this.bytes = Math.max(0, this.bytes - entry.bytes);
        this.itemCount = Math.max(0, this.itemCount - 1);
        this.compact();
        return entry;
      }
    }
    this.compact();
    return undefined;
  }

  private compact(): void {
    if (this.head === 0) return;
    if (this.head >= this.buffer.length) {
      this.buffer = [];
      this.head = 0;
      return;
    }
    if (this.head >= 64 && this.head * 2 >= this.buffer.length) {
      this.buffer = this.buffer.slice(this.head);
      this.head = 0;
    }
  }

  private recordOverflow(incrementDropped: boolean): void {
    this.overflowCount += 1;
    lifetimeQueueOverflows += 1;
    if (incrementDropped) {
      this.droppedCount += 1;
      lifetimeQueueDropped += 1;
    }
    const now = Date.now();
    if (now - this.lastWarnAtMs >= PERF_QUEUE_WARN_INTERVAL_MS) {
      this.lastWarnAtMs = now;
      console.warn("[perf][runtime-queue] queue overflow", {
        label: this.label ?? "runtime",
        ...this.getMetrics(),
      });
    }
    if (!this.overflowNotified) {
      this.overflowNotified = true;
      this.onOverflow?.(this.getMetrics());
    }
  }

  getMetrics(): AsyncEventQueueMetrics {
    let oldestEventAgeMs = 0;
    const now = Date.now();
    for (let i = this.head; i < this.buffer.length; i += 1) {
      const entry = this.buffer[i];
      if (entry) {
        oldestEventAgeMs = Math.max(0, now - entry.enqueuedAtMs);
        break;
      }
    }
    return {
      depth: this.computeLiveDepth(),
      bytes: this.bytes,
      maxItems: this.maxItems,
      maxBytes: this.maxBytes,
      oldestEventAgeMs,
      overflowCount: this.overflowCount,
      coalescedCount: this.coalescedCount,
      droppedCount: this.droppedCount,
      peakDepth: this.peakDepth,
      peakBytes: this.peakBytes,
      closed: this.closed,
    };
  }

  private computeLiveDepth(): number {
    return this.itemCount;
  }

  end(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.registered) {
      this.registered = false;
      activeAsyncQueues.delete(this as AsyncEventQueue<unknown>);
    }
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter({ value: undefined as unknown as T, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const entry = this.shiftEntry();
        if (entry !== undefined) {
          return Promise.resolve({ value: entry.item, done: false });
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
