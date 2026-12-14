import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseClaudeAuthStatusOutput,
  parseCodexCustomProvider,
  parseCodexCustomProviderInfo,
  parseOpenCodeAuthListOutput,
  probeClaudeAuthStatus,
  probeCodexAuthStatus,
  probeOpenCodeAuthStatus,
} from "./auth-status.js";

describe("runtime CLI auth status parsers", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempHome(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-auth-test-"));
    tempDirs.push(dir);
    return dir;
  }

  it("parses Claude Code auth status JSON", () => {
    expect(
      parseClaudeAuthStatusOutput(
        JSON.stringify({ loggedIn: true, authMethod: "oauth_token", apiProvider: "firstParty" })
      )
    ).toEqual({
      authStatus: "authenticated",
      authLabel: "已登录",
      authDetail: "官方账号已登录（oauth_token）",
    });

    expect(
      parseClaudeAuthStatusOutput(
        JSON.stringify({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" })
      )
    ).toEqual({
      authStatus: "configured",
      authLabel: "API Key",
      authDetail: "已配置 Anthropic API Key",
    });

    expect(parseClaudeAuthStatusOutput(JSON.stringify({ loggedIn: false }))).toEqual({
      authStatus: "unauthenticated",
      authLabel: "未登录",
      authDetail: "尚未登录",
    });
  });

  it("classifies Claude Code third-party base URL in settings.json as configured", async () => {
    const home = makeTempHome();
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".claude", "settings.json"),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic",
          ANTHROPIC_AUTH_TOKEN: "sk-test",
        },
      })
    );

    const res = await probeClaudeAuthStatus("__nonexistent_claude_bin__", {}, home);
    expect(res).toEqual({
      authStatus: "configured",
      authLabel: "自定义接口",
      authDetail: "第三方接口（api.deepseek.com），非官方账号",
    });
  });

  it("classifies Claude Code local official credentials as authenticated", async () => {
    const home = makeTempHome();
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "tok" } })
    );

    const res = await probeClaudeAuthStatus("__nonexistent_claude_bin__", {}, home);
    expect(res).toEqual({
      authStatus: "authenticated",
      authLabel: "已登录",
      authDetail: "已检测到官方本地登录凭证",
    });
  });

  it("keeps Claude Code custom base URLs classified as configured when CLI probing fails", async () => {
    const home = makeTempHome();
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".claude", "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://api.example.com" } })
    );
    fs.writeFileSync(
      path.join(home, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "tok" } })
    );

    const res = await probeClaudeAuthStatus("__nonexistent_claude_bin__", {}, home);
    expect(res).toEqual({
      authStatus: "configured",
      authLabel: "自定义接口",
      authDetail: "第三方接口（api.example.com），非官方账号",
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

  it("distinguishes OpenCode third-party credentials from official OAuth", async () => {
    const home = makeTempHome();
    const authDir = path.join(home, ".local", "share", "opencode");
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(
      path.join(authDir, "auth.json"),
      JSON.stringify({ qingyangwanxi: { type: "api", key: "sk-x" } })
    );

    const thirdParty = await probeOpenCodeAuthStatus("__nonexistent_opencode_bin__", {}, home);
    expect(thirdParty).toEqual({
      authStatus: "configured",
      authLabel: "已配置凭证",
      authDetail: "已配置供应商凭证：qingyangwanxi",
    });

    fs.writeFileSync(
      path.join(authDir, "auth.json"),
      JSON.stringify({ opencode: { type: "oauth", access: "tok" } })
    );
    const official = await probeOpenCodeAuthStatus("__nonexistent_opencode_bin__", {}, home);
    expect(official).toEqual({
      authStatus: "authenticated",
      authLabel: "已登录",
      authDetail: "已登录 OpenCode 官方账号（凭证：opencode）",
    });
  });

  it("detects Codex custom provider definitions and base_url in config.toml", async () => {
    const toml = `
model_provider = "custom"
[model_providers.custom]
wire_api = "responses"
base_url = "https://api.example.com/v1"
`;
    expect(parseCodexCustomProvider(toml)).toBe("custom");
    expect(parseCodexCustomProviderInfo(toml)).toEqual({
      provider: "custom",
      baseUrl: "https://api.example.com/v1",
    });
    expect(parseCodexCustomProvider(`model_provider = "openai"\n`)).toBeNull();

    const home = makeTempHome();
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), toml);
    const customRes = await probeCodexAuthStatus("__nonexistent_codex_bin__", {}, home);
    expect(customRes).toEqual({
      authStatus: "configured",
      authLabel: "自定义接口",
      authDetail: "自定义供应商（custom · api.example.com）",
    });
  });

  it("distinguishes Codex official tokens from API key in auth.json", async () => {
    const home = makeTempHome();
    const codexDir = path.join(home, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });

    fs.writeFileSync(
      path.join(codexDir, "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "sk-test" })
    );
    const apiKeyRes = await probeCodexAuthStatus("__nonexistent_codex_bin__", {}, home);
    expect(apiKeyRes).toEqual({
      authStatus: "configured",
      authLabel: "API Key",
      authDetail: "已配置 API Key（auth.json）",
    });

    fs.writeFileSync(
      path.join(codexDir, "auth.json"),
      JSON.stringify({ tokens: { access_token: "tok" } })
    );
    const oauthRes = await probeCodexAuthStatus("__nonexistent_codex_bin__", {}, home);
    expect(oauthRes).toEqual({
      authStatus: "authenticated",
      authLabel: "已登录",
      authDetail: "已检测到官方本地凭证（auth.json）",
    });
  });
});
