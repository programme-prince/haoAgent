export const COMPOSER_COLLAPSED_STORAGE_KEY = "haoagent:composer-collapsed";

export function readComposerCollapsedPreference(browser?: { localStorage: Pick<Storage, "getItem"> }): boolean {
  try {
    return browser?.localStorage.getItem(COMPOSER_COLLAPSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeComposerCollapsedPreference(
  collapsed: boolean,
  browser?: { localStorage: Pick<Storage, "setItem"> },
): void {
  try {
    browser?.localStorage.setItem(COMPOSER_COLLAPSED_STORAGE_KEY, collapsed ? "1" : "0");
  } catch {
    // Storage can be unavailable in private windows or embedded webviews.
  }
}

export function summarizeComposerDraft(draft: string, maxLength = 120): string {
  const firstLine = draft.trim().split(/\r?\n/, 1)[0].replace(/\s+/g, " ");
  const characters = Array.from(firstLine);
  if (characters.length <= maxLength) return firstLine;
  return `${characters.slice(0, maxLength - 1).join("").trimEnd()}…`;
}
