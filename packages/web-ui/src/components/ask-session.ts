import { unwrapInlineAnswer } from "@haoagent/shared";

export interface AskDialogState {
  messageId: string;
  selectedText: string;
  prefixContext: string;
  suffixContext: string;
  rect: { top: number; bottom: number; left: number; width: number };
}

export interface PersistedAskSession {
  id?: string;
  dialog: AskDialogState;
  answerReply: string | null;
  lastAskedInstruction: string;
  instruction: string;
  compact?: boolean;
  updatedAt?: number;
}

export interface PersistedAskHistory {
  items: PersistedAskSession[];
  compact: boolean;
}

const prefix = "haoagent:ask-popover:";
const MAX_HISTORY_ITEMS = 20;

export function createAskSessionId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `ask_${crypto.randomUUID()}`;
  }
  return `ask_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeSessionItem(raw: unknown): PersistedAskSession | null {
  if (!raw || typeof raw !== "object") return null;
  const parsed = raw as Partial<PersistedAskSession>;
  const { id, dialog, answerReply, lastAskedInstruction, instruction, compact, updatedAt } = parsed;
  if (
    !dialog ||
    typeof dialog.messageId !== "string" ||
    typeof dialog.selectedText !== "string" ||
    typeof dialog.prefixContext !== "string" ||
    typeof dialog.suffixContext !== "string" ||
    !dialog.rect ||
    typeof dialog.rect.top !== "number" ||
    typeof dialog.rect.left !== "number"
  ) {
    return null;
  }
  const normalized: PersistedAskSession = {
    dialog,
    answerReply: typeof answerReply === "string" ? unwrapInlineAnswer(answerReply) ?? answerReply : null,
    lastAskedInstruction: typeof lastAskedInstruction === "string" ? lastAskedInstruction : "",
    instruction: typeof instruction === "string" ? instruction : "",
    compact: compact === true,
  };
  if (typeof id === "string" && id) normalized.id = id;
  if (typeof updatedAt === "number" && Number.isFinite(updatedAt)) normalized.updatedAt = updatedAt;
  return normalized;
}

// A refresh keeps the old window's sessionStorage. Migrate even the tabs that
// aren't active, and never replace a newer answer saved by another window.
export function migrateAskSessions() {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (!key?.startsWith(prefix)) continue;
      const raw = sessionStorage.getItem(key);
      if (raw && localStorage.getItem(key) === null) localStorage.setItem(key, raw);
      sessionStorage.removeItem(key);
    }
  } catch { /* Keep legacy entries available if persistent storage is unavailable. */ }
}

export function loadAskHistory(channelId: string, createdAt: string): PersistedAskHistory {
  const key = prefix + channelId;
  let raw: string | null = null;
  try { raw = localStorage.getItem(key); } catch { /* Fall back to this window. */ }
  try {
    raw ??= sessionStorage.getItem(key);
    if (!raw) return { items: [], compact: false };
    const parsed = JSON.parse(raw) as Partial<PersistedAskSession> & {
      channelCreatedAt?: string;
      items?: unknown[];
      compact?: boolean;
    };
    // A deleted and recreated Bot can have the same default channel id.
    if (parsed.channelCreatedAt && parsed.channelCreatedAt !== createdAt) {
      return { items: [], compact: false };
    }
    if (Array.isArray(parsed.items)) {
      const items = parsed.items
        .map((item) => normalizeSessionItem(item))
        .filter((item): item is PersistedAskSession => item !== null)
        .map((item, idx) => ({
          ...item,
          id: item.id || `legacy_${idx}`,
        }))
        .slice(0, MAX_HISTORY_ITEMS);
      return { items, compact: parsed.compact === true };
    }
    const single = normalizeSessionItem(parsed);
    if (!single) return { items: [], compact: false };
    return {
      items: [{ ...single, id: single.id || "legacy_0" }],
      compact: single.compact === true,
    };
  } catch {
    return { items: [], compact: false };
  }
}

export function saveAskHistory(
  channelId: string,
  createdAt: string,
  history: PersistedAskHistory
): boolean {
  const trimmed = history.items.slice(0, MAX_HISTORY_ITEMS);
  if (trimmed.length === 0) return clearAskSession(channelId);
  const key = prefix + channelId;
  const raw = JSON.stringify({
    items: trimmed,
    compact: history.compact === true,
    channelCreatedAt: createdAt,
  });
  try {
    localStorage.setItem(key, raw);
  } catch {
    try { sessionStorage.setItem(key, raw); } catch { /* React still retains the answer. */ }
    return false;
  }
  try { sessionStorage.removeItem(key); } catch { /* No legacy entry to clear. */ }
  return true;
}

export function upsertAskHistoryItem(
  items: PersistedAskSession[],
  session: PersistedAskSession
): PersistedAskSession[] {
  const id = session.id || createAskSessionId();
  const nextItem: PersistedAskSession = {
    ...session,
    id,
    updatedAt: session.updatedAt ?? Date.now(),
  };
  const rest = items.filter((item) => item.id !== id);
  return [nextItem, ...rest].slice(0, MAX_HISTORY_ITEMS);
}

export function removeAskHistoryItem(
  items: PersistedAskSession[],
  id: string
): PersistedAskSession[] {
  return items.filter((item) => item.id !== id);
}

export function loadAskSession(channelId: string, createdAt: string): PersistedAskSession | null {
  const history = loadAskHistory(channelId, createdAt);
  const first = history.items[0];
  if (!first) return null;
  const result: PersistedAskSession = {
    dialog: first.dialog,
    answerReply: first.answerReply,
    lastAskedInstruction: first.lastAskedInstruction,
    instruction: first.instruction,
    compact: history.compact || first.compact === true,
  };
  if (first.id && !first.id.startsWith("legacy_")) result.id = first.id;
  if (first.updatedAt !== undefined) result.updatedAt = first.updatedAt;
  return result;
}

export function clearAskSession(channelId: string) {
  const key = prefix + channelId;
  try { sessionStorage.removeItem(key); } catch { /* Legacy storage may be disabled. */ }
  try { localStorage.removeItem(key); } catch { return false; }
  return true;
}

export function saveAskSession(channelId: string, createdAt: string, session: PersistedAskSession | null) {
  if (!session) return clearAskSession(channelId);
  const key = prefix + channelId;
  const raw = JSON.stringify({ ...session, channelCreatedAt: createdAt });
  try {
    localStorage.setItem(key, raw);
  } catch {
    try { sessionStorage.setItem(key, raw); } catch { /* React still retains the answer. */ }
    return false;
  }
  try { sessionStorage.removeItem(key); } catch { /* No legacy entry to clear. */ }
  return true;
}
