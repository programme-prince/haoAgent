import { describe, expect, it } from "vitest";
import { buildMonacoModelPath, detectMonacoLanguage } from "./monaco-language.js";

describe("monaco-language", () => {
  it("maps common source extensions and special filenames to Monaco language IDs", () => {
    expect(detectMonacoLanguage("scripts/design-tokens.mjs")).toBe("javascript");
    expect(detectMonacoLanguage("packages/web-ui/src/App.tsx")).toBe("typescript");
    expect(detectMonacoLanguage("SECURITY.md")).toBe("markdown");
    expect(detectMonacoLanguage("bot.json")).toBe("json");
    expect(detectMonacoLanguage(".eslintrc")).toBe("json");
    expect(detectMonacoLanguage("Dockerfile.prod")).toBe("dockerfile");
    expect(detectMonacoLanguage(".env.local")).toBe("ini");
    expect(detectMonacoLanguage("start-desktop.bat")).toBe("bat");
    expect(detectMonacoLanguage("styles.css")).toBe("css");
    expect(detectMonacoLanguage("README")).toBe("plaintext");
  });

  it("builds drive-letter-safe inmemory model URIs", () => {
    const path = buildMonacoModelPath("bot:maomao:scripts/design-tokens.mjs", "D:\\Desktop\\scripts\\design-tokens.mjs");
    expect(path.startsWith("inmemory://haoagent/")).toBe(true);
    expect(path.endsWith("/design-tokens.mjs")).toBe(true);
    expect(path).not.toContain("D:");
  });
});
