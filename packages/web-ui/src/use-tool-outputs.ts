import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { ToolCallSnapshot, ToolOutputSnapshot, WsServerEnvelope } from "@haoagent/shared";
import { api, type WsConnectionPhase } from "./api.js";
import {
  CLIENT_OPEN_OUTPUT_MAX_CHARS,
  CLIENT_OUTPUT_MAX_CHARS,
  CLIENT_TOOL_OUTPUT_LRU_LIMIT,
  clearInlineOutputPreviewCache,
  createEntryFromToolCall,
  makeToolOutputKey,
  mergeToolOutputSnapshots,
  reduceToolOutputEnvelope,
  type ToolOutputEntry,
} from "./tool-outputs.js";

export const TOOL_OUTPUT_BATCH_MS = 50;

export interface ToolOutputMetaSnapshot {
  openKeys: string[];
  openEntries: ToolOutputEntry[];
  unreadKeys: Record<string, boolean>;
  selectedByChannel: Record<string, string>;
  expanded: string;
}

export interface ToolOutputExternalStoreOptions {
  maxEntries?: number;
  batchIntervalMs?: number;
}

/**
 * External subscription store for live command outputs.
 *
 * Isolates high-frequency `message.tool_output` chunks from the root `App` render tree:
 * - Only accepts events for the active channel or explicitly opened tabs (`openKeys`).
 * - Enforces a strict LRU cap (default 32) on cached entries, never evicting open tabs.
 * - Drops non-open entries from previous channels on channel switch.
 * - Batches `message.tool_output` deltas (~50ms) and flushes before structural events.
 * - Exposes a permanently stable `getEntry` reference and per-key `subscribeEntry`
 *   so `ChatMessageRow` `React.memo` is never invalidated by streaming tool output.
 */
export class ToolOutputExternalStore {
  private entries: Record<string, ToolOutputEntry> = {};
  private lruKeys: string[] = [];
  private openKeys: string[] = [];
  private openKeySet = new Set<string>();
  private unreadKeys: Record<string, boolean> = {};
  private selectedByChannel: Record<string, string> = {};
  private expanded = "";
  private activeChannelId = "";
  private activeKey = "";

  private readonly maxEntries: number;
  private readonly batchIntervalMs: number;
  private pendingOutputEnvelopes: WsServerEnvelope[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly metaListeners = new Set<() => void>();
  private readonly entryListeners = new Map<string, Set<() => void>>();
  private metaSnapshot: ToolOutputMetaSnapshot;

  constructor(options: ToolOutputExternalStoreOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? CLIENT_TOOL_OUTPUT_LRU_LIMIT);
    this.batchIntervalMs = Math.max(0, options.batchIntervalMs ?? TOOL_OUTPUT_BATCH_MS);
    this.metaSnapshot = this.buildMetaSnapshot();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.metaListeners.add(listener);
    return () => {
      this.metaListeners.delete(listener);
    };
  };

  readonly subscribeEntry = (messageId: string, callId: string, listener: () => void): (() => void) => {
    const key = makeToolOutputKey(messageId, callId);
    let set = this.entryListeners.get(key);
    if (!set) {
      set = new Set();
      this.entryListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = this.entryListeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.entryListeners.delete(key);
      }
    };
  };

  readonly getSnapshot = (): ToolOutputMetaSnapshot => this.metaSnapshot;

  readonly getEntry = (messageId: string, callId: string): ToolOutputEntry | undefined =>
    this.entries[makeToolOutputKey(messageId, callId)];

  get entryCount(): number {
    return this.lruKeys.length;
  }

  get allEntries(): Readonly<Record<string, ToolOutputEntry>> {
    return this.entries;
  }

  setActiveKey(key: string): void {
    this.activeKey = key;
  }

  setActiveChannel(channelId: string): void {
    if (this.activeChannelId === channelId) return;
    this.flushPendingOutputs();
    this.activeChannelId = channelId;
    const evicted = this.pruneEntries({ dropInactiveChannel: true });
    if (evicted.length > 0) {
      this.notifyEntries(evicted);
      // Only notify meta listeners if any open entry could be affected (eviction skips openKeys).
    }
  }

  onEnvelope(env: WsServerEnvelope): void {
    const t = env.event.type;
    if (t !== "message.tool_output" && t !== "message.tool" && t !== "message.done") return;

    if (!this.shouldAcceptEnvelope(env)) return;

    if (t === "message.tool_output") {
      if (this.batchIntervalMs === 0) {
        this.applyEnvelopes([env]);
        return;
      }
      this.pendingOutputEnvelopes.push(env);
      if (this.flushTimer === null) {
        this.flushTimer = setTimeout(() => {
          this.flushTimer = null;
          this.flushPendingOutputs();
        }, this.batchIntervalMs);
      }
      return;
    }

    // Preserve ordering between queued output deltas and structural message.tool / message.done.
    this.flushPendingOutputs();
    this.applyEnvelopes([env]);
  }

  flushPendingOutputs(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pendingOutputEnvelopes.length === 0) return;
    const batch = this.pendingOutputEnvelopes;
    this.pendingOutputEnvelopes = [];
    this.applyEnvelopes(batch);
  }

  mergeSnapshots(snapshots: ToolOutputSnapshot[], options?: { maxChars?: number }): void {
    if (snapshots.length === 0) return;
    const filtered = snapshots.filter((snap) => {
      const key = makeToolOutputKey(snap.messageId, snap.callId);
      return snap.channelId === this.activeChannelId || this.openKeySet.has(key);
    });
    if (filtered.length === 0) return;

    const prev = this.entries;
    let next = prev;
    const openSnaps: ToolOutputSnapshot[] = [];
    const regularSnaps: ToolOutputSnapshot[] = [];
    for (const snap of filtered) {
      const key = makeToolOutputKey(snap.messageId, snap.callId);
      if (this.openKeySet.has(key)) openSnaps.push(snap);
      else regularSnaps.push(snap);
    }
    if (regularSnaps.length > 0) {
      next = mergeToolOutputSnapshots(next, regularSnaps, options);
    }
    if (openSnaps.length > 0) {
      // Preserve full daemon output (up to 256KB) for tabs the user explicitly opened.
      next = mergeToolOutputSnapshots(next, openSnaps, { maxChars: CLIENT_OPEN_OUTPUT_MAX_CHARS });
    }
    if (next === prev) return;

    const changedKeys: string[] = [];
    for (const snap of filtered) {
      const key = makeToolOutputKey(snap.messageId, snap.callId);
      if (next[key] !== prev[key]) {
        changedKeys.push(key);
        this.touchKey(key);
      }
    }
    this.entries = next;
    const evicted = this.pruneEntries({ dropInactiveChannel: false });
    const openTouched = changedKeys.some((k) => this.openKeySet.has(k));
    this.notifyEntries(changedKeys.concat(evicted));
    if (openTouched) {
      this.emitMeta();
    }
  }

  openEntry(params: {
    channelId: string;
    messageId: string;
    traceId: string;
    botId: string;
    toolCall: ToolCallSnapshot;
  }): string {
    const key = makeToolOutputKey(params.messageId, params.toolCall.callId);
    const existing = this.entries[key];
    let entryChanged = false;
    if (existing) {
      if (!existing.fallbackPreview && params.toolCall.resultPreview) {
        this.entries = {
          ...this.entries,
          [key]: { ...existing, fallbackPreview: params.toolCall.resultPreview },
        };
        entryChanged = true;
      }
    } else {
      this.entries = {
        ...this.entries,
        [key]: createEntryFromToolCall(params),
      };
      entryChanged = true;
    }
    this.touchKey(key);
    const addedOpen = !this.openKeySet.has(key);
    if (addedOpen) {
      this.openKeys = [...this.openKeys, key];
      this.openKeySet.add(key);
    }
    const evicted = this.pruneEntries({ dropInactiveChannel: false });
    this.select(key, Boolean(this.expanded), params.channelId, true);
    if (entryChanged || evicted.length > 0) {
      this.notifyEntries(entryChanged ? [key, ...evicted] : evicted);
    }
    this.emitMeta();
    return key;
  }

  select(key: string, full = false, targetChannelId = this.activeChannelId, silent = false): void {
    let metaChanged = false;
    if (key && targetChannelId && this.unreadKeys[key]) {
      const copy = { ...this.unreadKeys };
      delete copy[key];
      this.unreadKeys = copy;
      metaChanged = true;
    }
    if (targetChannelId && this.selectedByChannel[targetChannelId] !== key) {
      this.selectedByChannel = { ...this.selectedByChannel, [targetChannelId]: key };
      metaChanged = true;
    }
    const nextExpanded = full && key ? key : "";
    if (this.expanded !== nextExpanded) {
      this.expanded = nextExpanded;
      metaChanged = true;
    }
    if (key) this.touchKey(key);
    if (!silent && metaChanged) {
      this.emitMeta();
    }
  }

  setExpanded(value: string): void {
    if (this.expanded === value) return;
    this.expanded = value;
    this.emitMeta();
  }

  closeOutput(key: string): void {
    const wasOpen = this.openKeySet.has(key);
    if (wasOpen) {
      this.openKeys = this.openKeys.filter((k) => k !== key);
      this.openKeySet.delete(key);
    }
    let unreadChanged = false;
    if (this.unreadKeys[key]) {
      const next = { ...this.unreadKeys };
      delete next[key];
      this.unreadKeys = next;
      unreadChanged = true;
    }
    let selectedChanged = false;
    const nextSelected = { ...this.selectedByChannel };
    for (const [chId, selectedKey] of Object.entries(this.selectedByChannel)) {
      if (selectedKey !== key) continue;
      selectedChanged = true;
      const remaining = this.openKeys.filter((k) => this.entries[k]?.channelId === chId);
      nextSelected[chId] = remaining.at(-1) ?? "";
    }
    if (selectedChanged) {
      this.selectedByChannel = nextSelected;
    }
    const expandedChanged = this.expanded === key;
    if (expandedChanged) {
      this.expanded = "";
    }
    let trimmedClosed = false;
    const closedEntry = this.entries[key];
    if (closedEntry && closedEntry.output.length > CLIENT_OUTPUT_MAX_CHARS) {
      const overflow = closedEntry.output.length - CLIENT_OUTPUT_MAX_CHARS;
      this.entries = {
        ...this.entries,
        [key]: {
          ...closedEntry,
          output: closedEntry.output.slice(overflow),
          droppedChars: closedEntry.droppedChars + overflow,
        },
      };
      clearInlineOutputPreviewCache(key);
      trimmedClosed = true;
    }
    const evicted = this.pruneEntries({
      dropInactiveChannel: Boolean(this.activeChannelId),
    });
    if (trimmedClosed || evicted.length > 0) {
      this.notifyEntries(trimmedClosed ? [key, ...evicted] : evicted);
    }
    if (wasOpen || unreadChanged || selectedChanged || expandedChanged) {
      this.emitMeta();
    }
  }

  dispose(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pendingOutputEnvelopes = [];
    this.metaListeners.clear();
    this.entryListeners.clear();
  }

  private shouldAcceptEnvelope(env: WsServerEnvelope): boolean {
    if (this.activeChannelId && env.channelId === this.activeChannelId) return true;
    const ev = env.event;
    if (ev.type === "message.tool_output") {
      return this.openKeySet.has(makeToolOutputKey(ev.messageId, ev.callId));
    }
    if (ev.type === "message.tool") {
      return this.openKeySet.has(makeToolOutputKey(ev.messageId, ev.toolCall.callId));
    }
    if (ev.type === "message.done") {
      const prefix = `${ev.messageId}:`;
      for (const openKey of this.openKeys) {
        if (openKey.startsWith(prefix)) return true;
      }
      return false;
    }
    return false;
  }

  private applyEnvelopes(envelopes: WsServerEnvelope[]): void {
    const prev = this.entries;
    let next = prev;
    for (const env of envelopes) {
      next = reduceToolOutputEnvelope(next, env, { openKeys: this.openKeySet });
    }
    if (next === prev) return;

    const changedKeys: string[] = [];
    const newlyUnread: string[] = [];
    for (const [k, item] of Object.entries(next)) {
      const old = prev[k];
      if (item === old) continue;
      changedKeys.push(k);
      this.touchKey(k);
      if (
        old &&
        old.status !== item.status &&
        (item.status === "completed" || item.status === "error" || item.status === "cancelled") &&
        this.activeKey !== k &&
        this.openKeySet.has(k)
      ) {
        newlyUnread.push(k);
      }
    }

    this.entries = next;
    const evicted = this.pruneEntries({ dropInactiveChannel: false });

    let unreadChanged = false;
    if (newlyUnread.length > 0) {
      const copy = { ...this.unreadKeys };
      for (const k of newlyUnread) {
        if (!copy[k]) {
          copy[k] = true;
          unreadChanged = true;
        }
      }
      if (unreadChanged) {
        this.unreadKeys = copy;
      }
    }

    const openTouched = changedKeys.some((k) => this.openKeySet.has(k));
    this.notifyEntries(changedKeys.concat(evicted));
    if (openTouched || unreadChanged) {
      this.emitMeta();
    }
  }

  private touchKey(key: string): void {
    const idx = this.lruKeys.indexOf(key);
    if (idx === this.lruKeys.length - 1 && idx !== -1) return;
    if (idx !== -1) {
      this.lruKeys.splice(idx, 1);
    }
    this.lruKeys.push(key);
  }

  private pruneEntries(options: { dropInactiveChannel: boolean }): string[] {
    const evicted: string[] = [];
    let next: Record<string, ToolOutputEntry> | null = null;

    const removeKey = (key: string) => {
      if (!next) next = { ...this.entries };
      delete next[key];
      const idx = this.lruKeys.indexOf(key);
      if (idx !== -1) this.lruKeys.splice(idx, 1);
      clearInlineOutputPreviewCache(key);
      evicted.push(key);
    };

    if (options.dropInactiveChannel && this.activeChannelId) {
      for (const key of [...this.lruKeys]) {
        if (this.openKeySet.has(key)) continue;
        const entry = this.entries[key];
        if (!entry || entry.channelId !== this.activeChannelId) {
          removeKey(key);
        }
      }
    }

    if (this.lruKeys.length > this.maxEntries) {
      const candidates = this.lruKeys.filter((k) => !this.openKeySet.has(k));
      const excess = this.lruKeys.length - this.maxEntries;
      for (let i = 0; i < excess && i < candidates.length; i++) {
        removeKey(candidates[i]);
      }
    }

    if (next) {
      this.entries = next;
    }
    return evicted;
  }

  private buildMetaSnapshot(): ToolOutputMetaSnapshot {
    const openEntries = this.openKeys
      .map((k) => this.entries[k])
      .filter((e): e is ToolOutputEntry => Boolean(e));
    return {
      openKeys: this.openKeys,
      openEntries,
      unreadKeys: this.unreadKeys,
      selectedByChannel: this.selectedByChannel,
      expanded: this.expanded,
    };
  }

  private emitMeta(): void {
    this.metaSnapshot = this.buildMetaSnapshot();
    for (const listener of this.metaListeners) {
      listener();
    }
  }

  private notifyEntries(keys: string[]): void {
    if (keys.length === 0 || this.entryListeners.size === 0) return;
    const seen = new Set<string>();
    for (const key of keys) {
      if (seen.has(key)) continue;
      seen.add(key);
      const set = this.entryListeners.get(key);
      if (!set) continue;
      for (const listener of set) {
        listener();
      }
    }
  }
}

export function useToolOutputs(
  channelId: string,
  enabled: boolean,
  wsPhase: WsConnectionPhase,
  onFocusAiTab?: () => void
) {
  const storeRef = useRef<ToolOutputExternalStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = new ToolOutputExternalStore();
  }
  const store = storeRef.current;

  const channelIdRef = useRef(channelId);
  channelIdRef.current = channelId;
  const onFocusRef = useRef(onFocusAiTab);
  onFocusRef.current = onFocusAiTab;

  useEffect(() => {
    store.setActiveChannel(channelId);
  }, [store, channelId]);

  useEffect(() => () => {
    store.dispose();
  }, [store]);

  const meta = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  const onEnvelope = useCallback(
    (env: WsServerEnvelope) => {
      store.onEnvelope(env);
    },
    [store]
  );

  const syncChannel = useCallback(
    async (targetChannelId: string) => {
      if (!targetChannelId) return;
      try {
        const { outputs } = await api.listChannelToolOutputs(targetChannelId, true);
        if (outputs.length > 0) {
          store.mergeSnapshots(outputs, { maxChars: CLIENT_OUTPUT_MAX_CHARS });
        }
      } catch {
        // Daemon may be offline or older version; fall back cleanly to live WS / preview.
      }
    },
    [store]
  );

  const select = useCallback(
    (key: string, full = false, targetChannelId = channelIdRef.current) => {
      if (key && targetChannelId) {
        onFocusRef.current?.();
      }
      store.select(key, full, targetChannelId);
    },
    [store]
  );

  const openOutput = useCallback(
    (params: {
      channelId: string;
      messageId: string;
      traceId: string;
      botId: string;
      toolCall: ToolCallSnapshot;
    }) => {
      onFocusRef.current?.();
      store.openEntry(params);
      // Fetch full unclipped output on demand when the user opens the tool output terminal.
      void api
        .getToolOutput(params.channelId, params.messageId, params.toolCall.callId)
        .then(({ output }) => {
          if (output) {
            store.mergeSnapshots([output], { maxChars: CLIENT_OPEN_OUTPUT_MAX_CHARS });
          }
        })
        .catch(() => {});
    },
    [store]
  );

  const inFlightFetchesRef = useRef<Set<string>>(new Set());
  const loadEntry = useCallback(
    (targetChannelId: string, messageId: string, callId: string) => {
      if (!targetChannelId || !messageId || !callId) return;
      const existing = store.getEntry(messageId, callId);
      if (existing && existing.output.length > 0) return;
      const key = makeToolOutputKey(messageId, callId);
      if (inFlightFetchesRef.current.has(key)) return;
      inFlightFetchesRef.current.add(key);
      void api
        .getToolOutput(targetChannelId, messageId, callId)
        .then(({ output }) => {
          if (output) {
            store.mergeSnapshots([output], { maxChars: CLIENT_OUTPUT_MAX_CHARS });
          }
        })
        .catch(() => {})
        .finally(() => {
          inFlightFetchesRef.current.delete(key);
        });
    },
    [store]
  );

  const closeOutput = useCallback(
    (key: string) => {
      store.closeOutput(key);
    },
    [store]
  );

  const setExpanded = useCallback(
    (value: string) => {
      store.setExpanded(value);
    },
    [store]
  );

  const localTabs = useMemo(
    () => meta.openEntries.filter((e) => e.channelId === channelId),
    [meta.openEntries, channelId]
  );

  const activeKey = enabled ? meta.expanded || meta.selectedByChannel[channelId] || "" : "";
  useLayoutEffect(() => {
    store.setActiveKey(activeKey);
  }, [store, activeKey]);

  const active = useMemo(
    () => (activeKey ? localTabs.find((t) => t.key === activeKey) : undefined),
    [activeKey, localTabs]
  );

  const openChannelIds = useMemo(
    () => Array.from(new Set(meta.openEntries.map((e) => e.channelId).filter(Boolean))),
    [meta.openEntries]
  );

  return useMemo(
    () => ({
      openEntries: meta.openEntries,
      openChannelIds,
      localTabs,
      active,
      expanded: meta.expanded,
      wsPhase,
      unreadKeys: meta.unreadKeys,
      hasOpenTabs: meta.openEntries.length > 0,
      setExpanded,
      onEnvelope,
      syncChannel,
      openOutput,
      select,
      closeOutput,
      getEntry: store.getEntry,
      subscribeEntry: store.subscribeEntry,
      loadEntry,
    }),
    [
      meta.openEntries,
      meta.expanded,
      meta.unreadKeys,
      openChannelIds,
      localTabs,
      active,
      wsPhase,
      setExpanded,
      onEnvelope,
      syncChannel,
      openOutput,
      select,
      closeOutput,
      loadEntry,
      store,
    ]
  );
}

export type ToolOutputState = ReturnType<typeof useToolOutputs>;
