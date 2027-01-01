import type { BotConfig, ChannelRecord } from "@haoagent/shared";

export type SidebarRevealTarget = "groupChats" | "bots" | null;

export type SidebarGroupChatsEmptyKey = "sidebar.noGroupChats" | "sidebar.noMatchingGroupChats";
export type SidebarBotsEmptyKey = "sidebar.noBots" | "sidebar.noMatchingBots" | "sidebar.allBotsPaused";

/** Search always reveals both categories; otherwise each category keeps its own collapsed state. */
export function isSidebarSectionOpen(open: boolean, query: string): boolean {
  return open || Boolean(query);
}

export interface SidebarSectionState {
  groupChatsOpen: boolean;
  botsOpen: boolean;
}

export const SIDEBAR_SECTION_STORAGE_KEY = "haoagent:sidebarSections";
export const DEFAULT_SIDEBAR_SECTION_STATE: SidebarSectionState = {
  groupChatsOpen: true,
  botsOpen: true,
};

/** Parses persisted sidebar section state; malformed or partial values fall back per field. */
export function parseSidebarSectionState(raw: string | null): SidebarSectionState {
  if (!raw) return DEFAULT_SIDEBAR_SECTION_STATE;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return DEFAULT_SIDEBAR_SECTION_STATE;
    }
    const record = parsed as Record<string, unknown>;
    return {
      groupChatsOpen:
        typeof record.groupChatsOpen === "boolean"
          ? record.groupChatsOpen
          : DEFAULT_SIDEBAR_SECTION_STATE.groupChatsOpen,
      botsOpen:
        typeof record.botsOpen === "boolean"
          ? record.botsOpen
          : DEFAULT_SIDEBAR_SECTION_STATE.botsOpen,
    };
  } catch {
    return DEFAULT_SIDEBAR_SECTION_STATE;
  }
}

export function serializeSidebarSectionState(state: SidebarSectionState): string {
  return JSON.stringify({ groupChatsOpen: state.groupChatsOpen, botsOpen: state.botsOpen });
}

export function readSidebarSectionState(): SidebarSectionState {
  try {
    return parseSidebarSectionState(localStorage.getItem(SIDEBAR_SECTION_STORAGE_KEY));
  } catch {
    return DEFAULT_SIDEBAR_SECTION_STATE;
  }
}

/** Resolves which sidebar category owns a channel that navigation just revealed. */
export function resolveSidebarRevealTarget(
  channel: Pick<ChannelRecord, "type" | "projectId" | "memberBotIds"> | null | undefined
): SidebarRevealTarget {
  if (!channel || channel.projectId) return null;
  if (channel.type === "group") return "groupChats";
  if (channel.type === "dm" && channel.memberBotIds[0]) return "bots";
  return null;
}

export function filterSidebarGroupChats(channels: readonly ChannelRecord[], query: string): ChannelRecord[] {
  const q = query.toLowerCase();
  return channels
    .filter((c) => c.type === "group" && (!q || c.name.toLowerCase().includes(q)))
    .sort((a, b) => {
      if (q) return 0;
      const ap = a.pinnedAt ? 1 : 0;
      const bp = b.pinnedAt ? 1 : 0;
      if (ap !== bp) return bp - ap;
      if (a.pinnedAt && b.pinnedAt && a.pinnedAt !== b.pinnedAt) {
        return b.pinnedAt.localeCompare(a.pinnedAt);
      }
      return b.updatedAt.localeCompare(a.updatedAt);
    });
}

export function filterSidebarBots(params: {
  bots: readonly BotConfig[];
  dmChannels: readonly ChannelRecord[];
  query: string;
  hidePaused: boolean;
  sort: boolean;
}): BotConfig[] {
  const q = params.query.toLowerCase();
  const filtered = params.bots.filter((b) => {
    if (params.hidePaused && !b.enabled && !q) return false;
    if (!q) return true;
    if (b.name.toLowerCase().includes(q) || b.role.toLowerCase().includes(q)) return true;
    return params.dmChannels.some(
      (ch) =>
        ch.id !== `ch_dm_${b.id}` &&
        ch.memberBotIds[0] === b.id &&
        ch.name.toLowerCase().includes(q)
    );
  });
  if (params.sort) filtered.sort((a, b) => a.name.localeCompare(b.name));
  return filtered;
}

export function resolveGroupChatsEmptyKey(
  visibleCount: number,
  query: string
): SidebarGroupChatsEmptyKey | null {
  if (visibleCount > 0) return null;
  return query ? "sidebar.noMatchingGroupChats" : "sidebar.noGroupChats";
}

export function resolveBotsEmptyKey(params: {
  visibleCount: number;
  botCount: number;
  query: string;
}): SidebarBotsEmptyKey | null {
  if (params.visibleCount > 0) return null;
  if (!params.botCount) return "sidebar.noBots";
  return params.query ? "sidebar.noMatchingBots" : "sidebar.allBotsPaused";
}
