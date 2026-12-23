import type { BotConfig, ChannelRecord, ProjectRecord } from "@haoagent/shared";
import { tr } from "./i18n/tr.js";

export interface SessionGroup {
  id: string;
  name: string;
  members: string[];
  pinned: boolean;
  collapsed: boolean;
}

export const GROUPS_KEY = "haoagent:session-groups:v1";

export function readGroups(raw: string | null): SessionGroup[] {
  try {
    const records: unknown = JSON.parse(raw ?? "[]");
    if (!Array.isArray(records)) return [];
    const seen = new Set<string>();
    return records.flatMap(row => {
      if (typeof row?.name !== "string" || !row.name.trim() || typeof row.id !== "string" || !row.id ||
          seen.has(row.id) || !Array.isArray(row.members)) return [];
      seen.add(row.id);
      return [{ id: row.id, name: row.name.trim(), pinned: row.pinned === true, collapsed: row.collapsed === true,
        members: [...new Set<string>(row.members.filter((id: unknown) => typeof id === "string" && id))] }];
    });
  } catch { return []; }
}

export function orderGroups(groups: SessionGroup[]) {
  return [...groups].sort((a, b) => Number(b.pinned) - Number(a.pinned));
}

export function visibleMembers(group: SessionGroup, channels: ReadonlyMap<string, ChannelRecord>) {
  return group.members.flatMap(id => {
    const channel = channels.get(id);
    return channel && !channel.archived ? [channel] : [];
  });
}

export function toggleMember(ids: string[], id: string) {
  return ids.includes(id) ? ids.filter(other => other !== id) : [...ids, id];
}

export function sessionSource(channel: ChannelRecord, bots: ReadonlyMap<string, BotConfig>, projects: ReadonlyMap<string, ProjectRecord>) {
  const bot = channel.type === "group" ? tr("projects:projectsLib.groupChat") : bots.get(channel.memberBotIds[0])?.name;
  return [bot, projects.get(channel.projectId ?? "")?.name, channel.worktreeBranch,
    channel.session?.parentSessionId && tr("projects:projectsLib.subsession"), channel.workspaceRoot].filter(Boolean).join(" · ");
}
