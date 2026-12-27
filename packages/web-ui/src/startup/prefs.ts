import { useCallback, useSyncExternalStore } from "react";
import {
  DEFAULT_STARTUP_ANIMATION_PREFERENCES,
  cloneDefaultStartupAnimationPreferences,
  normalizeStartupAnimationPreferences,
  type DesktopBootContext,
  type StartupAnimationPreferences,
  type StartupAnimationPreferencesPatch,
  type StartupAnimationTheme,
} from "@haoagent/shared";

declare global {
  interface Window {
    readonly __HAOAGENT_BOOT__?: DesktopBootContext;
  }
}

export const STARTUP_PREFS_STORAGE_KEY = "haoagent:startupAnimation";
export const STARTUP_SESSION_SHOWN_KEY = "haoagent:bootShownSession";
export const STARTUP_DAILY_SHOWN_KEY = "haoagent:bootShownDay";

export function getLocalDayKey(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function resolveStartupTheme(
  theme: StartupAnimationTheme,
  prefersDark?: boolean
): "light" | "dark" {
  if (theme === "dark") return "dark";
  if (theme === "light") return "light";
  if (typeof prefersDark === "boolean") return prefersDark ? "dark" : "light";
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

export function getStartupBackdropColors(resolvedTheme: "light" | "dark"): {
  backgroundColor: string;
  symbolColor: string;
} {
  return resolvedTheme === "dark"
    ? { backgroundColor: "#141413", symbolColor: "#faf9f5" }
    : { backgroundColor: "#faf9f5", symbolColor: "#161616" };
}

function isSameStartupPrefs(
  a: StartupAnimationPreferences,
  b: StartupAnimationPreferences
): boolean {
  return (
    a.enabled === b.enabled &&
    a.frequency === b.frequency &&
    a.style === b.style &&
    a.theme === b.theme &&
    a.speed === b.speed &&
    a.waitForRuntimes === b.waitForRuntimes &&
    a.allowSkip === b.allowSkip &&
    a.sound === b.sound
  );
}

let cachedPrefs: StartupAnimationPreferences | null = null;
let cachedRaw: string | null | undefined = undefined;
let lastSyncedDesktopSerialized: string | null = null;
let memoryOnly = false;
let storageBound = false;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key !== null && event.key !== STARTUP_PREFS_STORAGE_KEY) return;
  memoryOnly = false;
  cachedRaw = undefined;
  readStartupPrefs();
  notifyListeners();
}

function ensureStorageListener(): void {
  if (storageBound) return;
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("storage", handleStorageEvent);
    storageBound = true;
  }
}

export function readStartupPrefs(): StartupAnimationPreferences {
  if (!memoryOnly) {
    try {
      const storage = typeof window !== "undefined" ? window.localStorage : undefined;
      if (storage && typeof storage.getItem === "function") {
        const raw = storage.getItem(STARTUP_PREFS_STORAGE_KEY);
        if (cachedPrefs !== null && raw === cachedRaw) {
          return cachedPrefs;
        }
        if (raw !== null) {
          const parsed = normalizeStartupAnimationPreferences(JSON.parse(raw));
          cachedRaw = raw;
          if (cachedPrefs && isSameStartupPrefs(cachedPrefs, parsed)) {
            return cachedPrefs;
          }
          cachedPrefs = parsed;
          return cachedPrefs;
        }
        cachedRaw = null;
      }
    } catch {
      // Fall back to desktop boot snapshot or defaults
    }
  }
  if (!cachedPrefs) {
    const bootInitial =
      typeof window !== "undefined" ? window.__HAOAGENT_BOOT__?.initialPrefs : undefined;
    cachedPrefs = bootInitial
      ? normalizeStartupAnimationPreferences(bootInitial)
      : cloneDefaultStartupAnimationPreferences();
  }
  return cachedPrefs;
}

function persistStartupPrefsInternal(
  next: StartupAnimationPreferences,
  options?: { syncDesktop?: boolean }
): StartupAnimationPreferences {
  const prev = readStartupPrefs();
  const normalized = normalizeStartupAnimationPreferences(next);
  const changed = !isSameStartupPrefs(prev, normalized);
  if (changed || cachedPrefs === null) {
    cachedPrefs = normalized;
  }
  const serialized = JSON.stringify(normalized);
  try {
    const storage = typeof window !== "undefined" ? window.localStorage : undefined;
    if (storage && typeof storage.setItem === "function") {
      storage.setItem(STARTUP_PREFS_STORAGE_KEY, serialized);
      cachedRaw = serialized;
      memoryOnly = false;
    } else {
      memoryOnly = true;
    }
  } catch {
    memoryOnly = true;
  }
  if (options?.syncDesktop !== false && typeof window !== "undefined") {
    const boot = window.__HAOAGENT_BOOT__;
    if (boot?.syncPrefs) {
      if (lastSyncedDesktopSerialized === null && boot.initialPrefs) {
        lastSyncedDesktopSerialized = JSON.stringify(
          normalizeStartupAnimationPreferences(boot.initialPrefs)
        );
      }
      if (serialized !== lastSyncedDesktopSerialized) {
        lastSyncedDesktopSerialized = serialized;
        void boot.syncPrefs(normalized)?.catch(() => {
          if (lastSyncedDesktopSerialized === serialized) {
            lastSyncedDesktopSerialized = null;
          }
        });
      }
    }
  }
  if (changed) {
    notifyListeners();
  }
  return cachedPrefs ?? normalized;
}

export function writeStartupPrefs(
  patch: StartupAnimationPreferencesPatch
): StartupAnimationPreferences {
  const prev = readStartupPrefs();
  return persistStartupPrefsInternal({ ...prev, ...patch });
}

export function replaceStartupPrefs(
  next: StartupAnimationPreferences
): StartupAnimationPreferences {
  return persistStartupPrefsInternal(next);
}

/** Authoritative backfill when SQLite systemInfo.settings.startupAnimation arrives. */
export function syncStartupPrefsFromServer(
  raw: StartupAnimationPreferences | undefined
): StartupAnimationPreferences {
  const normalized = normalizeStartupAnimationPreferences(raw);
  return persistStartupPrefsInternal(normalized, { syncDesktop: true });
}

export function subscribeStartupPrefs(cb: () => void): () => void {
  ensureStorageListener();
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function useStartupPrefs(): [
  StartupAnimationPreferences,
  (patch: StartupAnimationPreferencesPatch) => StartupAnimationPreferences,
] {
  const prefs = useSyncExternalStore(
    subscribeStartupPrefs,
    readStartupPrefs,
    () => DEFAULT_STARTUP_ANIMATION_PREFERENCES
  );
  const update = useCallback((patch: StartupAnimationPreferencesPatch) => {
    return writeStartupPrefs(patch);
  }, []);
  return [prefs, update];
}

export interface StartupDecisionInput {
  boot?: Pick<DesktopBootContext, "isChildWindow" | "plan" | "initialPrefs">;
  sessionWindow?: { channelId?: string };
  prefs?: StartupAnimationPreferences;
  sessionStorageRef?: Pick<Storage, "getItem"> | null;
  localStorageRef?: Pick<Storage, "getItem"> | null;
  now?: Date;
}

/**
 * Evaluates once during page initialization whether the startup overlay should play.
 * CRITICAL: main desktop window ALSO exposes window.__HAOAGENT_WINDOW__ (with empty channelId).
 * Only isChildWindow === true or a non-empty channelId marks a detached session window.
 */
export function shouldPlayStartupAnimation(input?: StartupDecisionInput): boolean {
  const boot =
    input && "boot" in input
      ? input.boot
      : typeof window !== "undefined"
        ? window.__HAOAGENT_BOOT__
        : undefined;
  const sessionWin =
    input && "sessionWindow" in input
      ? input.sessionWindow
      : typeof window !== "undefined"
        ? window.__HAOAGENT_WINDOW__
        : undefined;

  if (boot?.isChildWindow === true || Boolean(sessionWin?.channelId)) {
    return false;
  }

  if (boot) {
    if (boot.initialPrefs?.enabled === false) return false;
    return boot.plan === "play";
  }

  const prefs = input?.prefs ?? readStartupPrefs();
  if (!prefs.enabled) return false;

  if (prefs.frequency === "every-load") {
    return true;
  }

  if (prefs.frequency === "daily") {
    try {
      const ls =
        input && "localStorageRef" in input
          ? input.localStorageRef
          : typeof window !== "undefined"
            ? window.localStorage
            : null;
      return ls?.getItem(STARTUP_DAILY_SHOWN_KEY) !== getLocalDayKey(input?.now);
    } catch {
      return true;
    }
  }

  // cold-start in browser mode: once per tab session
  try {
    const ss =
      input && "sessionStorageRef" in input
        ? input.sessionStorageRef
        : typeof window !== "undefined"
          ? window.sessionStorage
          : null;
    return ss?.getItem(STARTUP_SESSION_SHOWN_KEY) !== "1";
  } catch {
    return true;
  }
}

export function markStartupAnimationShown(now = new Date()): void {
  if (typeof window === "undefined") return;
  try {
    window.__HAOAGENT_BOOT__?.markShown();
  } catch {
    // ignore IPC errors
  }
  try {
    window.sessionStorage?.setItem(STARTUP_SESSION_SHOWN_KEY, "1");
  } catch {
    // ignore storage errors
  }
  try {
    window.localStorage?.setItem(STARTUP_DAILY_SHOWN_KEY, getLocalDayKey(now));
  } catch {
    // ignore storage errors
  }
}

export function clearBootPendingAttribute(): void {
  if (typeof document === "undefined") return;
  document.documentElement.removeAttribute("data-hao-boot-pending");
}

export function _resetStartupPrefsCacheForTest(): void {
  cachedPrefs = null;
  cachedRaw = undefined;
  lastSyncedDesktopSerialized = null;
  memoryOnly = false;
}
