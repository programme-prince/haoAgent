export function channelTabKey(channelId: string): string {
  return `ch:${channelId}`;
}

export function fileTabKey(tabId: string): string {
  return `ft:${tabId}`;
}

export interface KeyedTab {
  key: string;
}

export function orderWorkspaceTabs<T extends KeyedTab>(
  tabs: readonly T[],
  pinnedKeys: ReadonlySet<string>
): T[] {
  const pinned: T[] = [];
  const unpinned: T[] = [];
  for (const tab of tabs) {
    if (pinnedKeys.has(tab.key)) pinned.push(tab);
    else unpinned.push(tab);
  }
  return [...pinned, ...unpinned];
}

export type TabCloseScope = "others" | "left" | "right" | "all";

export function computeClosableTabKeys(
  orderedKeys: readonly string[],
  pinnedKeys: ReadonlySet<string>,
  scope: TabCloseScope,
  targetKey?: string
): string[] {
  if (scope === "all") {
    return orderedKeys.filter((k) => !pinnedKeys.has(k));
  }
  if (!targetKey) return [];
  const idx = orderedKeys.indexOf(targetKey);
  if (idx === -1) return [];
  if (scope === "others") {
    return orderedKeys.filter((k) => k !== targetKey && !pinnedKeys.has(k));
  }
  if (scope === "left") {
    return orderedKeys.slice(0, idx).filter((k) => !pinnedKeys.has(k));
  }
  return orderedKeys.slice(idx + 1).filter((k) => !pinnedKeys.has(k));
}

export const WORKSPACE_TABS_STORAGE_KEY = "haoagent:workspaceTabs";

export interface PersistedWorkspaceFileTab {
  tabId: string;
  scope?: "bot" | "channel" | "workspace" | "group-attachment" | "git-changes";
  botId: string;
  botName: string;
  channelId?: string;
  channelName?: string;
  relPath: string;
  fileName: string;
  isPreview?: boolean;
  isDirty?: boolean;
  gitChanges?: {
    scope: "all" | "staged" | "unstaged" | "compare";
    baseRef?: string;
    focusPath?: string;
    focusNonce?: number;
  };
}

export interface PersistedWorkspaceTabsState {
  openTabIds: string[];
  activeChannelId: string;
  openFileTabs: PersistedWorkspaceFileTab[];
  activeFileTabId: string;
}

const EMPTY_WORKSPACE_TABS: PersistedWorkspaceTabsState = {
  openTabIds: [],
  activeChannelId: "",
  openFileTabs: [],
  activeFileTabId: "",
};

function isValidFileScope(value: unknown): value is PersistedWorkspaceFileTab["scope"] {
  return value === "bot" || value === "channel" || value === "workspace" || value === "group-attachment" || value === "git-changes";
}

function parsePersistedGitChanges(
  value: unknown
): PersistedWorkspaceFileTab["gitChanges"] | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const scope = raw.scope;
  if (scope !== "all" && scope !== "staged" && scope !== "unstaged" && scope !== "compare") {
    return undefined;
  }
  const baseRef = typeof raw.baseRef === "string" && raw.baseRef.trim() ? raw.baseRef.trim() : undefined;
  return { scope, ...(baseRef ? { baseRef } : {}) };
}

export function parsePersistedWorkspaceTabs(raw: string | null): PersistedWorkspaceTabsState {
  if (!raw) return { ...EMPTY_WORKSPACE_TABS };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return { ...EMPTY_WORKSPACE_TABS };

    const seenChannelIds = new Set<string>();
    const openTabIds: string[] = [];
    if (Array.isArray(parsed.openTabIds)) {
      for (const item of parsed.openTabIds) {
        if (typeof item === "string" && item.trim() && !seenChannelIds.has(item)) {
          seenChannelIds.add(item);
          openTabIds.push(item);
        }
      }
    }

    const seenFileTabIds = new Set<string>();
    const openFileTabs: PersistedWorkspaceFileTab[] = [];
    if (Array.isArray(parsed.openFileTabs)) {
      for (const item of parsed.openFileTabs) {
        if (!item || typeof item !== "object") continue;
        const tab = item as Record<string, unknown>;
        if (
          typeof tab.tabId !== "string" ||
          !tab.tabId.trim() ||
          seenFileTabIds.has(tab.tabId) ||
          typeof tab.relPath !== "string" ||
          !tab.relPath.trim() ||
          typeof tab.fileName !== "string" ||
          !tab.fileName.trim()
        ) {
          continue;
        }
        const gitChanges = tab.scope === "git-changes" ? parsePersistedGitChanges(tab.gitChanges) : undefined;
        seenFileTabIds.add(tab.tabId);
        openFileTabs.push({
          tabId: tab.tabId,
          ...(isValidFileScope(tab.scope) ? { scope: tab.scope } : {}),
          botId: typeof tab.botId === "string" ? tab.botId : "",
          botName: typeof tab.botName === "string" ? tab.botName : "",
          ...(typeof tab.channelId === "string" && tab.channelId ? { channelId: tab.channelId } : {}),
          ...(typeof tab.channelName === "string" && tab.channelName ? { channelName: tab.channelName } : {}),
          relPath: tab.relPath,
          fileName: tab.fileName,
          isPreview: Boolean(tab.isPreview),
          isDirty: false,
          ...(gitChanges ? { gitChanges } : {}),
        });
      }
    }

    const rawActiveChannel = typeof parsed.activeChannelId === "string" ? parsed.activeChannelId : "";
    const activeChannelId = rawActiveChannel && seenChannelIds.has(rawActiveChannel)
      ? rawActiveChannel
      : openTabIds[openTabIds.length - 1] ?? "";

    const rawActiveFile = typeof parsed.activeFileTabId === "string" ? parsed.activeFileTabId : "";
    const activeFileTabId = rawActiveFile && seenFileTabIds.has(rawActiveFile) ? rawActiveFile : "";

    return {
      openTabIds,
      activeChannelId,
      openFileTabs,
      activeFileTabId,
    };
  } catch {
    return { ...EMPTY_WORKSPACE_TABS };
  }
}

export function serializePersistedWorkspaceTabs(state: PersistedWorkspaceTabsState): string {
  return JSON.stringify({
    openTabIds: state.openTabIds,
    activeChannelId: state.activeChannelId,
    openFileTabs: state.openFileTabs.map(({ isDirty: _ignored, gitChanges, ...rest }) => {
      const persistedGitChanges = rest.scope === "git-changes" ? parsePersistedGitChanges(gitChanges) : undefined;
      return {
        ...rest,
        isDirty: false,
        ...(persistedGitChanges ? { gitChanges: persistedGitChanges } : {}),
      };
    }),
    activeFileTabId: state.activeFileTabId,
  });
}

export function reconcileWorkspaceTabs(
  state: PersistedWorkspaceTabsState,
  validChannelIds: ReadonlySet<string>,
  validBotIds: ReadonlySet<string>
): PersistedWorkspaceTabsState {
  const openTabIds = state.openTabIds.filter((id) => validChannelIds.has(id));
  const openTabSet = new Set(openTabIds);
  const activeChannelId =
    state.activeChannelId && openTabSet.has(state.activeChannelId)
      ? state.activeChannelId
      : openTabIds[openTabIds.length - 1] ?? "";

  const openFileTabs = state.openFileTabs.filter((tab) => {
    if (tab.scope === "channel" || tab.scope === "workspace" || tab.scope === "group-attachment" || tab.scope === "git-changes") {
      return Boolean(tab.channelId && validChannelIds.has(tab.channelId));
    }
    return Boolean(tab.botId && validBotIds.has(tab.botId));
  });
  const openFileSet = new Set(openFileTabs.map((tab) => tab.tabId));
  const activeFileTabId =
    state.activeFileTabId && openFileSet.has(state.activeFileTabId)
      ? state.activeFileTabId
      : state.activeFileTabId && !activeChannelId
        ? openFileTabs[openFileTabs.length - 1]?.tabId ?? ""
        : "";

  return {
    openTabIds,
    activeChannelId,
    openFileTabs,
    activeFileTabId,
  };
}

export type ChannelRefreshMutation<T extends { id: string }> =
  | { epoch: number; kind: "upsert"; channel: T }
  | { epoch: number; kind: "remove" };

/**
 * Merges a `listChannels()` snapshot captured at `refreshStartEpoch` with any
 * local or WebSocket channel mutations recorded after that refresh began.
 * Prevents a slow in-flight `refreshCore()` response from wiping newly created
 * sessions (and triggering tab fallback) or resurrecting recently deleted ones.
 */
export function mergeRefreshedChannels<T extends { id: string }>(
  fetchedChannels: readonly T[],
  mutations: ReadonlyMap<string, ChannelRefreshMutation<T>>,
  refreshStartEpoch: number
): T[] {
  const newerRemoves = new Set<string>();
  const newerUpserts: Array<{ epoch: number; channel: T }> = [];
  for (const [id, entry] of mutations.entries()) {
    if (entry.epoch <= refreshStartEpoch) continue;
    if (entry.kind === "remove") {
      newerRemoves.add(id);
    } else {
      newerUpserts.push({ epoch: entry.epoch, channel: entry.channel });
    }
  }
  if (newerRemoves.size === 0 && newerUpserts.length === 0) {
    return [...fetchedChannels];
  }

  const upsertById = new Map<string, T>();
  for (const item of newerUpserts) {
    upsertById.set(item.channel.id, item.channel);
  }

  const result: T[] = [];
  const seen = new Set<string>();
  const fetchedIds = new Set(fetchedChannels.map((c) => c.id));
  newerUpserts
    .filter((item) => !fetchedIds.has(item.channel.id))
    .sort((a, b) => b.epoch - a.epoch)
    .forEach(({ channel }) => {
      if (seen.has(channel.id)) return;
      seen.add(channel.id);
      result.push(channel);
    });

  for (const ch of fetchedChannels) {
    if (newerRemoves.has(ch.id) || seen.has(ch.id)) continue;
    seen.add(ch.id);
    result.push(upsertById.get(ch.id) ?? ch);
  }
  return result;
}

export function pruneChannelRefreshMutations<T extends { id: string }>(
  mutations: Map<string, ChannelRefreshMutation<T>>,
  upToEpoch: number
): void {
  for (const [id, entry] of mutations.entries()) {
    if (entry.epoch <= upToEpoch) mutations.delete(id);
  }
}
