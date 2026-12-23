import { useCallback, useSyncExternalStore } from "react";

/**
 * User-selectable UI language preference stored in localStorage.
 *
 * Mirrors `theme-accent.ts`: pure client rendering preference (never sent to
 * daemon AppSettings), synced across windows via the `storage` event.
 */

export const LOCALE_STORAGE_KEY = "haoagent:locale";

export const LANGUAGE_PREF_VALUES = ["system", "zh-CN", "en-US"] as const;
export type LanguagePref = (typeof LANGUAGE_PREF_VALUES)[number];
export type ResolvedLocale = "zh-CN" | "en-US";

export const DEFAULT_LANGUAGE_PREF: LanguagePref = "system";

export function sanitizeLanguagePref(raw: unknown): LanguagePref {
  if (raw === "zh-CN" || raw === "en-US" || raw === "system") {
    return raw;
  }
  return DEFAULT_LANGUAGE_PREF;
}

export function resolveLocale(pref: LanguagePref, navigatorLanguage?: string): ResolvedLocale {
  if (pref === "zh-CN" || pref === "en-US") return pref;
  try {
    const lang =
      navigatorLanguage ??
      (typeof navigator !== "undefined" ? navigator.language : "");
    if (typeof lang === "string" && lang.trim().toLowerCase().startsWith("zh")) {
      return "zh-CN";
    }
    if (typeof lang === "string" && lang.trim().length > 0) {
      return "en-US";
    }
  } catch {
    // Fall back to Simplified Chinese when navigator.language is unavailable.
  }
  return "zh-CN";
}

export function applyLocaleToDocument(locale: ResolvedLocale, doc?: Document): void {
  const targetDoc = doc ?? (typeof document !== "undefined" ? document : undefined);
  const root = targetDoc?.documentElement;
  if (!root) return;
  root.lang = locale;
}

let cachedPref: LanguagePref | null = null;
let cachedRaw: string | null | undefined = undefined;
let memoryOnly = false;

const listeners = new Set<() => void>();
let storageBound = false;

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key !== null && event.key !== LOCALE_STORAGE_KEY) return;
  memoryOnly = false;
  cachedRaw = undefined;
  const next = readLanguagePref();
  applyLocaleToDocument(resolveLocale(next));
  notifyListeners();
}

function ensureStorageListener(): void {
  if (storageBound) return;
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("storage", handleStorageEvent);
    storageBound = true;
  }
}

export function readLanguagePref(): LanguagePref {
  if (!memoryOnly) {
    try {
      const storage = typeof window !== "undefined" ? window.localStorage : undefined;
      if (storage && typeof storage.getItem === "function") {
        const raw = storage.getItem(LOCALE_STORAGE_KEY);
        if (cachedPref !== null && raw === cachedRaw) {
          return cachedPref;
        }
        const next = raw !== null ? sanitizeLanguagePref(raw) : DEFAULT_LANGUAGE_PREF;
        cachedRaw = raw;
        cachedPref = next;
        return cachedPref;
      }
    } catch {
      // Fall back to in-memory cache.
    }
  }
  if (!cachedPref) {
    cachedPref = DEFAULT_LANGUAGE_PREF;
  }
  return cachedPref;
}

export function writeLanguagePref(nextInput: LanguagePref): LanguagePref {
  const prev = readLanguagePref();
  const next = sanitizeLanguagePref(nextInput);
  const changed = prev !== next;
  cachedPref = next;
  try {
    const storage = typeof window !== "undefined" ? window.localStorage : undefined;
    if (storage && typeof storage.setItem === "function") {
      if (next === DEFAULT_LANGUAGE_PREF) {
        storage.removeItem(LOCALE_STORAGE_KEY);
        cachedRaw = null;
      } else {
        storage.setItem(LOCALE_STORAGE_KEY, next);
        cachedRaw = next;
      }
      memoryOnly = false;
    } else {
      memoryOnly = true;
    }
  } catch {
    memoryOnly = true;
  }
  applyLocaleToDocument(resolveLocale(next));
  if (changed) {
    notifyListeners();
  }
  return next;
}

export function subscribeLanguagePref(cb: () => void): () => void {
  ensureStorageListener();
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function initLanguagePref(doc?: Document): ResolvedLocale {
  ensureStorageListener();
  const resolved = resolveLocale(readLanguagePref());
  applyLocaleToDocument(resolved, doc);
  return resolved;
}

export function useLanguagePref(): {
  pref: LanguagePref;
  locale: ResolvedLocale;
  setPref: (next: LanguagePref) => void;
} {
  const pref = useSyncExternalStore(
    subscribeLanguagePref,
    readLanguagePref,
    () => DEFAULT_LANGUAGE_PREF
  );
  const locale = resolveLocale(pref);
  const setPref = useCallback((next: LanguagePref) => {
    writeLanguagePref(next);
  }, []);
  return { pref, locale, setPref };
}

export function useLocale(): ResolvedLocale {
  const pref = useSyncExternalStore(
    subscribeLanguagePref,
    readLanguagePref,
    () => DEFAULT_LANGUAGE_PREF
  );
  return resolveLocale(pref);
}

export function _resetLanguagePrefCacheForTest(): void {
  cachedPref = null;
  cachedRaw = undefined;
  memoryOnly = false;
  listeners.clear();
}
