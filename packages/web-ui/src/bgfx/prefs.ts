import { useCallback, useSyncExternalStore } from "react";
import { normalizeBgText } from "./text.js";
import type {
  BgFxFileViewMode,
  BgFxIntensity,
  BgFxMode,
  BgFxPrefs,
  BgFxScope,
} from "./types.js";

export const BGFX_STORAGE_KEY = "haoagent:bgfx";

export const BGFX_MODES: readonly BgFxMode[] = [
  "code",
  "coins",
  "koi",
  "lollipops",
  "text",
  "hearts",
];

export const POND_MODES: readonly BgFxMode[] = [
  "code",
  "coins",
  "koi",
  "lollipops",
  "text",
];

export const DEFAULT_BGFX_PREFS: BgFxPrefs = {
  enabled: true,
  mode: "code",
  text: "",
  intensity: "soft",
  dimReadingColumn: true,
  scope: "workbench",
  fileViewMode: "sides",
};

export function isPondBgMode(mode: string): mode is Exclude<BgFxMode, "hearts"> {
  return (POND_MODES as readonly string[]).includes(mode);
}

function isBgFxMode(value: unknown): value is BgFxMode {
  return typeof value === "string" && (BGFX_MODES as readonly string[]).includes(value);
}

function isBgFxIntensity(value: unknown): value is BgFxIntensity {
  return value === "soft" || value === "normal";
}

function isBgFxScope(value: unknown): value is BgFxScope {
  return value === "chat" || value === "workbench";
}

function isBgFxFileViewMode(value: unknown): value is BgFxFileViewMode {
  return value === "off" || value === "sides" || value === "translucent";
}

function sanitizePrefs(raw: unknown): BgFxPrefs {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_BGFX_PREFS };
  }
  const obj = raw as Record<string, unknown>;
  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : DEFAULT_BGFX_PREFS.enabled,
    mode: isBgFxMode(obj.mode) ? obj.mode : DEFAULT_BGFX_PREFS.mode,
    text: typeof obj.text === "string" ? normalizeBgText(obj.text) : DEFAULT_BGFX_PREFS.text,
    intensity: isBgFxIntensity(obj.intensity) ? obj.intensity : DEFAULT_BGFX_PREFS.intensity,
    dimReadingColumn:
      typeof obj.dimReadingColumn === "boolean"
        ? obj.dimReadingColumn
        : DEFAULT_BGFX_PREFS.dimReadingColumn,
    scope: isBgFxScope(obj.scope) ? obj.scope : DEFAULT_BGFX_PREFS.scope,
    fileViewMode: isBgFxFileViewMode(obj.fileViewMode)
      ? obj.fileViewMode
      : DEFAULT_BGFX_PREFS.fileViewMode,
  };
}

function parseBgFxPrefs(raw: string): BgFxPrefs {
  try {
    return sanitizePrefs(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_BGFX_PREFS };
  }
}

function isSamePrefs(a: BgFxPrefs, b: BgFxPrefs): boolean {
  return (
    a.enabled === b.enabled &&
    a.mode === b.mode &&
    a.text === b.text &&
    a.intensity === b.intensity &&
    a.dimReadingColumn === b.dimReadingColumn &&
    a.scope === b.scope &&
    a.fileViewMode === b.fileViewMode
  );
}

let cachedPrefs: BgFxPrefs | null = null;
let cachedRaw: string | null | undefined = undefined;
let memoryOnly = false;

const prefsListeners = new Set<() => void>();
let storageBound = false;

function notifyPrefsListeners(): void {
  for (const listener of prefsListeners) {
    listener();
  }
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key !== null && event.key !== BGFX_STORAGE_KEY) return;
  memoryOnly = false;
  cachedRaw = undefined;
  readBgFxPrefs();
  notifyPrefsListeners();
}

function ensureStorageListener(): void {
  if (storageBound) return;
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("storage", handleStorageEvent);
    storageBound = true;
  }
}

export function readBgFxPrefs(): BgFxPrefs {
  if (!memoryOnly) {
    try {
      const storage = typeof window !== "undefined" ? window.localStorage : undefined;
      if (storage && typeof storage.getItem === "function") {
        const raw = storage.getItem(BGFX_STORAGE_KEY);
        if (cachedPrefs !== null && raw === cachedRaw) {
          return cachedPrefs;
        }
        const next = raw !== null ? parseBgFxPrefs(raw) : { ...DEFAULT_BGFX_PREFS };
        cachedRaw = raw;
        if (cachedPrefs && isSamePrefs(cachedPrefs, next)) {
          return cachedPrefs;
        }
        cachedPrefs = next;
        return cachedPrefs;
      }
    } catch {
      // Fall back to in-memory value
    }
  }
  if (!cachedPrefs) {
    cachedPrefs = { ...DEFAULT_BGFX_PREFS };
  }
  return cachedPrefs;
}

export function writeBgFxPrefs(patch: Partial<BgFxPrefs>): BgFxPrefs {
  const prev = readBgFxPrefs();
  const next = sanitizePrefs({ ...prev, ...patch });
  const changed = !isSamePrefs(prev, next);
  if (changed) {
    cachedPrefs = next;
  }
  const serialized = JSON.stringify(next);
  try {
    const storage = typeof window !== "undefined" ? window.localStorage : undefined;
    if (storage && typeof storage.setItem === "function") {
      storage.setItem(BGFX_STORAGE_KEY, serialized);
      cachedRaw = serialized;
      memoryOnly = false;
    } else {
      memoryOnly = true;
    }
  } catch {
    memoryOnly = true;
  }
  if (changed) {
    notifyPrefsListeners();
  }
  return cachedPrefs ?? next;
}

export function subscribeBgFxPrefs(cb: () => void): () => void {
  ensureStorageListener();
  prefsListeners.add(cb);
  return () => {
    prefsListeners.delete(cb);
  };
}

export function useBgFxPrefs(): [BgFxPrefs, (patch: Partial<BgFxPrefs>) => void] {
  const prefs = useSyncExternalStore(
    subscribeBgFxPrefs,
    readBgFxPrefs,
    () => DEFAULT_BGFX_PREFS,
  );
  const update = useCallback((patch: Partial<BgFxPrefs>) => {
    writeBgFxPrefs(patch);
  }, []);
  return [prefs, update];
}

const heartDanceListeners = new Set<() => void>();

export function triggerHeartDance(): void {
  for (const listener of heartDanceListeners) {
    listener();
  }
}

export function subscribeHeartDance(cb: () => void): () => void {
  heartDanceListeners.add(cb);
  return () => {
    heartDanceListeners.delete(cb);
  };
}

export function _resetBgFxPrefsCacheForTest(): void {
  cachedPrefs = null;
  cachedRaw = undefined;
  memoryOnly = false;
}
