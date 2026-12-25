import { SCHEDULED_SESSION_PREFIX_RE, type ChannelRecord } from "@haoagent/shared";
import { tr } from "./i18n/tr.js";

export interface ArchivedTitleParts {
  title: string;
  fullTitle: string;
  scheduled: boolean;
  stamp?: string;
}

const SCHEDULED_PREFIX = SCHEDULED_SESSION_PREFIX_RE;
const SCHEDULED_STAMP = /^(.*?)\s*·\s*(\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2})$/;
const ABSOLUTE_PATH = /^(?:[a-zA-Z]:[\\/]|\\\\|\/)/;

/**
 * Decides what an archived row should promote as its primary title:
 * - `[定时] 名称 · MM-DD HH:mm` → title「名称」, badge + stamp「MM-DD HH:mm」so the
 *   distinguishing timestamp is never the part that gets ellipsized.
 * - absolute filesystem path → basename as title, full path stays in the tooltip.
 */
export function deriveArchivedTitle(name: string): ArchivedTitleParts {
  const raw = name.trim();
  if (!raw) return { title: tr("chat:archivedLib.untitled"), fullTitle: name, scheduled: false };

  const scheduledMatch = raw.match(SCHEDULED_PREFIX);
  if (scheduledMatch) {
    let title = scheduledMatch[1].trim();
    let stamp: string | undefined;
    const stampMatch = title.match(SCHEDULED_STAMP);
    if (stampMatch) {
      title = stampMatch[1].trim();
      stamp = stampMatch[2];
    }
    return { title: title || raw, fullTitle: raw, scheduled: true, ...(stamp ? { stamp } : {}) };
  }

  if (ABSOLUTE_PATH.test(raw)) {
    const parts = raw.replace(/[\\/]+$/, "").split(/[\\/]/);
    const base = parts[parts.length - 1];
    if (base) return { title: base, fullTitle: raw, scheduled: false };
  }

  return { title: raw, fullTitle: raw, scheduled: false };
}

export function shortenBranch(branch?: string): string {
  const trimmed = (branch ?? "").trim();
  if (!trimmed) return "";
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return trimmed;
  return parts.slice(-2).join("/");
}

export function buildArchivedMeta(params: {
  botName?: string;
  projectName?: string;
  branch?: string;
  stamp?: string;
}): string {
  return [params.stamp, params.botName, params.projectName, shortenBranch(params.branch)]
    .filter(Boolean)
    .join(" · ");
}

export function buildArchivedMetaTooltip(params: {
  botName?: string;
  projectName?: string;
  branch?: string;
  stamp?: string;
}): string {
  return [params.stamp, params.botName, params.projectName, params.branch?.trim()]
    .filter(Boolean)
    .join(" · ");
}

export function archiveTimestamp(
  channel: Pick<ChannelRecord, "archivedAt" | "updatedAt">
): string {
  return channel.archivedAt || channel.updatedAt;
}

export function formatArchivedRelative(iso: string, now: number = Date.now()): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diff = Math.max(0, now - ts);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return tr("chat:archivedLib.justNow");
  if (minutes < 60) return tr("chat:archivedLib.minutesAgo", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return tr("chat:archivedLib.hoursAgo", { count: hours });
  const days = Math.floor(hours / 24);
  if (days < 30) return tr("chat:archivedLib.daysAgo", { count: days });
  const date = new Date(ts);
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const nowYear = new Date(now).getFullYear();
  return date.getFullYear() === nowYear
    ? tr("chat:archivedLib.monthDay", { month, day })
    : tr("chat:archivedLib.yearMonthDay", { year: date.getFullYear(), month, day });
}

export type ArchivedGroupKey = "today" | "yesterday" | "week" | "earlier";

export interface ArchivedGroup {
  key: ArchivedGroupKey;
  label: string;
  rows: ChannelRecord[];
}

/**
 * Group headings, resolved per call so a language switch re-renders them.
 * Kept out of a module-level constant for the same reason described in
 * `i18n/tr.ts`: module bodies run before `initI18n()`.
 */
function archivedGroupLabel(key: ArchivedGroupKey): string {
  return tr(`chat:archivedLib.${key}`);
}

/**
 * Sorts archived sessions by archive time (newest first) and buckets them into
 * 今天 / 昨天 / 近 7 天 / 更早 based on local calendar days.
 */
export function groupArchivedChannels(
  channels: readonly ChannelRecord[],
  now: number = Date.now()
): ArchivedGroup[] {
  const nowDate = new Date(now);
  const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const yesterdayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 1).getTime();
  const weekStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 6).getTime();

  const timestampOf = (channel: ChannelRecord): number => {
    const ts = Date.parse(archiveTimestamp(channel));
    return Number.isFinite(ts) ? ts : 0;
  };

  const buckets: Record<ArchivedGroupKey, ChannelRecord[]> = {
    today: [],
    yesterday: [],
    week: [],
    earlier: [],
  };

  const sorted = [...channels].sort((a, b) => timestampOf(b) - timestampOf(a));
  for (const channel of sorted) {
    const ts = timestampOf(channel);
    if (ts >= todayStart) buckets.today.push(channel);
    else if (ts >= yesterdayStart) buckets.yesterday.push(channel);
    else if (ts >= weekStart) buckets.week.push(channel);
    else buckets.earlier.push(channel);
  }

  const order: ArchivedGroupKey[] = ["today", "yesterday", "week", "earlier"];
  return order
    .filter((key) => buckets[key].length > 0)
    .map((key) => ({ key, label: archivedGroupLabel(key), rows: buckets[key] }));
}
