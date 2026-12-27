export interface SuggestionSelection {
  selected: readonly string[];
  /** Suggestions accepted at least once in this batch, including later deselections. */
  picked: readonly string[];
}

export const EMPTY_SUGGESTION_SELECTION: SuggestionSelection = { selected: [], picked: [] };

export function toggleSuggestedText(draft: string, selection: SuggestionSelection, text: string) {
  if (selection.selected.includes(text)) {
    const selected = selection.selected.filter((item) => item !== text);
    return {
      selection: { ...selection, selected },
      draft: draft === selection.selected.join("\n") ? selected.join("\n") : draft,
    };
  }

  const picked = selection.picked.includes(text) ? selection.picked : [...selection.picked, text];
  const next = { selected: [...selection.selected, text], picked };
  if (!draft.trim()) return { selection: next, draft: text };
  // A prior deselection may have kept this text in a manually edited draft.
  if (`\n${draft}\n`.includes(`\n${text}\n`)) return { selection: next, draft };
  const separator = draft.endsWith("\n") ? "" : "\n";
  return { selection: next, draft: draft + separator + text };
}
