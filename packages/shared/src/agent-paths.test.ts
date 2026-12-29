import { describe, expect, it } from "vitest";
import {
  expandHomePath,
  pathDedupeKey,
  resolveAgentHome,
  resolveAgentSkillDirs,
  resolveAntigravityDataDirs,
  resolveOpenCodeDirs,
} from "./agent-paths.js";

describe("agent-paths", () => {
  it("honors environment overrides across agents", () => {
    const env = {
      CODEX_HOME: "/custom/codex",
      CLAUDE_CONFIG_DIR: "/custom/claude",
      DSH_HOME: "/custom/dsh",
      PI_CODING_AGENT_DIR: "/custom/pi",
      ANTIGRAVITY_APP_DATA_DIR: "/custom/agy-app",
      ANTIGRAVITY_CLI_HOME: "/custom/agy-cli",
    };
    expect(resolveAgentHome("codex", { platform: "linux", home: "/home/u", env })).toBe("/custom/codex");
    expect(resolveAgentHome("claude", { platform: "linux", home: "/home/u", env })).toBe("/custom/claude");
    expect(resolveAgentHome("dsh", { platform: "linux", home: "/home/u", env })).toBe("/custom/dsh");
    expect(resolveAgentHome("pi", { platform: "linux", home: "/home/u", env })).toBe("/custom/pi");
    expect(resolveAgentHome("antigravity", { platform: "linux", home: "/home/u", env })).toBe("/custom/agy-cli");
    expect(
      resolveAgentHome("antigravity", {
        platform: "linux",
        home: "/home/u",
        env: { ANTIGRAVITY_APP_DATA_DIR: "/custom/agy-app" },
      }),
    ).toBe("/custom/agy-app");
  });

  it("provides Windows APPDATA/LOCALAPPDATA candidates for OpenCode", () => {
    const dirs = resolveOpenCodeDirs({
      platform: "win32",
      home: "C:\\Users\\demo",
      env: {
        LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local",
        APPDATA: "C:\\Users\\demo\\AppData\\Roaming",
      },
    });
    expect(dirs.dataDir).toBe("C:\\Users\\demo\\AppData\\Local\\opencode");
    expect(dirs.dataDirCandidates).toContain("C:\\Users\\demo\\AppData\\Roaming\\opencode");
    expect(dirs.dataDirCandidates).toContain("C:\\Users\\demo\\.local\\share\\opencode");
    expect(dirs.configDir).toBe("C:\\Users\\demo\\AppData\\Roaming\\opencode");
  });

  it("preserves case sensitivity on POSIX deduplication keys", () => {
    expect(pathDedupeKey("/home/u/Skills/A", "linux")).not.toBe(pathDedupeKey("/home/u/skills/a", "linux"));
    expect(pathDedupeKey("C:\\Users\\U\\Skills\\A", "win32")).toBe(pathDedupeKey("C:\\users\\u\\skills\\a", "win32"));
  });

  it("resolves opencode parent dir using the requested target platform", () => {
    expect(
      resolveAgentHome("opencode", {
        platform: "linux",
        home: "/home/u",
        env: {},
      }),
    ).toBe("/home/u/.local/share");
    expect(
      resolveAgentHome("opencode", {
        platform: "win32",
        home: "C:\\Users\\demo",
        env: { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
      }),
    ).toBe("C:\\Users\\demo\\AppData\\Local");
  });

  it("includes both antigravity-cli and antigravity skill dirs", () => {
    const ids = resolveAgentSkillDirs({ platform: "linux", home: "/home/u", env: {} }).map((d) => d.id);
    expect(ids).toContain("antigravity-cli");
    expect(ids).toContain("antigravity");
  });

  it("resolves Antigravity app and cli data directories with env overrides and deduplication", () => {
    expect(
      resolveAntigravityDataDirs({ platform: "linux", home: "/home/u", env: {} }),
    ).toEqual([
      { kind: "app", dir: "/home/u/.gemini/antigravity" },
      { kind: "cli", dir: "/home/u/.gemini/antigravity-cli" },
    ]);

    expect(
      resolveAntigravityDataDirs({ platform: "win32", home: "C:\\Users\\demo", env: {} }),
    ).toEqual([
      { kind: "app", dir: "C:\\Users\\demo\\.gemini\\antigravity" },
      { kind: "cli", dir: "C:\\Users\\demo\\.gemini\\antigravity-cli" },
    ]);

    // Explicit app dir named `antigravity` discovers sibling `antigravity-cli`
    expect(
      resolveAntigravityDataDirs({
        platform: "linux",
        home: "/home/u",
        env: { ANTIGRAVITY_APP_DATA_DIR: "/data/.gemini/antigravity" },
      }),
    ).toEqual([
      { kind: "app", dir: "/data/.gemini/antigravity" },
      { kind: "cli", dir: "/data/.gemini/antigravity-cli" },
    ]);

    // Explicit CLI dir named `antigravity-cli` (as set by `agy` CLI sessions) discovers sibling Desktop `antigravity`
    expect(
      resolveAntigravityDataDirs({
        platform: "linux",
        home: "/home/u",
        env: { ANTIGRAVITY_APP_DATA_DIR: "/data/.gemini/antigravity-cli" },
      }),
    ).toEqual([
      { kind: "app", dir: "/data/.gemini/antigravity" },
      { kind: "cli", dir: "/data/.gemini/antigravity-cli" },
    ]);

    // Explicit non-standard CLI override does not leak into the default home dir
    expect(
      resolveAntigravityDataDirs({
        platform: "linux",
        home: "/home/u",
        env: { ANTIGRAVITY_CLI_DATA_DIR: "/custom/agy-cli" },
      }),
    ).toEqual([{ kind: "cli", dir: "/custom/agy-cli" }]);

    // Missing home with no env overrides returns empty safely
    expect(resolveAntigravityDataDirs({ platform: "linux", home: "", env: {} })).toEqual([]);
  });

  it("expands ~ and ~/ prefixes against the given home directory", () => {
    expect(expandHomePath("~", "/home/u", "linux")).toBe("/home/u");
    expect(expandHomePath("~/code", "/home/u", "linux")).toBe("/home/u/code");
    expect(expandHomePath("~\\projects", "C:\\Users\\u", "win32")).toBe("C:\\Users\\u\\projects");
    // Absolute and relative paths pass through untouched; ~user stays ambiguous.
    expect(expandHomePath("/srv/app", "/home/u", "linux")).toBe("/srv/app");
    expect(expandHomePath("D:\\repos", "C:\\Users\\u", "win32")).toBe("D:\\repos");
    expect(expandHomePath("~other/x", "/home/u", "linux")).toBe("~other/x");
  });
});
