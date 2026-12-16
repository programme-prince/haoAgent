const storageKey = "haoagent:terminal:favorites";

export const isCommandText = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 4096 && !!value.trim() && !/[\x00-\x1f\x7f]/.test(value);

export function loadFavorites(): string[] {
  try {
    const data = JSON.parse(localStorage.getItem(storageKey) || "[]");
    return Array.isArray(data) ? data.filter(isCommandText) : [];
  } catch {
    return [];
  }
}

export function saveFavorites(commands: string[]): boolean {
  try {
    localStorage.setItem(storageKey, JSON.stringify(commands));
    return true;
  } catch {
    return false;
  }
}

export function addFavorite(command: string): { ok: boolean; added: boolean } {
  if (!isCommandText(command)) return { ok: false, added: false };
  const current = loadFavorites();
  if (current.includes(command)) return { ok: true, added: false };
  if (!saveFavorites([...current, command])) return { ok: false, added: false };
  return { ok: true, added: true };
}

export { storageKey as favoritesStorageKey };
