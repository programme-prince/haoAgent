import type { MessageRecord } from "@haoagent/shared";

/**
 * Builds the recalled-message history for the composer (oldest → newest) from
 * the current channel's sent user messages. Empty messages and consecutive
 * duplicates are skipped so pressing ↑ always visibly changes the input.
 */
export function collectComposerHistory(messages: readonly MessageRecord[]): string[] {
  const history: string[] = [];
  let lastNormalized = "";
  for (const message of messages) {
    if (message.senderType !== "user") continue;
    if (!message.content.trim()) continue;
    const normalized = message.content.trim();
    if (normalized === lastNormalized) continue;
    lastNormalized = normalized;
    history.push(message.content);
  }
  return history;
}

export interface HistoryNavigationState {
  index: number; // -1 = editing current draft, otherwise index into history
  draft: string; // stashed draft to restore when moving past the newest entry
}

export type HistoryNavigationResult =
  | { handled: false }
  | {
      handled: true;
      nextIndex: number;
      nextText: string | null; // null = keep current content (at oldest entry)
      stashDraft?: string;
    };

/**
 * Pure navigation state machine for ↑/↓ input history.
 * `direction` is -1 for older (ArrowUp), +1 for newer (ArrowDown).
 * `currentText` is the markdown currently in the editor.
 */
export function navigateComposerHistory(params: {
  history: readonly string[];
  state: HistoryNavigationState;
  direction: -1 | 1;
  currentText: string;
}): HistoryNavigationResult {
  const { history, state, direction, currentText } = params;
  if (history.length === 0 && state.index < 0) return { handled: false };

  if (direction === -1) {
    if (state.index < 0) {
      const nextIndex = history.length - 1;
      if (nextIndex < 0) return { handled: false };
      return {
        handled: true,
        nextIndex,
        nextText: history[nextIndex],
        stashDraft: currentText,
      };
    }
    if (state.index === 0) {
      return { handled: true, nextIndex: 0, nextText: null };
    }
    const nextIndex = Math.min(state.index, history.length) - 1;
    return {
      handled: true,
      nextIndex,
      nextText: history[nextIndex] ?? null,
    };
  }

  // direction === +1 (newer)
  if (state.index < 0) return { handled: false };
  if (state.index < history.length - 1) {
    const nextIndex = state.index + 1;
    return {
      handled: true,
      nextIndex,
      nextText: history[nextIndex] ?? null,
    };
  }
  return {
    handled: true,
    nextIndex: -1,
    nextText: state.draft,
  };
}
