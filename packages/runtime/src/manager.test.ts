import { describe, expect, it } from "vitest";
import { extractDeviceCode, extractLoginUrl, RuntimeManager, stripAnsi } from "./manager.js";

describe("runtime login URL & device code extractors", () => {
  it("strips ANSI color escapes and extracts Claude Code OAuth URL", () => {
    const raw =
      "\x1b[36mOpening browser to sign in...\x1b[0m\n" +
      "Listening on http://localhost:54321/callback\n" +
      "If the browser didn't open, visit: \x1b[4mhttps://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz\x1b[0m.\n";
    expect(stripAnsi(raw)).not.toContain("\x1b[");
    expect(extractLoginUrl(raw)).toBe(
      "https://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz"
    );
  });

  it("extracts OpenAI Codex OAuth URL while ignoring localhost callback URL", () => {
    const raw = [
      "Starting local login server on http://localhost:1455. If your browser did not open, navigate to this URL to authenticate:",
      "",
      "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_123&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback",
    ].join("\n");
    expect(extractLoginUrl(raw)).toBe(
      "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_123&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback"
    );
  });

  it("extracts both URL and one-time device code for Codex --device-auth", () => {
    const raw = [
      "Follow these steps to sign in with ChatGPT using device code authorization:",
      "",
      "1. Open this link in your browser and sign in to your account",
      "   https://auth.openai.com/codex/device",
      "",
      "2. Enter this one-time code (expires in 15 minutes)",
      "   ABCD-12345",
    ].join("\n");
    expect(extractLoginUrl(raw)).toBe("https://auth.openai.com/codex/device");
    expect(extractDeviceCode(raw)).toBe("ABCD-12345");
  });

  it("ignores bare localhost URLs when no external auth URL is present", () => {
    expect(extractLoginUrl("Listening on http://localhost:1455/callback")).toBeUndefined();
  });
});

describe("RuntimeManager registered CLI adapters", () => {
  it("registers Antigravity CLI, OpenCode CLI, and Pi alongside Claude Code and Codex", async () => {
    const manager = new RuntimeManager();
    for (const rt of ["claude-sdk", "codex-app", "antigravity", "opencode", "pi", "acp", "mock"] as const) {
      expect(manager.getAdapter(rt).type).toBe(rt);
    }

    const fakeMissing = "__haoagent_nonexistent_cli_binary__";
    const health = await manager.checkAllHealth(
      {
        antigravity: fakeMissing,
        opencode: fakeMissing,
        pi: fakeMissing,
      },
      { checkUpdates: false }
    );

    const byType = new Map(health.map((item) => [item.type, item]));
    for (const [type, expectedName] of [
      ["antigravity", "Antigravity CLI"],
      ["opencode", "OpenCode CLI"],
      ["pi", "Pi"],
    ] as const) {
      const info = byType.get(type);
      expect(info).toBeDefined();
      expect(info?.displayName).toBe(expectedName);
      expect(info?.available).toBe(false);
      expect(info?.canInstall).toBe(true);
      expect(info?.installCommand).toBeTruthy();
      expect(info?.isDebug).toBe(false);
    }
  });
});
