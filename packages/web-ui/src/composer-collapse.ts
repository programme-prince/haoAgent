export const COMPOSER_COLLAPSED_STORAGE_KEY = "haoagent:composer-collapsed";

export function readComposerCollapsedPreference(storage?: Pick<Storage, "getItem"> | null): boolean {
  try {
    return storage?.getItem(COMPOSER_COLLAPSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeComposerCollapsedPreference(
  collapsed: boolean,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    storage?.setItem(COMPOSER_COLLAPSED_STORAGE_KEY, collapsed ? "1" : "0");
  } catch {
    // Storage can be unavailable in private windows or embedded webviews.
  }
}

export function summarizeComposerDraft(draft: string, maxLength = 120): string {
  const firstLine = draft.replace(/\s+/g, " ").trim();
  if (firstLine.length <= maxLength) return firstLine;
  return `${firstLine.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}
