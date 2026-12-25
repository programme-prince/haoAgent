import type { MessageRecord, MessageTimelineBlock, ToolCallSnapshot } from "../types/channel.js";

export interface LedgerMessageLike extends Pick<
  MessageRecord,
  "id" | "channelId" | "senderType" | "status" | "content" | "thought" | "toolCalls" | "updatedAt"
> {
  blocks?: MessageTimelineBlock[];
  groupReplyMode?: MessageRecord["groupReplyMode"];
  /** Optional client-only optimistic correlation ID so the React row key never remounts on persist. */
  optimisticId?: string;
}

export interface ReconcileSnapshotOptions<T extends LedgerMessageLike> {
  channelId: string;
  /** Monotonic epoch ms captured immediately BEFORE issuing the snapshot fetch. */
  requestedAt: number;
  ledger: ChannelStateLedger;
  existedBeforeSync: ReadonlySet<string>;
  snapshotOldestId?: string;
  shouldKeepLocalOnly: (
    message: T,
    existedBeforeSync: boolean,
    snapshotOldestId?: string
  ) => boolean;
  blocksCompleteness?: (blocks?: MessageTimelineBlock[]) => number;
}

/**
 * Returns a stable React rendering key for a message across optimistic send and server persistence.
 */
export function getMessageSendKey(
  message: Pick<LedgerMessageLike, "id" | "optimisticId">
): string {
  return message.optimisticId && message.optimisticId.trim()
    ? message.optimisticId
    : message.id;
}

function defaultBlocksCompleteness(blocks?: MessageTimelineBlock[]): number {
  if (!blocks || blocks.length === 0) return 0;
  let score = blocks.length * 10;
  for (const block of blocks) {
    if (block.type === "text" || block.type === "thought") {
      score += block.text.length;
    } else {
      score += 50;
    }
  }
  return score;
}

function toolStatusRank(status: ToolCallSnapshot["status"]): number {
  if (status === "running") return 1;
  if (status === "completed" || status === "error") return 2;
  return 0;
}

function mergeToolCalls(
  serverTools: ToolCallSnapshot[],
  localTools: ToolCallSnapshot[]
): ToolCallSnapshot[] {
  const merged = new Map<string, ToolCallSnapshot>(
    serverTools.map((tc) => [tc.callId, tc])
  );
  for (const ltc of localTools) {
    const stc = merged.get(ltc.callId);
    if (!stc) {
      merged.set(ltc.callId, ltc);
    } else {
      const localAhead = toolStatusRank(ltc.status) >= toolStatusRank(stc.status);
      const base = localAhead ? { ...stc, ...ltc } : { ...ltc, ...stc };
      merged.set(ltc.callId, {
        ...base,
        args: ltc.args && Object.keys(ltc.args).length > 0 ? ltc.args : stc.args,
        resultPreview: ltc.resultPreview ?? stc.resultPreview,
        thoughtOffset: stc.thoughtOffset ?? ltc.thoughtOffset,
      });
    }
  }
  return Array.from(merged.values());
}

/**
 * Tracks per-message live WebSocket writes and deletion tombstones so late HTTP
 * snapshots never revert streaming output, resurrect suppressed messages, or
 * drop newly arrived messages.
 */
export class ChannelStateLedger {
  private readonly liveWriteAt = new Map<string, number>();
  private readonly tombstones = new Map<string, number>();
  private readonly maxEntries: number;

  constructor(options?: { maxEntries?: number }) {
    this.maxEntries = Math.max(64, options?.maxEntries ?? 2000);
  }

  markLiveWrite(messageId: string, timestamp = Date.now()): void {
    if (!messageId) return;
    const prev = this.liveWriteAt.get(messageId) ?? 0;
    if (timestamp >= prev) {
      this.liveWriteAt.delete(messageId);
      this.liveWriteAt.set(messageId, timestamp);
    }
    this.pruneMap(this.liveWriteAt);
  }

  getLastLiveWriteAt(messageId: string): number {
    return this.liveWriteAt.get(messageId) ?? 0;
  }

  addTombstone(messageId: string, timestamp = Date.now()): void {
    if (!messageId) return;
    this.tombstones.set(messageId, timestamp);
    this.liveWriteAt.set(messageId, Math.max(this.liveWriteAt.get(messageId) ?? 0, timestamp));
    this.pruneMap(this.tombstones);
    this.pruneMap(this.liveWriteAt);
  }

  clearTombstone(messageId: string): void {
    this.tombstones.delete(messageId);
  }

  isTombstoned(messageId: string): boolean {
    return this.tombstones.has(messageId);
  }

  clear(): void {
    this.liveWriteAt.clear();
    this.tombstones.clear();
  }

  private pruneMap(map: Map<string, number>): void {
    if (map.size <= this.maxEntries) return;
    const overflow = map.size - this.maxEntries;
    let removed = 0;
    for (const key of map.keys()) {
      map.delete(key);
      removed++;
      if (removed >= overflow) break;
    }
  }
}

/**
 * Pure snapshot reconciliation helper backed by `ChannelStateLedger`.
 *
 * Guarantees:
 * 1. Tombstoned messages are never resurrected by in-flight HTTP snapshots.
 * 2. Messages with a live WS write strictly newer than `requestedAt` are never
 *    regressed to an older snapshot state (terminal status stays terminal;
 *    streaming content/thought/tools/blocks take the fuller version).
 * 3. Local-only messages that pass `shouldKeepLocalOnly` remain intact.
 */
export function reconcileChannelSnapshot<T extends LedgerMessageLike>(
  previous: T[],
  serverSnapshot: T[],
  options: ReconcileSnapshotOptions<T>
): T[] {
  const {
    channelId,
    requestedAt,
    ledger,
    existedBeforeSync,
    snapshotOldestId,
    shouldKeepLocalOnly,
    blocksCompleteness = defaultBlocksCompleteness,
  } = options;

  const snapshot = new Map<string, T>();
  for (const serverMsg of serverSnapshot) {
    if (ledger.isTombstoned(serverMsg.id)) continue;
    snapshot.set(serverMsg.id, serverMsg);
  }

  for (const localMsg of previous) {
    if (localMsg.channelId !== channelId) continue;
    if (ledger.isTombstoned(localMsg.id)) continue;

    const serverMsg = snapshot.get(localMsg.id);
    if (!serverMsg) {
      const wroteAfterRequest = ledger.getLastLiveWriteAt(localMsg.id) > requestedAt;
      if (
        wroteAfterRequest ||
        shouldKeepLocalOnly(localMsg, existedBeforeSync.has(localMsg.id), snapshotOldestId)
      ) {
        snapshot.set(localMsg.id, localMsg);
      }
      continue;
    }

    const wroteAfterRequest = ledger.getLastLiveWriteAt(localMsg.id) > requestedAt;
    const localTerminal = localMsg.status !== "queued" && localMsg.status !== "streaming";
    const serverInFlight = serverMsg.status === "queued" || serverMsg.status === "streaming";

    // Never allow a stale snapshot captured before a live terminal/streaming update to regress status.
    if (
      wroteAfterRequest &&
      ((localTerminal && serverInFlight) ||
        (localMsg.status === "streaming" && serverMsg.status === "queued"))
    ) {
      snapshot.set(localMsg.id, localMsg);
      continue;
    }

    if (
      serverMsg.groupReplyMode &&
      (localMsg.updatedAt > serverMsg.updatedAt ||
        (localMsg.updatedAt === serverMsg.updatedAt &&
          (serverMsg.status === "queued" || (serverMsg.status === "streaming" && localTerminal))))
    ) {
      snapshot.set(localMsg.id, localMsg);
      continue;
    }

    if (wroteAfterRequest && serverMsg.status === "streaming" && localMsg.status === "streaming") {
      const mergedTools = mergeToolCalls(serverMsg.toolCalls, localMsg.toolCalls);
      const mergedBlocks =
        blocksCompleteness(localMsg.blocks) > blocksCompleteness(serverMsg.blocks)
          ? localMsg.blocks
          : serverMsg.blocks ?? localMsg.blocks;
      snapshot.set(localMsg.id, {
        ...serverMsg,
        content: localMsg.content.length > serverMsg.content.length ? localMsg.content : serverMsg.content,
        thought: localMsg.thought.length > serverMsg.thought.length ? localMsg.thought : serverMsg.thought,
        toolCalls: mergedTools,
        ...(mergedBlocks && mergedBlocks.length > 0 ? { blocks: mergedBlocks } : {}),
        ...(localMsg.optimisticId && !serverMsg.optimisticId ? { optimisticId: localMsg.optimisticId } : {}),
      });
      continue;
    }

    if (localMsg.optimisticId && !serverMsg.optimisticId) {
      snapshot.set(localMsg.id, { ...serverMsg, optimisticId: localMsg.optimisticId });
    }
  }

  return [...snapshot.values()].sort((a, b) => a.id.localeCompare(b.id));
}
