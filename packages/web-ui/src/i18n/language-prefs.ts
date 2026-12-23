import { useCallback, useSyncExternalStore } from "react";

/**
 * User-selectable UI language preference stored in localStorage for instant
 * flicker-free rendering, and synchronized to daemon `AppSettings.uiLocale`
 * (via registered sync handler + `X-HaoAgent-Locale` header) and Electron's
 * main process (via `__HAOAGENT_SET_LOCALE__`).
 */

declare global {
  interface Window {
    readonly __HAOAGENT_SET_LOCALE__?: (locale: LanguagePref) => Promise<unknown>;
  }
}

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
let syncHandler: ((pref: LanguagePref) => void) | null = null;

export function registerLocaleSyncHandler(handler: ((pref: LanguagePref) => void) | null): void {
  syncHandler = handler;
}

export function notifyDesktopLocale(pref: LanguagePref): void {
  try {
    const fn = typeof window !== "undefined" ? window.__HAOAGENT_SET_LOCALE__ : undefined;
    if (typeof fn === "function") {
      void fn(pref).catch(() => {
        // Ignore IPC failures in headless/browser mode.
      });
    }
  } catch {
    // Ignore missing desktop bridge.
  }
}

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
    notifyDesktopLocale(next);
    try {
      syncHandler?.(next);
    } catch {
      // Best-effort sync only.
    }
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
  syncHandler = null;
  listeners.clear();
}
