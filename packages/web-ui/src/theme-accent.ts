import { useCallback, useSyncExternalStore } from "react";
import { tr } from "./i18n/tr.js";

/**
 * User-tunable runtime theme accent color preferences.
 *
 * Layered on top of the DESIGN.md / tokens.css terracotta defaults via inline
 * CSS custom properties on `document.documentElement` so portals, modals,
 * background effects (`bgfx`), and the Monaco editor all react immediately
 * without modifying the generated `tokens.css`.
 */

export const THEME_ACCENT_STORAGE_KEY = "haoagent:themeAccent";

export interface ThemeAccentPreset {
  id: ThemeAccentPresetId;
  label: string;
  color: string;
  hint: string;
}

export const THEME_ACCENT_PRESET_IDS = [
  "terracotta",
  "cobalt",
  "emerald",
  "violet",
  "rose",
  "amber",
  "teal",
  "slate",
] as const;

export type ThemeAccentPresetId = (typeof THEME_ACCENT_PRESET_IDS)[number];

/**
 * `label` / `hint` are lazy getters: this module body runs before `initI18n()`,
 * so resolving them eagerly would freeze the zh-CN text into the presets. Reading
 * them at render time keeps a language switch working.
 */
function accentPreset(id: ThemeAccentPresetId, color: string): ThemeAccentPreset {
  return {
    id,
    color,
    get label() {
      return tr(`common:settings.appearance.accent.presets.${id}`);
    },
    get hint() {
      return tr(`common:settings.appearance.accent.hints.${id}`);
    },
  };
}

export const THEME_ACCENT_PRESETS: readonly ThemeAccentPreset[] = [
  accentPreset("terracotta", "#d97757"),
  accentPreset("cobalt", "#2563eb"),
  accentPreset("emerald", "#059669"),
  accentPreset("violet", "#7c3aed"),
  accentPreset("rose", "#e11d48"),
  accentPreset("amber", "#d97706"),
  accentPreset("teal", "#0d9488"),
  accentPreset("slate", "#475569"),
];

export interface ThemeAccentPrefs {
  preset: ThemeAccentPresetId | "custom";
  /** Normalized lowercase 6-digit hex color, e.g. "#d97757". */
  color: string;
}

export const DEFAULT_THEME_ACCENT: ThemeAccentPrefs = {
  preset: "terracotta",
  color: "#d97757",
};

export interface ThemeAccentTokens {
  /** AA-compliant text, link, and primary button color (contrast >= 4.5:1 on white and off-white). */
  accent: string;
  /** Hover shade for primary buttons and interactive links. */
  accentHover: string;
  /** Soft light background tint for selected pills, active chips, and highlights. */
  accentSoft: string;
  /** Muted accent shade for collaboration timeline spine. */
  timelineSpine: string;
  /** Decorative fill color for switches, send button, dots, and brand tiles. */
  fill: string;
  /** Hover shade for decorative fills. */
  fillHover: string;
  /** Space/comma RGB triplet ("r, g, b") for translucent borders, rings, and washes. */
  fillRgb: string;
  /** Active wash color for highlighted interactive states. */
  fillActive: string;
  /** Accessible foreground icon/text color placed on top of `fill`. */
  onFill: string;
}

export const DEFAULT_TERRACOTTA_TOKENS: ThemeAccentTokens = {
  accent: "#b55233",
  accentHover: "#a8492b",
  accentSoft: "#f6ded7",
  timelineSpine: "#b87a62",
  fill: "#d97757",
  fillHover: "#c46343",
  fillRgb: "217, 119, 87",
  fillActive: "rgba(246, 136, 98, 0.26)",
  onFill: "#ffffff",
};

export const THEME_ACCENT_CSS_PROPS = [
  "--color-accent",
  "--color-accent-hover",
  "--color-accent-soft",
  "--color-timeline-spine",
  "--ct-terracotta",
  "--ct-terracotta-hover",
  "--ct-terracotta-active",
  "--ct-terracotta-tint",
  "--ct-terracotta-rgb",
  "--ct-on-terracotta",
] as const;

interface Rgb {
  r: number;
  g: number;
  b: number;
}

interface Hsl {
  h: number;
  s: number;
  l: number;
}

const WHITE_RGB: Rgb = { r: 255, g: 255, b: 255 };
const WARM_NEUTRAL_RGB: Rgb = { r: 196, g: 189, b: 187 };

const HEX_3 = /^#?([0-9a-f]{3})$/i;
const HEX_6 = /^#?([0-9a-f]{6})$/i;

export function normalizeHexColor(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match6 = HEX_6.exec(trimmed);
  if (match6) {
    return `#${match6[1].toLowerCase()}`;
  }
  const match3 = HEX_3.exec(trimmed);
  if (match3) {
    const [r, g, b] = match3[1].toLowerCase().split("");
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return null;
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function clampUnit(n: number): number {
  return Math.max(0, Math.min(1, n));
}

export function hexToRgb(hex: string): Rgb {
  const normalized = normalizeHexColor(hex) ?? DEFAULT_THEME_ACCENT.color;
  const int = parseInt(normalized.slice(1), 16);
  return {
    r: (int >> 16) & 255,
    g: (int >> 8) & 255,
    b: int & 255,
  };
}

export function rgbToHex(rgb: Rgb): string {
  const toHex = (v: number) => clampByte(v).toString(16).padStart(2, "0");
  return `#${toHex(rgb.r)}${toHex(rgb.g)}${toHex(rgb.b)}`;
}

function rgbToHsl(rgb: Rgb): Hsl {
  const r = rgb.r / 255;
  const g = rgb.g / 255;
  const b = rgb.b / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;

  if (max === min) {
    return { h: 0, s: 0, l };
  }
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  switch (max) {
    case r:
      h = (g - b) / d + (g < b ? 6 : 0);
      break;
    case g:
      h = (b - r) / d + 2;
      break;
    default:
      h = (r - g) / d + 4;
      break;
  }
  return { h: (h / 6) * 360, s, l };
}

function hslToRgb(hsl: Hsl): Rgb {
  const h = (((hsl.h % 360) + 360) % 360) / 360;
  const s = clampUnit(hsl.s);
  const l = clampUnit(hsl.l);

  if (s === 0) {
    const v = clampByte(l * 255);
    return { r: v, g: v, b: v };
  }

  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hueToChannel = (t: number) => {
    let x = t;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };

  return {
    r: clampByte(hueToChannel(h + 1 / 3) * 255),
    g: clampByte(hueToChannel(h) * 255),
    b: clampByte(hueToChannel(h - 1 / 3) * 255),
  };
}

function linearizeChannel(channel: number): number {
  const s = channel / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

export function relativeLuminance(rgb: Rgb): number {
  return (
    0.2126 * linearizeChannel(rgb.r) +
    0.7152 * linearizeChannel(rgb.g) +
    0.0722 * linearizeChannel(rgb.b)
  );
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

function mixRgb(a: Rgb, b: Rgb, weightA: number): Rgb {
  const w = clampUnit(weightA);
  return {
    r: clampByte(a.r * w + b.r * (1 - w)),
    g: clampByte(a.g * w + b.g * (1 - w)),
    b: clampByte(a.b * w + b.b * (1 - w)),
  };
}

/**
 * Darkens a color along its hue until it reaches at least `minContrast` against `#ffffff`.
 * Used for text/links/primary CTA backgrounds (`--color-accent`) so bright picks remain legible.
 */
function ensureContrastOnWhite(rgb: Rgb, minContrast: number): Rgb {
  if (contrastRatio(rgb, WHITE_RGB) >= minContrast) {
    return rgb;
  }
  const hsl = rgbToHsl(rgb);
  let low = 0;
  let high = hsl.l;
  let best = hslToRgb({ h: hsl.h, s: hsl.s, l: 0 });
  for (let i = 0; i < 20; i += 1) {
    const mid = (low + high) / 2;
    const candidate = hslToRgb({ h: hsl.h, s: hsl.s, l: mid });
    if (contrastRatio(candidate, WHITE_RGB) >= minContrast) {
      best = candidate;
      low = mid;
    } else {
      high = mid;
    }
  }
  return best;
}

function shiftLightness(rgb: Rgb, delta: number): Rgb {
  const hsl = rgbToHsl(rgb);
  const nextL = hsl.l < 0.14 && delta < 0 ? clampUnit(hsl.l + Math.abs(delta) * 1.4) : clampUnit(hsl.l + delta);
  return hslToRgb({ h: hsl.h, s: hsl.s, l: nextL });
}

export function deriveThemeAccentTokens(rawHex: string): ThemeAccentTokens {
  const normalized = normalizeHexColor(rawHex) ?? DEFAULT_THEME_ACCENT.color;
  if (normalized === DEFAULT_THEME_ACCENT.color) {
    return { ...DEFAULT_TERRACOTTA_TOKENS };
  }

  const baseRgb = hexToRgb(normalized);
  // Prevent near-pure-white picks from vanishing into white surfaces for switches/buttons.
  const fillRgb = contrastRatio(baseRgb, WHITE_RGB) < 1.35 ? ensureContrastOnWhite(baseRgb, 1.6) : baseRgb;
  const fillHoverRgb = shiftLightness(fillRgb, -0.075);

  // Target 4.8:1 on pure white so off-white `--color-on-primary` (#faf9f5) also clears WCAG AA 4.5:1.
  const accentRgb = ensureContrastOnWhite(baseRgb, 4.8);
  const accentHoverRgb = shiftLightness(accentRgb, -0.055);
  const accentSoftRgb = mixRgb(fillRgb, WHITE_RGB, 0.14);
  const timelineSpineRgb = mixRgb(accentRgb, WARM_NEUTRAL_RGB, 0.65);

  // Use crisp white glyph on decorative fills whenever graphical AA (3.0:1) holds;
  // automatically flip to dark ink for bright/pastel fills (e.g. bright yellow or mint).
  const onFill = contrastRatio(fillRgb, WHITE_RGB) >= 3.0 ? "#ffffff" : "#161616";

  return {
    accent: rgbToHex(accentRgb),
    accentHover: rgbToHex(accentHoverRgb),
    accentSoft: rgbToHex(accentSoftRgb),
    timelineSpine: rgbToHex(timelineSpineRgb),
    fill: rgbToHex(fillRgb),
    fillHover: rgbToHex(fillHoverRgb),
    fillRgb: `${fillRgb.r}, ${fillRgb.g}, ${fillRgb.b}`,
    fillActive: `rgba(${fillRgb.r}, ${fillRgb.g}, ${fillRgb.b}, 0.22)`,
    onFill,
  };
}

export function findThemeAccentPresetById(id: unknown): ThemeAccentPreset | undefined {
  if (typeof id !== "string") return undefined;
  return THEME_ACCENT_PRESETS.find((item) => item.id === id);
}

export function findThemeAccentPresetByColor(hex: string): ThemeAccentPreset | undefined {
  const normalized = normalizeHexColor(hex);
  if (!normalized) return undefined;
  return THEME_ACCENT_PRESETS.find((item) => item.color === normalized);
}

export function isDefaultThemeAccent(prefs: ThemeAccentPrefs): boolean {
  return prefs.preset === DEFAULT_THEME_ACCENT.preset && prefs.color === DEFAULT_THEME_ACCENT.color;
}

export function sanitizeThemeAccent(raw: unknown): ThemeAccentPrefs {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_THEME_ACCENT };
  }
  const obj = raw as Record<string, unknown>;
  const presetFromId = findThemeAccentPresetById(obj.preset);
  if (presetFromId) {
    return { preset: presetFromId.id, color: presetFromId.color };
  }
  const normalizedColor = normalizeHexColor(obj.color);
  if (!normalizedColor) {
    return { ...DEFAULT_THEME_ACCENT };
  }
  const presetFromColor = findThemeAccentPresetByColor(normalizedColor);
  if (presetFromColor) {
    return { preset: presetFromColor.id, color: presetFromColor.color };
  }
  return { preset: "custom", color: normalizedColor };
}

function isSamePrefs(a: ThemeAccentPrefs, b: ThemeAccentPrefs): boolean {
  return a.preset === b.preset && a.color === b.color;
}

function parsePrefs(raw: string): ThemeAccentPrefs {
  try {
    return sanitizeThemeAccent(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_THEME_ACCENT };
  }
}

export function themeAccentCssVars(prefs: ThemeAccentPrefs): Record<string, string> {
  const tokens = deriveThemeAccentTokens(prefs.color);
  return {
    "--color-accent": tokens.accent,
    "--color-accent-hover": tokens.accentHover,
    "--color-accent-soft": tokens.accentSoft,
    "--color-timeline-spine": tokens.timelineSpine,
    "--ct-terracotta": tokens.fill,
    "--ct-terracotta-hover": tokens.fillHover,
    "--ct-terracotta-active": tokens.fillActive,
    "--ct-terracotta-tint": tokens.accentSoft,
    "--ct-terracotta-rgb": tokens.fillRgb,
    "--ct-on-terracotta": tokens.onFill,
  };
}

export function applyThemeAccentToDocument(
  prefs: ThemeAccentPrefs,
  doc?: Document
): void {
  const targetDoc = doc ?? (typeof document !== "undefined" ? document : undefined);
  const root = targetDoc?.documentElement;
  if (!root || !root.style) return;

  if (isDefaultThemeAccent(prefs)) {
    for (const prop of THEME_ACCENT_CSS_PROPS) {
      root.style.removeProperty(prop);
    }
    return;
  }

  const vars = themeAccentCssVars(prefs);
  for (const [prop, value] of Object.entries(vars)) {
    root.style.setProperty(prop, value);
  }
}

let cachedPrefs: ThemeAccentPrefs | null = null;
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
  if (event.key !== null && event.key !== THEME_ACCENT_STORAGE_KEY) return;
  memoryOnly = false;
  cachedRaw = undefined;
  const next = readThemeAccent();
  applyThemeAccentToDocument(next);
  notifyPrefsListeners();
}

function ensureStorageListener(): void {
  if (storageBound) return;
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("storage", handleStorageEvent);
    storageBound = true;
  }
}

export function readThemeAccent(): ThemeAccentPrefs {
  if (!memoryOnly) {
    try {
      const storage = typeof window !== "undefined" ? window.localStorage : undefined;
      if (storage && typeof storage.getItem === "function") {
        const raw = storage.getItem(THEME_ACCENT_STORAGE_KEY);
        if (cachedPrefs !== null && raw === cachedRaw) {
          return cachedPrefs;
        }
        const next = raw !== null ? parsePrefs(raw) : { ...DEFAULT_THEME_ACCENT };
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
    cachedPrefs = { ...DEFAULT_THEME_ACCENT };
  }
  return cachedPrefs;
}

export function writeThemeAccent(nextInput: ThemeAccentPrefs): ThemeAccentPrefs {
  const prev = readThemeAccent();
  const next = sanitizeThemeAccent(nextInput);
  const changed = !isSamePrefs(prev, next);
  if (changed) {
    cachedPrefs = next;
  }
  const serialized = JSON.stringify(next);
  try {
    const storage = typeof window !== "undefined" ? window.localStorage : undefined;
    if (storage && typeof storage.setItem === "function") {
      if (isDefaultThemeAccent(next)) {
        storage.removeItem(THEME_ACCENT_STORAGE_KEY);
        cachedRaw = null;
      } else {
        storage.setItem(THEME_ACCENT_STORAGE_KEY, serialized);
        cachedRaw = serialized;
      }
      memoryOnly = false;
    } else {
      memoryOnly = true;
    }
  } catch {
    memoryOnly = true;
  }
  applyThemeAccentToDocument(next);
  if (changed) {
    notifyPrefsListeners();
  }
  return cachedPrefs ?? next;
}

export function selectThemeAccentPreset(presetId: ThemeAccentPresetId): ThemeAccentPrefs {
  const preset = findThemeAccentPresetById(presetId);
  if (!preset) return resetThemeAccent();
  return writeThemeAccent({ preset: preset.id, color: preset.color });
}

export function selectCustomThemeAccentColor(hex: string): ThemeAccentPrefs | null {
  const normalized = normalizeHexColor(hex);
  if (!normalized) return null;
  const matchedPreset = findThemeAccentPresetByColor(normalized);
  return writeThemeAccent({
    preset: matchedPreset ? matchedPreset.id : "custom",
    color: matchedPreset ? matchedPreset.color : normalized,
  });
}

export function resetThemeAccent(): ThemeAccentPrefs {
  return writeThemeAccent({ ...DEFAULT_THEME_ACCENT });
}

export function initThemeAccent(doc?: Document): ThemeAccentPrefs {
  ensureStorageListener();
  const prefs = readThemeAccent();
  applyThemeAccentToDocument(prefs, doc);
  return prefs;
}

export function subscribeThemeAccent(cb: () => void): () => void {
  ensureStorageListener();
  prefsListeners.add(cb);
  return () => {
    prefsListeners.delete(cb);
  };
}

export function useThemeAccent(): {
  prefs: ThemeAccentPrefs;
  tokens: ThemeAccentTokens;
  selectPreset: (presetId: ThemeAccentPresetId) => void;
  selectCustomColor: (hex: string) => boolean;
  reset: () => void;
} {
  const prefs = useSyncExternalStore(
    subscribeThemeAccent,
    readThemeAccent,
    () => DEFAULT_THEME_ACCENT
  );
  const tokens = deriveThemeAccentTokens(prefs.color);
  const selectPreset = useCallback((presetId: ThemeAccentPresetId) => {
    selectThemeAccentPreset(presetId);
  }, []);
  const selectCustomColor = useCallback((hex: string) => {
    return selectCustomThemeAccentColor(hex) !== null;
  }, []);
  const reset = useCallback(() => {
    resetThemeAccent();
  }, []);
  return { prefs, tokens, selectPreset, selectCustomColor, reset };
}

export function _resetThemeAccentCacheForTest(): void {
  cachedPrefs = null;
  cachedRaw = undefined;
  memoryOnly = false;
  prefsListeners.clear();
}
