import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchManagedCustomApiModels,
  resolveOpenCodeAccountDirFromEnv,
} from "./custom-api-models.js";

const tempDirs: string[] = [];
function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-custom-api-models-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error on Windows
    }
  }
});

describe("fetchManagedCustomApiModels", () => {
  it("resolves OpenCode managed account dir from XDG env vars", () => {
    const root = path.join(os.tmpdir(), "acc_demo");
    expect(
      resolveOpenCodeAccountDirFromEnv({
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_DATA_HOME: path.join(root, "data"),
      })
    ).toBe(root);
    expect(resolveOpenCodeAccountDirFromEnv({})).toBeNull();
  });

  it("queries Claude custom-api relay with auth mode headers and falls back only to defaultModel", async () => {
    const dir = createTempDir();
    fs.writeFileSync(
      path.join(dir, "custom-api.json"),
      JSON.stringify({
        baseUrl: "https://claude-relay.example.com",
        apiKey: "sk-ant-key-1234",
        defaultModel: "claude-sonnet-4-20250514",
        claudeAuthMode: "api-key",
      }),
      "utf8"
    );

    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ data: [{ id: "claude-opus-4" }, { id: "claude-sonnet-4-20250514" }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    ) as unknown as typeof fetch;

    const models = await fetchManagedCustomApiModels("claude-sdk", dir, { fetchImpl: mockFetch });
    expect(models?.map((m) => [m.id, m.isDefault])).toEqual([
      ["claude-sonnet-4-20250514", true],
      ["claude-opus-4", false],
    ]);
    expect(mockFetch).toHaveBeenCalledWith(
      "https://claude-relay.example.com/v1/models",
      expect.objectContaining({
        headers: expect.objectContaining({
          "x-api-key": "sk-ant-key-1234",
          "anthropic-version": "2023-06-01",
        }),
      })
    );

    const failFetch = vi.fn(async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    const fallback = await fetchManagedCustomApiModels("claude-sdk", dir, { fetchImpl: failFetch });
    expect(fallback?.map((m) => m.id)).toEqual(["claude-sonnet-4-20250514"]);
  });

  it("prefixes OpenCode custom-api models with haoagent_custom/ and merges configured models", async () => {
    const dir = createTempDir();
    fs.writeFileSync(
      path.join(dir, "custom-api.json"),
      JSON.stringify({
        baseUrl: "https://relay.example.com/v1",
        apiKey: "sk-oc-1234",
        defaultModel: "deepseek-chat",
        openCodeProtocol: "openai",
        models: ["qwen-max"],
      }),
      "utf8"
    );

    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ id: "deepseek-reasoner" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    ) as unknown as typeof fetch;

    const models = await fetchManagedCustomApiModels("opencode", dir, { fetchImpl: mockFetch });
    expect(models?.map((m) => [m.id, m.label, m.isDefault])).toEqual([
      ["haoagent_custom/deepseek-chat", "deepseek-chat", true],
      ["haoagent_custom/deepseek-reasoner", "deepseek-reasoner", false],
      ["haoagent_custom/qwen-max", "qwen-max", false],
    ]);
  });

  it("falls back to origin /v1/models when subpath /anthropic/v1/models returns 404", async () => {
    const dir = createTempDir();
    fs.writeFileSync(
      path.join(dir, "custom-api.json"),
      JSON.stringify({
        baseUrl: "https://api.deepseek.com/anthropic",
        apiKey: "sk-ds-12345678",
        claudeAuthMode: "auth-token",
      }),
      "utf8"
    );

    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      if (s === "https://api.deepseek.com/anthropic/v1/models") {
        return new Response("not found", { status: 404 });
      }
      if (s === "https://api.deepseek.com/v1/models") {
        return new Response(
          JSON.stringify({ data: [{ id: "deepseek-flash" }, { id: "deepseek-v4-pro" }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const models = await fetchManagedCustomApiModels("claude-sdk", dir, { fetchImpl: mockFetch });
    expect(models?.map((m) => m.id)).toEqual(["deepseek-flash", "deepseek-v4-pro"]);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("uses x-api-key for OpenCode Anthropic probes and Bearer for Claude auth-token", async () => {
    const openCodeDir = createTempDir();
    fs.writeFileSync(
      path.join(openCodeDir, "custom-api.json"),
      JSON.stringify({
        baseUrl: "https://anthropic-relay.example.com",
        apiKey: "sk-ant-opencode-key",
        defaultModel: "claude-sonnet-4",
        openCodeProtocol: "anthropic",
      }),
      "utf8"
    );
    let openCodeHeaders: Record<string, string> = {};
    const openCodeFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      openCodeHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-4" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const openCodeModels = await fetchManagedCustomApiModels("opencode", openCodeDir, { fetchImpl: openCodeFetch });
    expect(openCodeModels?.map((m) => m.id)).toContain("haoagent_custom/claude-sonnet-4");
    expect(openCodeHeaders["x-api-key"]).toBe("sk-ant-opencode-key");
    expect(openCodeHeaders["anthropic-version"]).toBe("2023-06-01");
    expect(openCodeHeaders.Authorization).toBeUndefined();

    const claudeDir = createTempDir();
    fs.writeFileSync(
      path.join(claudeDir, "custom-api.json"),
      JSON.stringify({
        baseUrl: "https://claude-relay.example.com",
        apiKey: "sk-ant-auth-token",
        defaultModel: "claude-sonnet-4",
        claudeAuthMode: "auth-token",
      }),
      "utf8"
    );
    let claudeHeaders: Record<string, string> = {};
    const claudeFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      claudeHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-4" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const claudeModels = await fetchManagedCustomApiModels("claude-sdk", claudeDir, { fetchImpl: claudeFetch });
    expect(claudeModels?.map((m) => m.id)).toEqual(["claude-sonnet-4"]);
    expect(claudeHeaders.Authorization).toBe("Bearer sk-ant-auth-token");
    expect(claudeHeaders["x-api-key"]).toBeUndefined();
  });

  it("falls back from Bearer to x-api-key on origin probes for Anthropic-style relays", async () => {
    const dir = createTempDir();
    fs.writeFileSync(
      path.join(dir, "custom-api.json"),
      JSON.stringify({
        baseUrl: "https://api.deepseek.com/anthropic",
        apiKey: "sk-ant-fallback",
        defaultModel: "deepseek-chat",
        openCodeProtocol: "anthropic",
      }),
      "utf8"
    );
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: target, headers });
      if (target === "https://api.deepseek.com/anthropic/v1/models") {
        return new Response("not found", { status: 404 });
      }
      if (target === "https://api.deepseek.com/v1/models") {
        if (headers.Authorization) return new Response("unauthorized", { status: 401 });
        return new Response(JSON.stringify({ data: [{ id: "deepseek-chat" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;
    const models = await fetchManagedCustomApiModels("opencode", dir, { fetchImpl: mockFetch });
    expect(models?.map((m) => m.label)).toContain("deepseek-chat");
    expect(calls[0].url).toBe("https://api.deepseek.com/anthropic/v1/models");
    expect(calls[0].headers["x-api-key"]).toBe("sk-ant-fallback");
    expect(calls[1].headers.Authorization).toBe("Bearer sk-ant-fallback");
    expect(calls[2].headers["x-api-key"]).toBe("sk-ant-fallback");
  });

  it("returns null when directory is not a managed custom-api account", async () => {
    const dir = createTempDir();
    expect(await fetchManagedCustomApiModels("codex-app", dir)).toBeNull();
  });
});
