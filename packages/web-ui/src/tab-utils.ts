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
