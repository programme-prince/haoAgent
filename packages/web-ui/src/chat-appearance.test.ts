import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHAT_APPEARANCE_STORAGE_KEY,
  CHAT_FONT_CHOICES,
  DEFAULT_CHAT_APPEARANCE,
  SYSTEM_UI_FONT_STACK,
  _resetChatAppearanceCacheForTest,
  chatAppearanceStyle,
  isDefaultChatAppearance,
  isFontAvailable,
  normalizeFontName,
  readChatAppearance,
  resetChatAppearance,
  resolveInstalledFamily,
  resolveReadingWidth,
  resolveUiFont,
  sanitizeChatAppearance,
  subscribeChatAppearance,
  writeChatAppearance,
} from "./chat-appearance.js";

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

describe("chat appearance prefs", () => {
  const originalWindow = globalThis.window;
  let storage: ReturnType<typeof createMockStorage>;

  beforeEach(() => {
    storage = createMockStorage();
    _resetChatAppearanceCacheForTest();
    Object.defineProperty(globalThis, "window", {
      value: {
        localStorage: storage,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    _resetChatAppearanceCacheForTest();
    Object.defineProperty(globalThis, "window", {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
  });

  it("starts from defaults that match the previously hardcoded chat typography", () => {
    expect(readChatAppearance()).toEqual(DEFAULT_CHAT_APPEARANCE);
    expect(DEFAULT_CHAT_APPEARANCE).toEqual({
      fontFamily: "",
      fontSize: 13.5,
      lineHeight: 1.7,
      readingWidth: "comfortable",
      codeFontSize: 12.5,
      readingWidthPx: null,
    });
  });

  it("round-trips values through localStorage", () => {
    writeChatAppearance({ fontSize: 15, lineHeight: 1.8, readingWidth: "wide", codeFontSize: 13 });
    expect(readChatAppearance()).toEqual({
      fontFamily: "",
      fontSize: 15,
      lineHeight: 1.8,
      readingWidth: "wide",
      codeFontSize: 13,
      readingWidthPx: null,
    });
    expect(JSON.parse(storage.getItem(CHAT_APPEARANCE_STORAGE_KEY)!)).toMatchObject({
      fontSize: 15,
      readingWidth: "wide",
    });
  });

  it("clamps out-of-range and malformed values instead of trusting storage", () => {
    storage.setItem(
      CHAT_APPEARANCE_STORAGE_KEY,
      JSON.stringify({
        fontFamily: 42,
        fontSize: 999,
        lineHeight: -3,
        readingWidth: "gigantic",
        codeFontSize: "big",
      })
    );
    expect(readChatAppearance()).toEqual({
      fontFamily: "",
      fontSize: 20,
      lineHeight: 1.2,
      readingWidth: "comfortable",
      codeFontSize: 12.5,
      readingWidthPx: null,
    });
  });

  it("falls back to defaults when stored JSON is corrupt", () => {
    storage.setItem(CHAT_APPEARANCE_STORAGE_KEY, "{not json");
    expect(readChatAppearance()).toEqual(DEFAULT_CHAT_APPEARANCE);
  });

  it("snaps numeric values to their step to avoid float drift", () => {
    expect(sanitizeChatAppearance({ fontSize: 13.74 }).fontSize).toBe(13.5);
    expect(sanitizeChatAppearance({ lineHeight: 1.623 }).lineHeight).toBe(1.6);
  });

  it("notifies subscribers only when a value actually changes", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeChatAppearance(listener);
    writeChatAppearance({ fontSize: 14 });
    expect(listener).toHaveBeenCalledTimes(1);
    writeChatAppearance({ fontSize: 14 });
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    writeChatAppearance({ fontSize: 16 });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("resets every field back to defaults", () => {
    writeChatAppearance({ fontFamily: "SimSun", fontSize: 18, readingWidth: "full", codeFontSize: 15 });
    expect(isDefaultChatAppearance(readChatAppearance())).toBe(false);
    expect(resetChatAppearance()).toEqual(DEFAULT_CHAT_APPEARANCE);
    expect(isDefaultChatAppearance(readChatAppearance())).toBe(true);
  });

  it("round-trips and clamps a custom reading width", () => {
    writeChatAppearance({ readingWidthPx: 900 });
    expect(readChatAppearance().readingWidthPx).toBe(900);
    writeChatAppearance({ readingWidthPx: 99_999 });
    expect(readChatAppearance().readingWidthPx).toBe(1600);
    writeChatAppearance({ readingWidthPx: 5 });
    expect(readChatAppearance().readingWidthPx).toBe(480);
    writeChatAppearance({ readingWidthPx: null });
    expect(readChatAppearance().readingWidthPx).toBeNull();
    expect(isDefaultChatAppearance(readChatAppearance())).toBe(true);
  });
});

describe("font name handling", () => {
  it("strips characters that could break out of the quoted font name", () => {
    // Quotes, braces and semicolons are removed so the name cannot terminate the
    // quoted family or inject a declaration; a colon inside quotes is harmless.
    expect(normalizeFontName('Evil"; } body { display: none }')).toBe("Evil body display: none");
    expect(normalizeFontName("  Microsoft   YaHei  ")).toBe("Microsoft YaHei");
    expect(normalizeFontName("A/B\\C")).toBe("ABC");
    expect(normalizeFontName("x".repeat(200))).toHaveLength(64);
  });

  it("ignores non-string input", () => {
    expect(normalizeFontName(undefined)).toBe("");
    expect(normalizeFontName(123)).toBe("");
    expect(normalizeFontName({})).toBe("");
  });

  it("appends the custom name in front of the untouched system stack", () => {
    expect(resolveUiFont("")).toBe(SYSTEM_UI_FONT_STACK);
    expect(resolveUiFont("   ")).toBe(SYSTEM_UI_FONT_STACK);
    expect(resolveUiFont("Microsoft YaHei")).toBe(`"Microsoft YaHei", ${SYSTEM_UI_FONT_STACK}`);
  });

  it("keeps the DESIGN.md system stack unchanged as the default", () => {
    expect(SYSTEM_UI_FONT_STACK).toBe(
      '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
    );
  });
});

describe("font availability", () => {
  function mockDocument(widthFor: (font: string) => number) {
    return {
      createElement: () => ({
        getContext: () => {
          const ctx = {
            font: "",
            measureText: () => ({ width: widthFor(ctx.font) }),
          };
          return ctx;
        },
      }),
    } as unknown as Document;
  }

  it("reports a family as installed when its metrics differ from every fallback", () => {
    // Only the named family changes the measured width.
    const doc = mockDocument(font => (font.includes('"Microsoft YaHei"') ? 500 : 400));
    expect(isFontAvailable("Microsoft YaHei", doc)).toBe(true);
  });

  it("reports a family as missing when it matches the fallback metrics exactly", () => {
    const doc = mockDocument(() => 400);
    expect(isFontAvailable("Microsoft YaHei", doc)).toBe(false);
  });

  it("treats the empty family as not installed", () => {
    const doc = mockDocument(() => 400);
    expect(isFontAvailable("", doc)).toBe(false);
  });

  it("returns false when canvas measurement is unavailable", () => {
    expect(isFontAvailable("Microsoft YaHei", {} as unknown as Document)).toBe(false);
  });

  it("resolves a choice to the first installed candidate name", () => {
    const choice = CHAT_FONT_CHOICES.find(c => c.value === "Microsoft YaHei")!;
    const doc = mockDocument(font => (font.includes('"Microsoft YaHei UI"') ? 500 : 400));
    expect(resolveInstalledFamily(choice, doc)).toBe("Microsoft YaHei UI");
  });

  it("returns null for the system default entry", () => {
    const choice = CHAT_FONT_CHOICES.find(c => c.value === "")!;
    expect(resolveInstalledFamily(choice, mockDocument(() => 400))).toBeNull();
  });

  it("keeps every preset pointing at a font name, never a bundled file", () => {
    for (const choice of CHAT_FONT_CHOICES) {
      if (choice.value === "") continue;
      // No URLs, no @font-face syntax, no file extensions: names only.
      expect(choice.value).not.toMatch(/url\(|@font-face|\.(woff2?|ttf|otf|eot)/i);
      expect(choice.candidates.length).toBeGreaterThan(0);
      expect(choice.candidates).toContain(choice.value);
    }
  });
});

describe("reading width", () => {
  it("maps the three presets to concrete max-widths", () => {
    expect(resolveReadingWidth("comfortable")).toBe("760px");
    expect(resolveReadingWidth("wide")).toBe("960px");
    expect(resolveReadingWidth("full")).toBe("none");
  });
});

describe("chatAppearanceStyle", () => {
  it("emits the custom properties the shell consumes", () => {
    expect(chatAppearanceStyle(DEFAULT_CHAT_APPEARANCE)).toEqual({
      "--chat-ui-font": SYSTEM_UI_FONT_STACK,
      "--chat-font-size": "13.5px",
      "--chat-line-height": "1.7",
      "--chat-code-font-size": "12.5px",
      "--chat-reading-width": "760px",
      "--chat-reading-width-px": "760px",
    });
  });

  it("reflects a custom font name", () => {
    const style = chatAppearanceStyle({ ...DEFAULT_CHAT_APPEARANCE, fontFamily: "霞鹜文楷" });
    expect(style["--chat-ui-font"]).toBe(`"霞鹜文楷", ${SYSTEM_UI_FONT_STACK}`);
  });

  it("lets the dragged px width override the reading-width preset", () => {
    const preset = chatAppearanceStyle({ ...DEFAULT_CHAT_APPEARANCE, readingWidth: "wide" });
    expect(preset["--chat-reading-width"]).toBe("960px");
    const overridden = chatAppearanceStyle({ ...DEFAULT_CHAT_APPEARANCE, readingWidth: "wide", readingWidthPx: 1100 });
    expect(overridden["--chat-reading-width"]).toBe("1100px");
    const backToPreset = chatAppearanceStyle({ ...DEFAULT_CHAT_APPEARANCE, readingWidth: "wide", readingWidthPx: null });
    expect(backToPreset["--chat-reading-width"]).toBe("960px");
  });
});
