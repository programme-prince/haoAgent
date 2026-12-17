import type { BotConfig, ChannelRecord, ProjectRecord, WorkItemRecord } from "@haoagent/shared";
import type { SettingsTab } from "./components/SettingsPage.js";
import { listProjectActions } from "./project-actions.js";
import { sessionSource, visibleMembers, type SessionGroup } from "./session-groups.js";

export const shortcutStorage = "haoagent:command-palette:key";
const reservations: Record<string, string> = {
  F: "全文搜索", T: "重新打开标签页", N: "新建群聊", V: "粘贴纯文本", R: "强制刷新",
  I: "开发者工具", Z: "重做", W: "关闭窗口", Q: "退出应用",
};
export function shortcutError(key: string) {
  if (!/^[A-Z]$/.test(key)) return "请输入一个英文字母";
  return reservations[key] ? `快捷键已用于「${reservations[key]}」，请换一个字母` : "";
}

export function isPaletteKey(event: KeyboardEvent, shortcut: string) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat ||
      !event.shiftKey || event.altKey || event.ctrlKey === event.metaKey || event.code !== "Key" + shortcut) return false;
  return !(event.target as Element | null)?.closest?.(".xterm, .term-screen, .monaco-editor, .monaco-diff-editor, [role=menu]");
}

export type Scope = { kind: "group" | "project"; id: string } | { kind: "action"; id: string; actionId: string };
export type Destination = Scope | { kind: "session" | "new" | "item"; id: string } |
  { kind: "settings"; id: SettingsTab } | { kind: "run"; id: string; actionId: string };
export type Command = { title: string; detail: string; target: Destination; keywords?: string };
export type Catalog = {
  channels: ReadonlyMap<string, ChannelRecord>; bots: ReadonlyMap<string, BotConfig>;
  projects: ProjectRecord[]; groups: SessionGroup[];
};

export function buildCommands(data: Catalog, tabs: Record<SettingsTab, string>, items: WorkItemRecord[], scope?: Scope) {
  const { channels, bots, projects, groups } = data;
  const projectMap = new Map(projects.map(p => [p.id, p]));
  const live = Array.from(channels.values()).filter(c => !c.archived).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const rows: Command[] = [];
  const session = (c: ChannelRecord, actionId?: string) => {
    const target: Destination = actionId ? { kind: "run", id: c.id, actionId } : { kind: "session", id: c.id };
    rows.push({ title: c.name, detail: sessionSource(c, bots, projectMap), target });
  };
  if (scope) {
    if (scope.kind === "group") {
      const group = groups.find(g => g.id === scope.id);
      if (group) for (const c of visibleMembers(group, channels)) session(c);
    } else {
      const project = projectMap.get(scope.id);
      if (project) {
        for (const c of live) if (c.projectId === project.id) session(c, scope.kind === "action" ? scope.actionId : undefined);
        if (scope.kind === "project" || !rows.length) {
          rows.push({ title: "新建项目会话", detail: project.root, target: { kind: "new", id: project.id } });
        }
      }
    }
    return rows;
  }
  for (const group of groups) {
    const members = visibleMembers(group, channels);
    if (members.length) rows.push({ title: group.name, detail: members.length + " 个会话", target: { kind: "group", id: group.id } });
  }
  for (const p of projects) {
    rows.push({ title: p.name, detail: p.root, target: { kind: "project", id: p.id } });
    for (const a of listProjectActions(p)) rows.push({ title: a.name, detail: p.name + " · " + p.root,
      keywords: a.command, target: { kind: "action", id: p.id, actionId: a.id } });
  }
  for (const id of Object.keys(tabs) as SettingsTab[]) rows.push({ title: tabs[id], detail: "应用设置", target: { kind: "settings", id } });
  for (const item of items) {
    const channel = channels.get(item.channelId);
    const detail = channel ? channel.name + " · " + sessionSource(channel, bots, projectMap) : "工作事项看板";
    rows.push({ title: item.title, detail, keywords: item.description, target: { kind: "item", id: item.id } });
  }
  for (const c of live) session(c);
  return rows;
}

export const commandLabels = { group: "会话组", project: "项目", action: "动作", new: "新建", run: "执行", settings: "设置", item: "工作项", session: "会话" };

export function findCommands(rows: Command[], query: string) {
  const terms = query.trim().toLowerCase().split(/\s+/);
  if (!terms[0]) return rows;
  const ranked = rows.flatMap(row => {
    const title = row.title.toLowerCase();
    const text = [title, row.detail, row.keywords, commandLabels[row.target.kind]].join(" ").toLowerCase();
    if (!terms.every(term => text.includes(term))) return [];
    const score = title === terms.join(" ") ? 3 : title.startsWith(terms[0]) ? 2 : title.includes(terms[0]) ? 1 : 0;
    return [{ row, score }];
  });
  return ranked.sort((a, b) => b.score - a.score).map(entry => entry.row);
}
