import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TERRACOTTA_TOKENS,
  DEFAULT_THEME_ACCENT,
  THEME_ACCENT_CSS_PROPS,
  THEME_ACCENT_PRESETS,
  THEME_ACCENT_STORAGE_KEY,
  _resetThemeAccentCacheForTest,
  applyThemeAccentToDocument,
  contrastRatio,
  deriveThemeAccentTokens,
  hexToRgb,
  initThemeAccent,
  isDefaultThemeAccent,
  normalizeHexColor,
  readThemeAccent,
  resetThemeAccent,
  sanitizeThemeAccent,
  selectCustomThemeAccentColor,
  selectThemeAccentPreset,
  subscribeThemeAccent,
  themeAccentCssVars,
} from "./theme-accent.js";

function createMockStorage() {
  const map = new Map<string, string>();
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
    removeItem(key: string) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
  };
}

function createMockDocument() {
  const props = new Map<string, string>();
  const doc = {
    documentElement: {
      style: {
        setProperty(name: string, value: string) {
          props.set(name, value);
        },
        removeProperty(name: string) {
          props.delete(name);
        },
        getPropertyValue(name: string) {
          return props.get(name) ?? "";
        },
      },
    },
  };
  return { doc: doc as unknown as Document, props };
}

describe("theme accent prefs & token derivation", () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  let storage: ReturnType<typeof createMockStorage>;
  let mockDoc: ReturnType<typeof createMockDocument>;

  beforeEach(() => {
    storage = createMockStorage();
    mockDoc = createMockDocument();
    _resetThemeAccentCacheForTest();
    Object.defineProperty(globalThis, "window", {
      value: {
        localStorage: storage,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: mockDoc.doc,
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    _resetThemeAccentCacheForTest();
    Object.defineProperty(globalThis, "window", {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: originalDocument,
      configurable: true,
      writable: true,
    });
  });

  it("normalizes 3-digit and 6-digit hex inputs and rejects invalid colors", () => {
    expect(normalizeHexColor("#ABC")).toBe("#aabbcc");
    expect(normalizeHexColor("f0a")).toBe("#ff00aa");
    expect(normalizeHexColor(" #2563EB ")).toBe("#2563eb");
    expect(normalizeHexColor("059669")).toBe("#059669");
    expect(normalizeHexColor("")).toBeNull();
    expect(normalizeHexColor("#12345")).toBeNull();
    expect(normalizeHexColor("not-a-color")).toBeNull();
    expect(normalizeHexColor(42)).toBeNull();
  });

  it("preserves exact DESIGN.md terracotta tokens for the default color", () => {
    expect(deriveThemeAccentTokens(DEFAULT_THEME_ACCENT.color)).toEqual(DEFAULT_TERRACOTTA_TOKENS);
    expect(isDefaultThemeAccent(readThemeAccent())).toBe(true);
  });

  it("guarantees WCAG AA contrast (>= 4.5:1) on white and on-primary for all presets and extreme custom colors", () => {
    const white = hexToRgb("#ffffff");
    const onPrimary = hexToRgb("#faf9f5");
    const samples = [
      ...THEME_ACCENT_PRESETS.map((p) => p.color),
      "#facc15", // bright yellow
      "#4ade80", // bright green
      "#67e8f9", // pastel cyan
      "#fbcfe8", // pastel pink
      "#ffffff", // pure white edge case
      "#000000", // pure black edge case
      "#ff5500",
      "#1e3a8a",
    ];

    for (const hex of samples) {
      const tokens = deriveThemeAccentTokens(hex);
      const accentRgb = hexToRgb(tokens.accent);
      expect(contrastRatio(accentRgb, white), `accent contrast vs white for ${hex}`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(accentRgb, onPrimary), `accent contrast vs on-primary for ${hex}`).toBeGreaterThanOrEqual(4.5);

      const fillRgb = hexToRgb(tokens.fill);
      expect(contrastRatio(fillRgb, white), `fill visibility vs white for ${hex}`).toBeGreaterThanOrEqual(1.35);
    }

    // Bright yellow fill automatically gets dark ink glyph; deep cobalt gets white glyph
    expect(deriveThemeAccentTokens("#facc15").onFill).toBe("#161616");
    expect(deriveThemeAccentTokens("#2563eb").onFill).toBe("#ffffff");
  });

  it("persists preset and custom selections and snaps matching custom hex to its preset", () => {
    const cobalt = selectThemeAccentPreset("cobalt");
    expect(cobalt).toEqual({ preset: "cobalt", color: "#2563eb" });
    expect(readThemeAccent()).toEqual({ preset: "cobalt", color: "#2563eb" });
    expect(JSON.parse(storage.getItem(THEME_ACCENT_STORAGE_KEY)!)).toEqual({
      preset: "cobalt",
      color: "#2563eb",
    });

    const custom = selectCustomThemeAccentColor("#FF33AA");
    expect(custom).toEqual({ preset: "custom", color: "#ff33aa" });
    expect(readThemeAccent()).toEqual({ preset: "custom", color: "#ff33aa" });

    // Typing a preset's exact hex snaps back to that preset id
    const snapped = selectCustomThemeAccentColor("#059669");
    expect(snapped).toEqual({ preset: "emerald", color: "#059669" });

    // Invalid hex leaves current state untouched
    expect(selectCustomThemeAccentColor("invalid")).toBeNull();
    expect(readThemeAccent()).toEqual({ preset: "emerald", color: "#059669" });
  });

  it("sanitizes corrupt or partial stored payloads safely", () => {
    expect(sanitizeThemeAccent(null)).toEqual(DEFAULT_THEME_ACCENT);
    expect(sanitizeThemeAccent({ preset: "unknown", color: "not-hex" })).toEqual(DEFAULT_THEME_ACCENT);
    expect(sanitizeThemeAccent({ preset: "violet", color: "#000000" })).toEqual({
      preset: "violet",
      color: "#7c3aed",
    });
    expect(sanitizeThemeAccent({ preset: "custom", color: "#123456" })).toEqual({
      preset: "custom",
      color: "#123456",
    });

    storage.setItem(THEME_ACCENT_STORAGE_KEY, "{broken json");
    expect(readThemeAccent()).toEqual(DEFAULT_THEME_ACCENT);
  });

  it("applies CSS custom properties to documentElement and clears them on reset", () => {
    selectThemeAccentPreset("cobalt");
    const expectedVars = themeAccentCssVars({ preset: "cobalt", color: "#2563eb" });
    for (const prop of THEME_ACCENT_CSS_PROPS) {
      expect(mockDoc.props.get(prop)).toBe(expectedVars[prop]);
    }

    resetThemeAccent();
    expect(storage.getItem(THEME_ACCENT_STORAGE_KEY)).toBeNull();
    for (const prop of THEME_ACCENT_CSS_PROPS) {
      expect(mockDoc.props.has(prop)).toBe(false);
    }
  });

  it("bootstraps persisted theme on initThemeAccent and notifies subscribers on change", () => {
    storage.setItem(
      THEME_ACCENT_STORAGE_KEY,
      JSON.stringify({ preset: "custom", color: "#3b82f6" })
    );
    const loaded = initThemeAccent(mockDoc.doc);
    expect(loaded).toEqual({ preset: "custom", color: "#3b82f6" });
    expect(mockDoc.props.get("--ct-terracotta")).toBe("#3b82f6");

    const listener = vi.fn();
    const unsub = subscribeThemeAccent(listener);

    // No-op write should not notify
    selectCustomThemeAccentColor("#3b82f6");
    expect(listener).not.toHaveBeenCalled();

    // Real change notifies once
    selectThemeAccentPreset("rose");
    expect(listener).toHaveBeenCalledTimes(1);

    unsub();
    applyThemeAccentToDocument(DEFAULT_THEME_ACCENT, mockDoc.doc);
    expect(mockDoc.props.size).toBe(0);
  });
});
