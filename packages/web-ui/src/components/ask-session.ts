import { unwrapInlineAnswer } from "@haoagent/shared";

export interface AskDialogState {
  messageId: string;
  selectedText: string;
  prefixContext: string;
  suffixContext: string;
  rect: { top: number; bottom: number; left: number; width: number };
}

export interface PersistedAskSession {
  dialog: AskDialogState;
  answerReply: string | null;
  lastAskedInstruction: string;
  instruction: string;
  compact?: boolean;
}

const prefix = "haoagent:ask-popover:";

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

export function loadAskSession(channelId: string, createdAt: string): PersistedAskSession | null {
  const key = prefix + channelId;
  let raw: string | null = null;
  try { raw = localStorage.getItem(key); } catch { /* Fall back to this window. */ }
  try {
    raw ??= sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedAskSession> & { channelCreatedAt?: string };
    // A deleted and recreated Bot can have the same default channel id.
    if (parsed.channelCreatedAt && parsed.channelCreatedAt !== createdAt) return null;
    const { dialog, answerReply, lastAskedInstruction, instruction, compact } = parsed;
    if (!dialog || typeof dialog.messageId !== "string" || typeof dialog.selectedText !== "string" ||
        typeof dialog.prefixContext !== "string" || typeof dialog.suffixContext !== "string" ||
        !dialog.rect || typeof dialog.rect.top !== "number" || typeof dialog.rect.left !== "number") return null;
    return {
      dialog,
      answerReply: typeof answerReply === "string" ? unwrapInlineAnswer(answerReply) ?? answerReply : null,
      lastAskedInstruction: typeof lastAskedInstruction === "string" ? lastAskedInstruction : "",
      instruction: typeof instruction === "string" ? instruction : "",
      compact: compact === true,
    };
  } catch { return null; }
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
