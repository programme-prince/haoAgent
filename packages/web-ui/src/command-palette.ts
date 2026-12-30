import type { BotConfig, ChannelRecord, ProjectRecord, WorkItemRecord } from "@haoagent/shared";
import type { SettingsTab } from "./components/SettingsPage.js";
import { i18n } from "./i18n/index.js";
import { tr } from "./i18n/tr.js";
import zhCNMisc from "./locales/zh-CN/misc.json";
import { listProjectActions } from "./project-actions.js";

function sessionSource(channel: ChannelRecord, bots: ReadonlyMap<string, BotConfig>, projects: ReadonlyMap<string, ProjectRecord>) {
  const bot = channel.type === "group" ? tr("projects:projectsLib.groupChat") : bots.get(channel.memberBotIds[0])?.name;
  return [bot, projects.get(channel.projectId ?? "")?.name, channel.worktreeBranch,
    channel.session?.parentSessionId && tr("projects:projectsLib.subsession"), channel.workspaceRoot].filter(Boolean).join(" · ");
}

function tPalette(key: string, vars?: Record<string, string | number>): string {
  if (i18n.isInitialized) {
    return (i18n.t as unknown as (k: string, opts?: Record<string, string | number>) => string)(
      `misc:${key}`,
      vars
    );
  }
  let cur: unknown = zhCNMisc;
  for (const part of key.split(".")) {
    cur = cur && typeof cur === "object" ? (cur as Record<string, unknown>)[part] : undefined;
  }
  if (typeof cur !== "string") return key;
  return vars ? cur.replace(/\{\{(\w+)\}\}/g, (_, k) => String(vars[k] ?? "")) : cur;
}

export const shortcutStorage = "haoagent:command-palette:key";
const reservedKeys = new Set(["F", "T", "N", "V", "R", "I", "Z", "W", "Q"]);
export function shortcutError(key: string) {
  if (!/^[A-Z]$/.test(key)) return tPalette("commandPalette.shortcutError.invalidLetter");
  return reservedKeys.has(key)
    ? tPalette("commandPalette.shortcutError.reserved", {
        label: tPalette(`commandPalette.reservations.${key}`),
      })
    : "";
}

export function isPaletteKey(event: KeyboardEvent, shortcut: string) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat ||
      !event.shiftKey || event.altKey || event.ctrlKey === event.metaKey || event.code !== "Key" + shortcut) return false;
  return !(event.target as Element | null)?.closest?.(".xterm, .term-screen, .monaco-editor, .monaco-diff-editor, [role=menu]");
}

export type Scope = { kind: "project"; id: string } | { kind: "action"; id: string; actionId: string };
export type Destination = Scope | { kind: "session" | "new" | "item"; id: string } |
  { kind: "settings"; id: SettingsTab } | { kind: "run"; id: string; actionId: string } |
  { kind: "onboarding" };
export type Command = { title: string; detail: string; target: Destination; keywords?: string };
export type Catalog = {
  channels: ReadonlyMap<string, ChannelRecord>; bots: ReadonlyMap<string, BotConfig>;
  projects: ProjectRecord[];
};

export function buildCommands(data: Catalog, tabs: Record<SettingsTab, string>, items: WorkItemRecord[], scope?: Scope) {
  const { channels, bots, projects } = data;
  const projectMap = new Map(projects.map(p => [p.id, p]));
  const live = Array.from(channels.values()).filter(c => !c.archived).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const rows: Command[] = [];
  const session = (c: ChannelRecord, actionId?: string) => {
    const target: Destination = actionId ? { kind: "run", id: c.id, actionId } : { kind: "session", id: c.id };
    rows.push({ title: c.name, detail: sessionSource(c, bots, projectMap), target });
  };
  if (scope) {
    const project = projectMap.get(scope.id);
    if (project) {
      for (const c of live) if (c.projectId === project.id) session(c, scope.kind === "action" ? scope.actionId : undefined);
      if (scope.kind === "project" || !rows.length) {
        rows.push({ title: tPalette("commandPalette.newProjectSession"), detail: project.root, target: { kind: "new", id: project.id } });
      }
    }
    return rows;
  }
  for (const p of projects) {
    rows.push({ title: p.name, detail: p.root, target: { kind: "project", id: p.id } });
    for (const a of listProjectActions(p)) rows.push({ title: a.name, detail: p.name + " · " + p.root,
      keywords: a.command, target: { kind: "action", id: p.id, actionId: a.id } });
  }
  for (const id of Object.keys(tabs) as SettingsTab[]) rows.push({ title: tabs[id], detail: tPalette("commandPalette.appSettings"), target: { kind: "settings", id } });
  const onboardingKeywords = Array.from(
    new Set(
      `${tPalette("commandPalette.onboardingKeywords")} ${zhCNMisc.commandPalette.onboardingKeywords}`
        .split(/\s+/)
        .filter(Boolean)
    )
  ).join(" ");
  rows.push({
    title: tPalette("commandPalette.onboardingTitle"),
    detail: tPalette("commandPalette.onboardingDetail"),
    keywords: onboardingKeywords,
    target: { kind: "onboarding" },
  });
  for (const item of items) {
    const channel = channels.get(item.channelId);
    const detail = channel ? channel.name + " · " + sessionSource(channel, bots, projectMap) : tPalette("commandPalette.workItemsBoard");
    rows.push({ title: item.title, detail, keywords: item.description, target: { kind: "item", id: item.id } });
  }
  for (const c of live) session(c);
  return rows;
}

export const commandLabels: Record<Destination["kind"], string> = {
  get project() { return tPalette("commandPalette.kind.project"); },
  get action() { return tPalette("commandPalette.kind.action"); },
  get new() { return tPalette("commandPalette.kind.new"); },
  get run() { return tPalette("commandPalette.kind.run"); },
  get settings() { return tPalette("commandPalette.kind.settings"); },
  get item() { return tPalette("commandPalette.kind.item"); },
  get session() { return tPalette("commandPalette.kind.session"); },
  get onboarding() { return tPalette("commandPalette.kind.onboarding"); },
};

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
