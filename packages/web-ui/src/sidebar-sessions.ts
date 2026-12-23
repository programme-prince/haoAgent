import type { ChannelRecord, ProjectPreferences, ProjectRecord } from "@haoagent/shared";
import { tr } from "./i18n/tr.js";

export function resolveProjectSessionGrouping(
  preferences?: Pick<ProjectPreferences, "sessionGrouping">
): "bot" | "worktree" {
  return preferences?.sessionGrouping === "worktree" ? "worktree" : "bot";
}

export function isBotPrimarySession(channel: ChannelRecord, botId: string): boolean {
  if (channel.type !== "dm" || channel.memberBotIds[0] !== botId) return false;
  return channel.id === `ch_dm_${botId}` || Boolean(channel.session?.primary);
}

/**
 * Given an active channel, resolves the owning botId and corresponding primary session ID.
 * - Primary DM session (including default home DM) -> itself
 * - Sub-session -> its parent primary session (if present and owned by the same bot)
 * - Group channel or unknown -> null
 */
export function resolvePrimarySessionForChannel(
  channel: ChannelRecord | null | undefined,
  channelMap: ReadonlyMap<string, ChannelRecord>
): { botId: string; primaryId: string } | null {
  if (!channel || channel.type !== "dm") return null;
  const botId = channel.memberBotIds[0];
  if (!botId) return null;

  if (isBotPrimarySession(channel, botId)) {
    return { botId, primaryId: channel.id };
  }

  const parentId = channel.session?.parentSessionId;
  if (parentId) {
    const parent = channelMap.get(parentId);
    if (parent && isBotPrimarySession(parent, botId)) {
      return { botId, primaryId: parent.id };
    }
  }

  return null;
}

/**
 * Resolves which primary session to open when clicking a bot in the sidebar:
 * 1. The bot's previously visited primary session (if it still exists)
 * 2. Otherwise, the bot's most recently updated primary session
 * 3. Fallback to the bot's default home DM channel (`ch_dm_${botId}`)
 */
export function resolveBotClickSessionId(params: {
  botId: string;
  channels: readonly ChannelRecord[];
  lastPrimarySessionByBot: Readonly<Record<string, string>>;
}): string {
  const { botId, channels, lastPrimarySessionByBot } = params;
  const dmId = `ch_dm_${botId}`;
  const primarySessions = channels.filter((c) => isBotPrimarySession(c, botId));

  const rememberedId = lastPrimarySessionByBot[botId];
  if (rememberedId && primarySessions.some((c) => c.id === rememberedId)) {
    return rememberedId;
  }

  if (primarySessions.length === 0) {
    return dmId;
  }

  let latest = primarySessions[0];
  let latestTs = Date.parse(latest.updatedAt) || 0;
  for (let i = 1; i < primarySessions.length; i += 1) {
    const candidate = primarySessions[i];
    const ts = Date.parse(candidate.updatedAt) || 0;
    if (ts > latestTs) {
      latest = candidate;
      latestTs = ts;
    }
  }
  return latest.id;
}

export const DEFAULT_VISIBLE_SIDEBAR_SESSIONS = 5;

/**
 * Counts top-level sessions in a set of rows, ignoring sub-sessions whose parent
 * is also present in `rows`. Used for sidebar group header counts.
 */
export function countTopLevelSessions(rows: readonly ChannelRecord[]): number {
  const rowIds = new Set(rows.map((r) => r.id));
  let count = 0;
  for (const row of rows) {
    const parentId = row.session?.parentSessionId;
    if (!parentId || !rowIds.has(parentId)) count += 1;
  }
  return count;
}

/**
 * Slices a bot's top-level sidebar sessions when the list is collapsed (`limit = 5`),
 * without truncating sub-sessions of any visible primary root so the last visible root
 * can always expand and reveal all of its sub-sessions.
 */
export function sliceVisibleBotSessions(params: {
  primaryRoots: readonly ChannelRecord[];
  orphanDmChildren: readonly ChannelRecord[];
  showAll: boolean;
  queryActive: boolean;
  limit?: number;
}): {
  visiblePrimaryRoots: ChannelRecord[];
  visibleOrphanDmChildren: ChannelRecord[];
  hiddenSessionCount: number;
  sessionListCanToggle: boolean;
} {
  const {
    primaryRoots,
    orphanDmChildren,
    showAll,
    queryActive,
    limit = DEFAULT_VISIBLE_SIDEBAR_SESSIONS,
  } = params;
  const totalTopLevel = primaryRoots.length + orphanDmChildren.length;
  const visiblePrimaryRoots = showAll ? [...primaryRoots] : primaryRoots.slice(0, limit);
  const remainingOrphanSlots = Math.max(0, limit - visiblePrimaryRoots.length);
  const visibleOrphanDmChildren = showAll
    ? [...orphanDmChildren]
    : orphanDmChildren.slice(0, remainingOrphanSlots);
  const visibleCount = visiblePrimaryRoots.length + visibleOrphanDmChildren.length;
  const hiddenSessionCount = Math.max(0, totalTopLevel - visibleCount);
  const sessionListCanToggle = !queryActive && totalTopLevel > limit;
  return {
    visiblePrimaryRoots,
    visibleOrphanDmChildren,
    hiddenSessionCount,
    sessionListCanToggle,
  };
}

export interface ProjectBotSessionGroup {
  key: string;
  botId: string;
  rows: ChannelRecord[];
}

export interface ProjectSessionGroup {
  key: string;
  label: string;
  workspaceRoot: string;
  isWorktree: boolean;
  rows: ChannelRecord[];
  botGroups: ProjectBotSessionGroup[];
  hasMultipleBots: boolean;
}

function normalizeWorkspacePath(value?: string): string {
  return (value ?? "").trim().replace(/[\\/]+$/, "").toLowerCase();
}

function workspaceBasename(value?: string): string {
  const trimmed = (value ?? "").trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

export function getProjectWorktreeGroupKey(
  projectRoot: string,
  channel: Pick<ChannelRecord, "id" | "workspaceRoot" | "worktreeBranch">
): { key: string; isWorktree: boolean } {
  const projectRootNorm = normalizeWorkspacePath(projectRoot);
  const rowRootNorm = normalizeWorkspacePath(channel.workspaceRoot);
  const isWorktree =
    Boolean(channel.worktreeBranch) ||
    (Boolean(rowRootNorm) && Boolean(projectRootNorm) && rowRootNorm !== projectRootNorm);
  return {
    key: isWorktree ? `wt:${rowRootNorm || channel.worktreeBranch || channel.id}` : "main",
    isWorktree,
  };
}

export function groupProjectRowsByBot(
  rows: readonly ChannelRecord[]
): ProjectBotSessionGroup[] {
  const rowById = new Map(rows.map((r) => [r.id, r]));
  const resolveRootBotId = (row: ChannelRecord): string => {
    let current: ChannelRecord = row;
    const seen = new Set<string>([current.id]);
    while (current.session?.parentSessionId) {
      const parent = rowById.get(current.session.parentSessionId);
      if (!parent || seen.has(parent.id)) break;
      seen.add(parent.id);
      current = parent;
    }
    return current.memberBotIds[0] ?? "";
  };

  const groupMap = new Map<string, ProjectBotSessionGroup>();
  const orderedGroups: ProjectBotSessionGroup[] = [];
  for (const row of rows) {
    const botId = resolveRootBotId(row);
    const key = botId ? `bot:${botId}` : "bot:unknown";
    let group = groupMap.get(key);
    if (!group) {
      group = { key, botId, rows: [] };
      groupMap.set(key, group);
      orderedGroups.push(group);
    }
    group.rows.push(row);
  }
  return orderedGroups;
}

/**
 * Groups a project's visible sidebar sessions by workspace (main directory vs linked worktrees)
 * and categorizes sessions by owning Bot. Single-bot lists keep Bot avatars on session rows,
 * while multi-bot grouped lists omit duplicated avatars inside each Bot group.
 */
export function buildProjectSidebarModel(params: {
  project: Pick<ProjectRecord, "root">;
  allSessions: readonly ChannelRecord[];
  visibleRows: readonly ChannelRecord[];
}): {
  groups: ProjectSessionGroup[];
  hasWorktrees: boolean;
  botGroups: ProjectBotSessionGroup[];
  hasMultipleBots: boolean;
  showBotAvatars: boolean;
} {
  const { project, visibleRows } = params;

  const botGroups = groupProjectRowsByBot(visibleRows);
  const hasMultipleBots = botGroups.length > 1;
  const showBotAvatars = !hasMultipleBots;

  const groupMap = new Map<string, ProjectSessionGroup>();
  const orderedGroups: ProjectSessionGroup[] = [];

  for (const row of visibleRows) {
    const { key, isWorktree } = getProjectWorktreeGroupKey(project.root, row);
    let group = groupMap.get(key);
    if (!group) {
      group = {
        key,
        label: isWorktree
          ? row.worktreeBranch || workspaceBasename(row.workspaceRoot) || "Worktree"
          : tr("chat:sidebarSessions.homeDir"),
        workspaceRoot: isWorktree ? row.workspaceRoot : project.root,
        isWorktree,
        rows: [],
        botGroups: [],
        hasMultipleBots: false,
      };
      groupMap.set(key, group);
      orderedGroups.push(group);
    }
    group.rows.push(row);
  }

  for (const group of orderedGroups) {
    group.botGroups = groupProjectRowsByBot(group.rows);
    group.hasMultipleBots = group.botGroups.length > 1;
  }

  // Keep main directory group first when worktrees are present
  const mainGroup = groupMap.get("main");
  const worktreeGroups = orderedGroups.filter((g) => g.isWorktree);
  const groups = mainGroup ? [mainGroup, ...worktreeGroups] : worktreeGroups;
  const hasWorktrees = worktreeGroups.length > 0;

  return { groups, hasWorktrees, botGroups, hasMultipleBots, showBotAvatars };
}

/**
 * Slices a project's (or worktree group's) ordered sidebar rows by top-level session count
 * (`limit = 5`). Sub-sessions are represented as a compact logo strip under their root,
 * so each visible root keeps its whole subtree and the collapsed list stays bounded.
 */
export function sliceVisibleProjectSessions(params: {
  rows: readonly ChannelRecord[];
  showAll: boolean;
  queryActive: boolean;
  limit?: number;
}): {
  visibleRoots: ChannelRecord[];
  visibleRows: ChannelRecord[];
  hiddenSessionCount: number;
  sessionListCanToggle: boolean;
  descendantIdsByRoot: Record<string, string[]>;
} {
  const {
    rows,
    showAll,
    queryActive,
    limit = DEFAULT_VISIBLE_SIDEBAR_SESSIONS,
  } = params;
  const rowIds = new Set(rows.map((r) => r.id));
  const childrenByParent = new Map<string, ChannelRecord[]>();
  const topLevel: ChannelRecord[] = [];

  for (const row of rows) {
    const parentId = row.session?.parentSessionId;
    if (parentId && rowIds.has(parentId)) {
      const siblings = childrenByParent.get(parentId) ?? [];
      siblings.push(row);
      childrenByParent.set(parentId, siblings);
    } else {
      topLevel.push(row);
    }
  }

  const descendantIdsByRoot: Record<string, string[]> = {};
  for (const root of topLevel) {
    const descendantIds: string[] = [];
    const seen = new Set<string>([root.id]);
    const walk = (parentId: string) => {
      for (const child of childrenByParent.get(parentId) ?? []) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        descendantIds.push(child.id);
        walk(child.id);
      }
    };
    walk(root.id);
    descendantIdsByRoot[root.id] = descendantIds;
  }

  const totalTopLevel = topLevel.length;
  const visibleRoots = showAll || queryActive ? topLevel : topLevel.slice(0, limit);
  const visibleRows: ChannelRecord[] = [];
  const visited = new Set<string>();

  const collectSubtree = (row: ChannelRecord) => {
    if (visited.has(row.id)) return;
    visited.add(row.id);
    visibleRows.push(row);
    for (const child of childrenByParent.get(row.id) ?? []) {
      collectSubtree(child);
    }
  };

  for (const root of visibleRoots) {
    collectSubtree(root);
  }

  // Count hidden top-level roots only (sub-sessions ride along with their root),
  // matching the sidebar header `rootCount` so the two numbers reconcile.
  const hiddenSessionCount = Math.max(0, totalTopLevel - visibleRoots.length);
  const sessionListCanToggle = !queryActive && totalTopLevel > limit;

  return {
    visibleRoots,
    visibleRows,
    hiddenSessionCount,
    sessionListCanToggle,
    descendantIdsByRoot,
  };
}

export interface RootSubsessionState {
  isOpen: boolean;
  hasActiveDescendant: boolean;
  busyCount: number;
  attentionCount: number;
}

/**
 * Resolves whether a primary/root session's sub-session strip should be expanded
 * and summarizes child activity for collapsed badge indicators:
 * - Automatically opens when searching (`queryActive`), when the root itself is active,
 *   or when any descendant sub-session is active.
 * - Supports a temporary per-root manual override (`manualOverride`) when not searching.
 * - Defaults to collapsed for inactive roots so the sidebar stays compact.
 */
export function resolveRootSubsessionState(params: {
  rootId: string;
  descendants: readonly ChannelRecord[];
  activeChannelId?: string | null;
  attention?: ReadonlySet<string>;
  queryActive: boolean;
  manualOverride?: boolean;
}): RootSubsessionState {
  const { rootId, descendants, activeChannelId, attention, queryActive, manualOverride } = params;
  let hasActiveDescendant = false;
  let busyCount = 0;
  let attentionCount = 0;
  for (const child of descendants) {
    if (child.id === activeChannelId) hasActiveDescendant = true;
    if (child.session?.busy) busyCount += 1;
    if (attention?.has(child.id)) attentionCount += 1;
  }
  const autoOpen = queryActive || activeChannelId === rootId || hasActiveDescendant;
  const isOpen = queryActive
    ? true
    : manualOverride !== undefined
      ? manualOverride
      : autoOpen;
  return {
    isOpen,
    hasActiveDescendant,
    busyCount,
    attentionCount,
  };
}

export function formatSubsessionToggleTitle(params: {
  count: number;
  isOpen: boolean;
  busyCount: number;
  attentionCount: number;
}): string {
  const { count, isOpen, busyCount, attentionCount } = params;
  if (isOpen) return tr("chat:sidebarSessions.collapseSubsessions", { count });
  const parts = [tr("chat:sidebarSessions.subsessionCount", { count })];
  if (attentionCount > 0) parts.push(tr("chat:sidebarSessions.attentionCount", { count: attentionCount }));
  if (busyCount > 0) parts.push(tr("chat:sidebarSessions.busyCount", { count: busyCount }));
  parts.push(tr("chat:sidebarSessions.clickToExpand"));
  return parts.join(" · ");
}
