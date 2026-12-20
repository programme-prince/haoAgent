import type { ComposerSuggestion } from "@haoagent/shared";

/**
 * 下一步建议的反馈闭环：记录每条建议被采纳 / 被忽略的次数。
 * 长期只被忽略、从未被采纳的建议会被自动下线——这是防止功能退化成"鸡肋"的关键，
 * 比再加一条规则更有用。
 */

export const COMPOSER_FEEDBACK_STORAGE_KEY = "haoagent:composerFeedback";

/** 忽略这么多次且一次都没采纳，就不再展示。 */
export const DISMISS_THRESHOLD = 2;
const MAX_TRACKED = 200;
const MAX_KEY_LENGTH = 200;

export interface FeedbackEntry {
  accepted: number;
  dismissed: number;
  /** 最近一次出现的时间戳，用于淘汰最久未用的条目。 */
  lastSeen: number;
}

export type FeedbackMap = Record<string, FeedbackEntry>;

function keyOf(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, MAX_KEY_LENGTH);
}

export function parseFeedback(raw: string | null): FeedbackMap {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: FeedbackMap = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!key || key.length > MAX_KEY_LENGTH || !value || typeof value !== "object") continue;
      const entry = value as Partial<FeedbackEntry>;
      const accepted = Number.isFinite(entry.accepted) ? Math.max(0, Math.floor(entry.accepted as number)) : 0;
      const dismissed = Number.isFinite(entry.dismissed) ? Math.max(0, Math.floor(entry.dismissed as number)) : 0;
      const lastSeen = Number.isFinite(entry.lastSeen) ? (entry.lastSeen as number) : 0;
      out[key] = { accepted, dismissed, lastSeen };
    }
    return out;
  } catch {
    return {};
  }
}

/** 超出容量时淘汰最久未出现的条目，避免 localStorage 无限增长。 */
export function pruneFeedback(map: FeedbackMap, max = MAX_TRACKED): FeedbackMap {
  const entries = Object.entries(map);
  if (entries.length <= max) return map;
  entries.sort((a, b) => b[1].lastSeen - a[1].lastSeen);
  return Object.fromEntries(entries.slice(0, max));
}

export function applyFeedback(map: FeedbackMap, text: string, outcome: "accepted" | "dismissed", now = Date.now()): FeedbackMap {
  const key = keyOf(text);
  if (!key) return map;
  const prev = map[key] ?? { accepted: 0, dismissed: 0, lastSeen: 0 };
  const next: FeedbackMap = {
    ...map,
    [key]: {
      accepted: prev.accepted + (outcome === "accepted" ? 1 : 0),
      dismissed: prev.dismissed + (outcome === "dismissed" ? 1 : 0),
      lastSeen: now,
    },
  };
  return pruneFeedback(next);
}

export function isSuppressed(map: FeedbackMap, text: string): boolean {
  const entry = map[keyOf(text)];
  return Boolean(entry && entry.dismissed >= DISMISS_THRESHOLD && entry.accepted === 0);
}

export function filterSuggestions(map: FeedbackMap, suggestions: readonly ComposerSuggestion[]): ComposerSuggestion[] {
  return suggestions.filter((item) => !isSuppressed(map, item.text));
}

export function readFeedback(): FeedbackMap {
  try {
    return parseFeedback(typeof window !== "undefined" ? window.localStorage.getItem(COMPOSER_FEEDBACK_STORAGE_KEY) : null);
  } catch {
    return {};
  }
}

export function recordFeedback(texts: readonly string[], outcome: "accepted" | "dismissed"): FeedbackMap {
  let next = readFeedback();
  for (const text of texts) next = applyFeedback(next, text, outcome);
  try {
    window.localStorage.setItem(COMPOSER_FEEDBACK_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 存不下就只在本次会话内生效，不影响主流程。
  }
  return next;
}
