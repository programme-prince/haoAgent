import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  extractClaudeEffortOptions,
  parseClaudeProvider,
  readClaudeLocalModels,
} from "./claude-sdk.js";
import { stripProviderSuffix } from "../routing-gateway.js";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn() }));

// Router setups (magpie / one-api / LiteLLM) expose models as `provider/model`,
// so the picker can group them by upstream provider instead of one flat list.
it("derives the upstream provider from a routed model id", () => {
  expect(parseClaudeProvider("deepseek/deepseek-flash[1m]")).toEqual({
    providerId: "deepseek",
    providerLabel: "DeepSeek",
  });
  expect(parseClaudeProvider("trae-cn/glm-5.3[1m]")).toEqual({
    providerId: "trae-cn",
    providerLabel: "Trae CN",
  });
  expect(parseClaudeProvider("zcode/GLM-5.4")).toEqual({
    providerId: "zcode",
    providerLabel: "ZCode",
  });
  // `group/<name>` is a router routing group; the label comes from detection, not the name.
  expect(parseClaudeProvider("group/trae[1m]")).toEqual({
    providerId: "group",
    providerLabel: "Routing group",
  });
  expect(parseClaudeProvider("group/trae[1m]", "Magpie")).toEqual({
    providerId: "group",
    providerLabel: "Magpie",
  });
});

it("falls back to the raw prefix for unknown providers", () => {
  expect(parseClaudeProvider("openrouter/moonshotai/kimi-k2")).toEqual({
    providerId: "openrouter",
    providerLabel: "openrouter",
  });
});

it("treats unprefixed model ids as Anthropic models", () => {
  expect(parseClaudeProvider("sonnet")).toEqual({
    providerId: "anthropic",
    providerLabel: "Anthropic",
  });
  expect(parseClaudeProvider("claude-opus-4-1")).toEqual({
    providerId: "anthropic",
    providerLabel: "Anthropic",
  });
});

it("ignores a trailing slash", () => {
  expect(parseClaudeProvider("sonnet/").providerId).toBe("anthropic");
});

// Labels such as `DeepSeek V4 Pro · DeepSeek` repeat the provider that the group
// header already shows, so the suffix is dropped when it matches.
it("drops a provider suffix that matches the model's provider", () => {
  expect(stripProviderSuffix("DeepSeek V4 Pro · DeepSeek", parseClaudeProvider("deepseek/deepseek-v4-pro[1m]"))).toBe(
    "DeepSeek V4 Pro"
  );
  expect(
    stripProviderSuffix("DeepSeek-V4.1-Flash (Max) · Trae CN", parseClaudeProvider("trae-cn/deepseek-v4.1-flash-max[1m]"))
  ).toBe("DeepSeek-V4.1-Flash (Max)");
  expect(stripProviderSuffix("Agnes 2.5 Flash · agnes", parseClaudeProvider("agnes/agnes-2.5-flash"))).toBe(
    "Agnes 2.5 Flash"
  );
  expect(stripProviderSuffix("GLM-5.4 · ZCode", parseClaudeProvider("zcode/GLM-5.4"))).toBe("GLM-5.4");
  expect(
    stripProviderSuffix("Trae · routing group", parseClaudeProvider("group/trae[1m]"))
  ).toBe("Trae");
});

it("keeps labels whose suffix names a different provider or no provider", () => {
  expect(stripProviderSuffix("GLM-5.4 · ZCode", parseClaudeProvider("deepseek/deepseek-flash[1m]"))).toBe(
    "GLM-5.4 · ZCode"
  );
  expect(stripProviderSuffix("DeepSeek V4 Pro", parseClaudeProvider("deepseek/deepseek-flash[1m]"))).toBe(
    "DeepSeek V4 Pro"
  );
  expect(stripProviderSuffix("· DeepSeek", parseClaudeProvider("deepseek/deepseek-flash[1m]"))).toBe("· DeepSeek");
});

it("supports the pipe separator and keeps a multi-segment label intact", () => {
  expect(stripProviderSuffix("Trae | Trae CN", parseClaudeProvider("trae-cn/trae[1m]"))).toBe("Trae");
  expect(stripProviderSuffix("A · B · DeepSeek", parseClaudeProvider("deepseek/deepseek-flash[1m]"))).toBe("A · B");
});

it("extracts per-model Claude effort options respecting supportsEffort and supportsThinkingOff", () => {
  expect(
    extractClaudeEffortOptions({
      value: "sonnet",
      supportsEffort: true,
      supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
      supportsThinkingOff: true,
    })
  ).toEqual([
    { id: "none", description: "Disable extended thinking" },
    { id: "low" },
    { id: "medium" },
    { id: "high" },
    { id: "xhigh" },
    { id: "max" },
  ]);

  // Models with supportsThinkingOff === false (e.g. fable) must NOT expose `none`
  expect(
    extractClaudeEffortOptions({
      value: "fable",
      supportsEffort: true,
      supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
      supportsThinkingOff: false,
    })
  ).toEqual([{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }, { id: "max" }]);

  // Models with supportsEffort === false expose no effort options
  expect(
    extractClaudeEffortOptions({
      value: "legacy-haiku",
      supportsEffort: false,
      supportedEffortLevels: [],
    })
  ).toEqual([]);
});

it("prefers env.ANTHROPIC_MODEL over settings.model when reading local Claude models", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-claude-models-"));
  try {
    fs.writeFileSync(
      path.join(dir, "settings.json"),
      JSON.stringify({
        model: "claude-sonnet-4-6",
        env: {
          ANTHROPIC_BASE_URL: "http://localhost:3425/api",
          ANTHROPIC_AUTH_TOKEN: "test-token",
          ANTHROPIC_MODEL: "group/coding",
        },
      })
    );
    const models = await readClaudeLocalModels(undefined, { CLAUDE_CONFIG_DIR: dir });
    expect(models[0]).toMatchObject({ id: "group/coding", isDefault: true });
    expect(models.find((m) => m.id === "claude-sonnet-4-6")).toBeUndefined();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
