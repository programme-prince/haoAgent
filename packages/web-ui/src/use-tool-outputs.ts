import { useCallback, useMemo, useRef, useState } from "react";
import type { ToolCallSnapshot, WsServerEnvelope } from "@haoagent/shared";
import { api, type WsConnectionPhase } from "./api.js";
import {
  createEntryFromToolCall,
  makeToolOutputKey,
  mergeToolOutputSnapshots,
  reduceToolOutputEnvelope,
  type ToolOutputEntry,
} from "./tool-outputs.js";

export function useToolOutputs(
  channelId: string,
  enabled: boolean,
  wsPhase: WsConnectionPhase,
  onFocusAiTab?: () => void
) {
  const [entries, setEntries] = useState<Record<string, ToolOutputEntry>>({});
  const [openKeys, setOpenKeys] = useState<string[]>([]);
  const [unreadKeys, setUnreadKeys] = useState<Record<string, boolean>>({});
  const [selectedByChannel, setSelectedByChannel] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState("");
  const lastVisible = useRef(new Map<string, string>());
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const activeKeyRef = useRef("");
  const onFocusRef = useRef(onFocusAiTab);
  onFocusRef.current = onFocusAiTab;

  const onEnvelope = useCallback((env: WsServerEnvelope) => {
    const t = env.event.type;
    if (t !== "message.tool_output" && t !== "message.tool" && t !== "message.done") return;
    setEntries((prev) => {
      const next = reduceToolOutputEnvelope(prev, env);
      if (next !== prev) {
        const newlyUnread: string[] = [];
        for (const [k, item] of Object.entries(next)) {
          const old = prev[k];
          if (
            old &&
            old.status !== item.status &&
            (item.status === "completed" || item.status === "error" || item.status === "cancelled") &&
            activeKeyRef.current !== k
          ) {
            newlyUnread.push(k);
          }
        }
        if (newlyUnread.length > 0) {
          setUnreadKeys((u) => {
            const copy = { ...u };
            for (const k of newlyUnread) copy[k] = true;
            return copy;
          });
        }
      }
      return next;
    });
  }, []);

  const syncChannel = useCallback(async (targetChannelId: string) => {
    if (!targetChannelId) return;
    try {
      const { outputs } = await api.listChannelToolOutputs(targetChannelId, true);
      if (outputs.length > 0) {
        setEntries((prev) => mergeToolOutputSnapshots(prev, outputs));
      }
    } catch {
      // Daemon may be offline or older version; fall back cleanly to live WS / preview.
    }
  }, []);

  const select = useCallback(
    (key: string, full = false, targetChannelId = channelId) => {
      if (key && targetChannelId) {
        lastVisible.current.set(targetChannelId, key);
        onFocusRef.current?.();
        setUnreadKeys((prev) => {
          if (!prev[key]) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
      if (targetChannelId) {
        setSelectedByChannel((prev) => ({ ...prev, [targetChannelId]: key }));
      }
      setExpanded(full && key ? key : "");
    },
    [channelId]
  );

  const openOutput = useCallback(
    (params: {
      channelId: string;
      messageId: string;
      traceId: string;
      botId: string;
      toolCall: ToolCallSnapshot;
    }) => {
      const key = makeToolOutputKey(params.messageId, params.toolCall.callId);
      setEntries((prev) => {
        if (prev[key]) {
          const existing = prev[key];
          if (!existing.fallbackPreview && params.toolCall.resultPreview) {
            return {
              ...prev,
              [key]: { ...existing, fallbackPreview: params.toolCall.resultPreview },
            };
          }
          return prev;
        }
        return {
          ...prev,
          [key]: createEntryFromToolCall(params),
        };
      });
      setOpenKeys((prev) => (prev.includes(key) ? prev : [...prev, key]));
      select(key, Boolean(expanded), params.channelId);
      void api
        .getToolOutput(params.channelId, params.messageId, params.toolCall.callId)
        .then(({ output }) => {
          if (output) {
            setEntries((prev) => mergeToolOutputSnapshots(prev, [output]));
          }
        })
        .catch(() => {});
    },
    [expanded, select]
  );

  const closeOutput = useCallback(
    (key: string) => {
      setOpenKeys((prev) => prev.filter((k) => k !== key));
      setUnreadKeys((prev) => {
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      setSelectedByChannel((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [chId, selectedKey] of Object.entries(prev)) {
          if (selectedKey !== key) continue;
          changed = true;
          const remaining = openKeys.filter(
            (k) => k !== key && entriesRef.current[k]?.channelId === chId
          );
          next[chId] = remaining.at(-1) ?? "";
        }
        return changed ? next : prev;
      });
      setExpanded((prev) => (prev === key ? "" : prev));
    },
    [openKeys]
  );

  const getEntry = useCallback(
    (messageId: string, callId: string): ToolOutputEntry | undefined =>
      entries[makeToolOutputKey(messageId, callId)],
    [entries]
  );

  const openEntries = useMemo(
    () => openKeys.map((k) => entries[k]).filter((e): e is ToolOutputEntry => Boolean(e)),
    [openKeys, entries]
  );

  const localTabs = useMemo(
    () => openEntries.filter((e) => e.channelId === channelId),
    [openEntries, channelId]
  );

  const activeKey = enabled ? expanded || selectedByChannel[channelId] || "" : "";
  activeKeyRef.current = activeKey;
  const active = useMemo(
    () => (activeKey ? localTabs.find((t) => t.key === activeKey) : undefined),
    [activeKey, localTabs]
  );

  return {
    entries,
    openEntries,
    localTabs,
    active,
    expanded,
    wsPhase,
    unreadKeys,
    hasOpenTabs: openEntries.length > 0,
    setExpanded,
    onEnvelope,
    syncChannel,
    openOutput,
    select,
    closeOutput,
    getEntry,
  };
}

export type ToolOutputState = ReturnType<typeof useToolOutputs>;
