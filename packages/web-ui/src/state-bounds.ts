import type { BotDispatchStatus } from "@haoagent/shared";

export interface DispatchProgressEntry {
  status: BotDispatchStatus;
  activity?: string;
  pendingApprovals?: number;
  needsHumanInput?: boolean;
}

export interface TrackedDispatchProgressEntry {
  entry: DispatchProgressEntry;
  updatedAt: number;
  lastAccessedAt: number;
}

export const DEFAULT_MAX_DISPATCH_PROGRESS_ENTRIES = 200;
export const DEFAULT_DISPATCH_PROGRESS_TTL_MS = 30 * 60_000;
export const DEFAULT_MAX_FINISHED_CHANNELS = 200;
export const DEFAULT_FINISHED_CHANNEL_TTL_MS = 24 * 60 * 60_000;

const TERMINAL_DISPATCH_STATUSES: ReadonlySet<BotDispatchStatus> = new Set([
  "completed",
  "error",
  "timeout",
  "cancelled",
]);

export function isTerminalDispatchStatus(status: BotDispatchStatus): boolean {
  return TERMINAL_DISPATCH_STATUSES.has(status);
}

export function isSameDispatchProgress(
  a: DispatchProgressEntry | undefined,
  b: DispatchProgressEntry
): boolean {
  if (!a) return false;
  return (
    a.status === b.status &&
    a.activity === b.activity &&
    a.pendingApprovals === b.pendingApprovals &&
    a.needsHumanInput === b.needsHumanInput
  );
}

/**
 * Prunes the mutable dispatch progress ref map by TTL (for terminal statuses)
 * and LRU capacity cap while preserving currently visible/active dispatch IDs.
 */
export function pruneDispatchProgressMap(
  map: Map<string, TrackedDispatchProgressEntry>,
  activeIds: ReadonlySet<string>,
  options: {
    now?: number;
    maxEntries?: number;
    ttlMs?: number;
  } = {}
): number {
  const now = options.now ?? Date.now();
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_DISPATCH_PROGRESS_ENTRIES);
  const ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_DISPATCH_PROGRESS_TTL_MS);
  let removed = 0;

  for (const [id, record] of map) {
    if (activeIds.has(id)) continue;
    if (isTerminalDispatchStatus(record.entry.status) && now - record.updatedAt >= ttlMs) {
      map.delete(id);
      removed += 1;
    }
  }

  if (map.size <= maxEntries) return removed;

  const candidates = Array.from(map.entries())
    .sort((a, b) => {
      const aActive = activeIds.has(a[0]) ? 1 : 0;
      const bActive = activeIds.has(b[0]) ? 1 : 0;
      if (aActive !== bActive) return aActive - bActive;
      const aTerm = isTerminalDispatchStatus(a[1].entry.status) ? 0 : 1;
      const bTerm = isTerminalDispatchStatus(b[1].entry.status) ? 0 : 1;
      if (aTerm !== bTerm) return aTerm - bTerm;
      return a[1].lastAccessedAt - b[1].lastAccessedAt;
    });

  for (const [id] of candidates) {
    if (map.size <= maxEntries) break;
    if (activeIds.has(id)) continue;
    map.delete(id);
    removed += 1;
  }

  return removed;
}

/**
 * Projects only the active dispatch IDs into React state so inactive historical
 * dispatches do not accumulate indefinitely in component state.
 */
export function syncActiveDispatchProgressState(
  prev: Map<string, DispatchProgressEntry>,
  refMap: Map<string, TrackedDispatchProgressEntry>,
  activeIds: ReadonlySet<string>,
  now = Date.now()
): Map<string, DispatchProgressEntry> {
  if (activeIds.size === 0) {
    return prev.size === 0 ? prev : new Map();
  }
  let next: Map<string, DispatchProgressEntry> | null = null;
  for (const id of prev.keys()) {
    if (!activeIds.has(id)) {
      if (!next) next = new Map(prev);
      next.delete(id);
    }
  }
  for (const id of activeIds) {
    const tracked = refMap.get(id);
    if (!tracked) continue;
    tracked.lastAccessedAt = now;
    if (isSameDispatchProgress(prev.get(id), tracked.entry)) continue;
    if (!next) next = new Map(prev);
    next.set(id, tracked.entry);
  }
  return next ?? prev;
}

/**
 * Filters and bounds `finishedChannels` by valid channel IDs, TTL, and capacity.
 * Returns the original Set reference when nothing changed to avoid redundant renders.
 */
export function pruneFinishedChannels(
  current: ReadonlySet<string>,
  timestamps: Map<string, number>,
  options: {
    validChannelIds?: ReadonlySet<string>;
    now?: number;
    maxEntries?: number;
    ttlMs?: number;
  } = {}
): Set<string> | ReadonlySet<string> {
  const now = options.now ?? Date.now();
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_FINISHED_CHANNELS);
  const ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_FINISHED_CHANNEL_TTL_MS);
  const valid = options.validChannelIds;

  // Drop orphan timestamps that are no longer in the set.
  for (const id of timestamps.keys()) {
    if (!current.has(id)) {
      timestamps.delete(id);
    }
  }

  let changed = false;
  const kept: Array<{ id: string; ts: number }> = [];
  for (const id of current) {
    if (valid && !valid.has(id)) {
      timestamps.delete(id);
      changed = true;
      continue;
    }
    const ts = timestamps.get(id) ?? now;
    if (!timestamps.has(id)) timestamps.set(id, ts);
    if (now - ts >= ttlMs) {
      timestamps.delete(id);
      changed = true;
      continue;
    }
    kept.push({ id, ts });
  }

  if (kept.length > maxEntries) {
    kept.sort((a, b) => a.ts - b.ts);
    const dropCount = kept.length - maxEntries;
    for (let i = 0; i < dropCount; i += 1) {
      timestamps.delete(kept[i].id);
    }
    kept.splice(0, dropCount);
    changed = true;
  }

  if (!changed) return current;
  return new Set(kept.map((item) => item.id));
}

export function addFinishedChannel(
  current: ReadonlySet<string>,
  timestamps: Map<string, number>,
  channelId: string,
  options: {
    now?: number;
    maxEntries?: number;
    ttlMs?: number;
  } = {}
): Set<string> | ReadonlySet<string> {
  const now = options.now ?? Date.now();
  timestamps.set(channelId, now);
  if (current.has(channelId) && current.size <= (options.maxEntries ?? DEFAULT_MAX_FINISHED_CHANNELS)) {
    return current;
  }
  const next = new Set(current);
  next.add(channelId);
  return pruneFinishedChannels(next, timestamps, {
    now,
    maxEntries: options.maxEntries,
    ttlMs: options.ttlMs,
  });
}
