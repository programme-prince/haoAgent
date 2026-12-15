import { useCallback, useSyncExternalStore } from "react";

/**
 * User-tunable chat appearance preferences.
 *
 * These values are *runtime* overrides layered on top of the DESIGN.md typography
 * tokens; they are deliberately not part of `tokens.css`, because that file is
 * generated from DESIGN.md and validated by `pnpm design:check`.
 *
 * Font licensing note: the custom font field only ever writes a font *name* into
 * `font-family`. Nothing here loads, copies, converts or bundles a font file, so
 * no font redistribution license is required. Do not add `@font-face` rules or
 * ship font binaries for this feature.
 */

export const CHAT_APPEARANCE_STORAGE_KEY = "haoagent:chatAppearance";

/** The system UI stack, mirroring `DESIGN.md` → Typography → UI 字体栈. */
export const SYSTEM_UI_FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';

export const CHAT_READING_WIDTHS = ["comfortable", "wide", "full"] as const;
export type ChatReadingWidth = (typeof CHAT_READING_WIDTHS)[number];

export const CHAT_READING_WIDTH_VALUES: Record<ChatReadingWidth, string> = {
  comfortable: "760px",
  wide: "960px",
  full: "none",
};

/**
 * Curated font choices for the picker.
 *
 * Every entry is a font *name* that must already exist on the user's machine; the
 * app never ships or loads any of these files. See the licensing note at the top
 * of this module. `candidates` lists the names the same typeface ships under on
 * different platforms so availability detection can match any of them.
 */
export interface ChatFontChoice {
  /** The family name written into `font-family` when this choice is picked. */
  value: string;
  label: string;
  /** Platform-specific family names that count as "this font is installed". */
  candidates: readonly string[];
  /** Short hint shown under the label in the picker. */
  hint?: string;
}

export const CHAT_FONT_CHOICES: readonly ChatFontChoice[] = [
  {
    value: "",
    label: "系统默认",
    candidates: [],
    hint: "跟随操作系统 UI 字体",
  },
  {
    value: "Microsoft YaHei",
    label: "微软雅黑",
    candidates: ["Microsoft YaHei", "Microsoft YaHei UI"],
    hint: "Windows 中文界面默认字体",
  },
  {
    value: "PingFang SC",
    label: "苹方",
    candidates: ["PingFang SC", "PingFang HK", "PingFang TC"],
    hint: "macOS 中文界面默认字体",
  },
  {
    value: "Source Han Sans SC",
    label: "思源黑体",
    candidates: ["Source Han Sans SC", "Source Han Sans CN", "Noto Sans SC", "Noto Sans CJK SC"],
    hint: "开源字体，跨平台一致",
  },
  {
    value: "LXGW WenKai",
    label: "霞鹜文楷",
    candidates: ["LXGW WenKai", "LXGW WenKai GB", "霞鹜文楷"],
    hint: "开源楷体风格，需自行安装",
  },
  {
    value: "Microsoft JhengHei",
    label: "微软正黑体",
    candidates: ["Microsoft JhengHei", "Microsoft JhengHei UI"],
    hint: "Windows 繁体界面字体",
  },
  {
    value: "SimSun",
    label: "宋体",
    candidates: ["SimSun", "NSimSun"],
    hint: "经典衬线中文字体",
  },
  {
    value: "SimHei",
    label: "黑体",
    candidates: ["SimHei"],
    hint: "经典无衬线中文字体",
  },
  {
    value: "KaiTi",
    label: "楷体",
    candidates: ["KaiTi", "STKaiti", "Kaiti SC"],
    hint: "手写楷书风格",
  },
  {
    value: "Microsoft YaHei Light",
    label: "微软雅黑 Light",
    candidates: ["Microsoft YaHei Light", "Microsoft YaHei UI Light"],
    hint: "更细的雅黑字重",
  },
];

/**
 * Detect whether a font family is installed by measuring rendered text width
 * against the generic fallbacks. A family that resolves to a real font almost
 * never matches the metrics of all three generic families, while a missing one
 * always does. Returns false when canvas measurement is unavailable.
 */
export function isFontAvailable(family: string, doc?: Document): boolean {
  if (!family) return false;
  const owner = doc ?? (typeof document !== "undefined" ? document : undefined);
  if (!owner || typeof owner.createElement !== "function") return false;
  const canvas = owner.createElement("canvas");
  const ctx = canvas.getContext?.("2d");
  if (!ctx) return false;

  const probe = "mmmmmmmmmmlliWWQ@#中文字体测试";
  const size = 72;
  const fallbacks = ["monospace", "serif", "sans-serif"] as const;
  const baseline: Record<string, number> = {};
  for (const fallback of fallbacks) {
    ctx.font = `${size}px ${fallback}`;
    baseline[fallback] = ctx.measureText(probe).width;
  }
  const quoted = `"${normalizeFontName(family)}"`;
  return fallbacks.some(fallback => {
    ctx.font = `${size}px ${quoted}, ${fallback}`;
    return ctx.measureText(probe).width !== baseline[fallback];
  });
}

/** Resolve a choice to the first of its candidate names that is actually installed. */
export function resolveInstalledFamily(choice: ChatFontChoice, doc?: Document): string | null {
  if (choice.value === "") return null;
  for (const candidate of choice.candidates) {
    if (isFontAvailable(candidate, doc)) return candidate;
  }
  return null;
}

export const CHAT_FONT_SIZE_MIN = 11;
export const CHAT_FONT_SIZE_MAX = 20;
export const CHAT_CODE_FONT_SIZE_MIN = 10;
export const CHAT_CODE_FONT_SIZE_MAX = 18;
export const CHAT_LINE_HEIGHT_MIN = 1.2;
export const CHAT_LINE_HEIGHT_MAX = 2;

export interface ChatAppearancePrefs {
  /** Custom font name; empty means "system default". */
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  readingWidth: ChatReadingWidth;
  codeFontSize: number;
}

/**
 * Defaults intentionally mirror the pre-existing hardcoded chat typography
 * (`.md-body` 13.5px/1.7, `.md-pre` 12.5px, `.chat-stream` 760px) so turning
 * this feature on does not change how the app already looks.
 */
export const DEFAULT_CHAT_APPEARANCE: ChatAppearancePrefs = {
  fontFamily: "",
  fontSize: 13.5,
  lineHeight: 1.7,
  readingWidth: "comfortable",
  codeFontSize: 12.5,
};

const MAX_FONT_NAME_LENGTH = 64;
// Strip characters that could break out of the quoted font name or smuggle in
// extra CSS declarations. The value is applied through `style.setProperty`, which
// is CSS-only, but keeping the value boring is still the safer default.
const UNSAFE_FONT_NAME_CHARS = /["'`;{}()<>\\/*\u0000-\u001f\u007f]/g;

export function normalizeFontName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(UNSAFE_FONT_NAME_CHARS, "").replace(/\s+/g, " ").trim().slice(0, MAX_FONT_NAME_LENGTH);
}

/** Compose the final `font-family` value: the custom name first, then the system stack. */
export function resolveUiFont(fontFamily: string): string {
  const name = normalizeFontName(fontFamily);
  return name ? `"${name}", ${SYSTEM_UI_FONT_STACK}` : SYSTEM_UI_FONT_STACK;
}

export function resolveReadingWidth(width: ChatReadingWidth): string {
  return CHAT_READING_WIDTH_VALUES[width] ?? CHAT_READING_WIDTH_VALUES.comfortable;
}

export const CHAT_READING_WIDTH_OPTIONS: ReadonlyArray<{ value: ChatReadingWidth; label: string }> = [
  { value: "comfortable", label: "舒适" },
  { value: "wide", label: "宽" },
  { value: "full", label: "全宽" },
];

export function isDefaultChatAppearance(prefs: ChatAppearancePrefs): boolean {
  return (
    prefs.fontFamily === DEFAULT_CHAT_APPEARANCE.fontFamily &&
    prefs.fontSize === DEFAULT_CHAT_APPEARANCE.fontSize &&
    prefs.lineHeight === DEFAULT_CHAT_APPEARANCE.lineHeight &&
    prefs.readingWidth === DEFAULT_CHAT_APPEARANCE.readingWidth &&
    prefs.codeFontSize === DEFAULT_CHAT_APPEARANCE.codeFontSize
  );
}

function clampNumber(value: unknown, min: number, max: number, fallback: number, step: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const stepped = Math.round(value / step) * step;
  const bounded = Math.min(max, Math.max(min, stepped));
  // Avoid 13.500000000000002-style drift from the rounding above.
  return Math.round(bounded * 100) / 100;
}

function isReadingWidth(value: unknown): value is ChatReadingWidth {
  return typeof value === "string" && (CHAT_READING_WIDTHS as readonly string[]).includes(value);
}

export function sanitizeChatAppearance(raw: unknown): ChatAppearancePrefs {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_CHAT_APPEARANCE };
  }
  const obj = raw as Record<string, unknown>;
  return {
    fontFamily: normalizeFontName(obj.fontFamily),
    fontSize: clampNumber(obj.fontSize, CHAT_FONT_SIZE_MIN, CHAT_FONT_SIZE_MAX, DEFAULT_CHAT_APPEARANCE.fontSize, 0.5),
    lineHeight: clampNumber(
      obj.lineHeight,
      CHAT_LINE_HEIGHT_MIN,
      CHAT_LINE_HEIGHT_MAX,
      DEFAULT_CHAT_APPEARANCE.lineHeight,
      0.05
    ),
    readingWidth: isReadingWidth(obj.readingWidth) ? obj.readingWidth : DEFAULT_CHAT_APPEARANCE.readingWidth,
    codeFontSize: clampNumber(
      obj.codeFontSize,
      CHAT_CODE_FONT_SIZE_MIN,
      CHAT_CODE_FONT_SIZE_MAX,
      DEFAULT_CHAT_APPEARANCE.codeFontSize,
      0.5
    ),
  };
}

function isSamePrefs(a: ChatAppearancePrefs, b: ChatAppearancePrefs): boolean {
  return (
    a.fontFamily === b.fontFamily &&
    a.fontSize === b.fontSize &&
    a.lineHeight === b.lineHeight &&
    a.readingWidth === b.readingWidth &&
    a.codeFontSize === b.codeFontSize
  );
}

function parsePrefs(raw: string): ChatAppearancePrefs {
  try {
    return sanitizeChatAppearance(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_CHAT_APPEARANCE };
  }
}

let cachedPrefs: ChatAppearancePrefs | null = null;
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
  if (event.key !== null && event.key !== CHAT_APPEARANCE_STORAGE_KEY) return;
  memoryOnly = false;
  cachedRaw = undefined;
  readChatAppearance();
  notifyPrefsListeners();
}

function ensureStorageListener(): void {
  if (storageBound) return;
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("storage", handleStorageEvent);
    storageBound = true;
  }
}

export function readChatAppearance(): ChatAppearancePrefs {
  if (!memoryOnly) {
    try {
      const storage = typeof window !== "undefined" ? window.localStorage : undefined;
      if (storage && typeof storage.getItem === "function") {
        const raw = storage.getItem(CHAT_APPEARANCE_STORAGE_KEY);
        if (cachedPrefs !== null && raw === cachedRaw) {
          return cachedPrefs;
        }
        const next = raw !== null ? parsePrefs(raw) : { ...DEFAULT_CHAT_APPEARANCE };
        cachedRaw = raw;
        if (cachedPrefs && isSamePrefs(cachedPrefs, next)) {
          return cachedPrefs;
        }
        cachedPrefs = next;
        return cachedPrefs;
      }
    } catch {
      // Fall back to the in-memory value.
    }
  }
  if (!cachedPrefs) {
    cachedPrefs = { ...DEFAULT_CHAT_APPEARANCE };
  }
  return cachedPrefs;
}

export function writeChatAppearance(patch: Partial<ChatAppearancePrefs>): ChatAppearancePrefs {
  const prev = readChatAppearance();
  const next = sanitizeChatAppearance({ ...prev, ...patch });
  const changed = !isSamePrefs(prev, next);
  if (changed) {
    cachedPrefs = next;
  }
  const serialized = JSON.stringify(next);
  try {
    const storage = typeof window !== "undefined" ? window.localStorage : undefined;
    if (storage && typeof storage.setItem === "function") {
      storage.setItem(CHAT_APPEARANCE_STORAGE_KEY, serialized);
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

export function resetChatAppearance(): ChatAppearancePrefs {
  return writeChatAppearance({ ...DEFAULT_CHAT_APPEARANCE });
}

export function subscribeChatAppearance(cb: () => void): () => void {
  ensureStorageListener();
  prefsListeners.add(cb);
  return () => {
    prefsListeners.delete(cb);
  };
}

export function useChatAppearance(): {
  prefs: ChatAppearancePrefs;
  update: (patch: Partial<ChatAppearancePrefs>) => void;
  reset: () => void;
} {
  const prefs = useSyncExternalStore(subscribeChatAppearance, readChatAppearance, () => DEFAULT_CHAT_APPEARANCE);
  const update = useCallback((patch: Partial<ChatAppearancePrefs>) => {
    writeChatAppearance(patch);
  }, []);
  const reset = useCallback(() => {
    resetChatAppearance();
  }, []);
  return { prefs, update, reset };
}

/** Inline custom properties applied to the app shell so every consumer picks them up. */
export function chatAppearanceStyle(prefs: ChatAppearancePrefs): Record<string, string> {
  return {
    "--chat-ui-font": resolveUiFont(prefs.fontFamily),
    "--chat-font-size": `${prefs.fontSize}px`,
    "--chat-line-height": String(prefs.lineHeight),
    "--chat-code-font-size": `${prefs.codeFontSize}px`,
    "--chat-reading-width": resolveReadingWidth(prefs.readingWidth),
  };
}

export function _resetChatAppearanceCacheForTest(): void {
  cachedPrefs = null;
  cachedRaw = undefined;
  memoryOnly = false;
}
