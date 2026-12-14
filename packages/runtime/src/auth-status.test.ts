import { describe, expect, it } from "vitest";
import {
  parseClaudeAuthStatusOutput,
  parseCodexCustomProvider,
  parseOpenCodeAuthListOutput,
} from "./auth-status.js";

describe("runtime CLI auth status parsers", () => {
  it("parses Claude Code auth status JSON", () => {
    expect(
      parseClaudeAuthStatusOutput(
        JSON.stringify({ loggedIn: true, authMethod: "oauth_token", apiProvider: "firstParty" })
      )
    ).toEqual({
      authStatus: "authenticated",
      authDetail: "已登录（oauth_token）",
    });

    expect(parseClaudeAuthStatusOutput(JSON.stringify({ loggedIn: false }))).toEqual({
      authStatus: "unauthenticated",
      authDetail: "尚未登录",
    });
  });

  it("parses OpenCode v2 tabular and legacy clack auth list outputs", () => {
    const v2Output = [
      "DeepSeek       DEEPSEEK_API_KEY            environment",
      "qingyangwanxi  API key                     stored",
    ].join("\n");
    expect(parseOpenCodeAuthListOutput(v2Output)).toEqual(["DeepSeek", "qingyangwanxi"]);

    const legacyOutput = [
      "┌  Credentials ~/.local/share/opencode/auth.json",
      "│",
      "●  Anthropic oauth",
      "│",
      "└  1 credentials",
    ].join("\n");
    expect(parseOpenCodeAuthListOutput(legacyOutput)).toEqual(["Anthropic"]);

    const emptyOutput = [
      "┌  Credentials ~/.local/share/opencode/auth.json",
      "└  0 credentials",
    ].join("\n");
    expect(parseOpenCodeAuthListOutput(emptyOutput)).toEqual([]);
  });

  it("detects Codex custom provider definitions in config.toml", () => {
    const toml = `
model_provider = "custom"
[model_providers.custom]
wire_api = "responses"
base_url = "https://api.example.com/v1"
`;
    expect(parseCodexCustomProvider(toml)).toBe("custom");
    expect(parseCodexCustomProvider(`model_provider = "openai"\n`)).toBeNull();
  });
});
