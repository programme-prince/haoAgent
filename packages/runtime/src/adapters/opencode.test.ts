import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildOpenCodeModelOptions,
  buildOpenCodeRunArgs,
  buildOpenCodeStdinPrompt,
  formatOpenCodeModelArg,
  parseOpenCodeModelsOutput,
  readOpenCodeLocalMetadata,
  stripJsonComments,
} from "./opencode.js";

describe("OpenCode model discovery & variant helpers", () => {
  let tmpHome: string;

  beforeEach(async () => {
    tmpHome = await mkdtemp(path.join(os.tmpdir(), "haoagent-opencode-test-"));
    vi.stubEnv("XDG_CONFIG_HOME", "");
    vi.stubEnv("XDG_STATE_HOME", "");
    vi.stubEnv("XDG_CACHE_HOME", "");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(tmpHome, { recursive: true, force: true });
  });

  it("strips JSONC comments and trailing commas without corrupting URLs or string literals", () => {
    const raw = `{
      // OpenCode provider config
      "provider": {
        "custom": {
          "options": { "baseURL": "https://api.example.com/v1", "note": "keep [a, ] and {b, }" }, /* keep url */
          "models": { "gpt-6": { "name": "GPT 6", }, },
        },
      },
    }`;
    const parsed = JSON.parse(stripJsonComments(raw)) as {
      provider: {
        custom: {
          options: { baseURL: string; note: string };
          models: { "gpt-6": { name: string } };
        };
      };
    };
    expect(parsed.provider.custom.options.baseURL).toBe("https://api.example.com/v1");
    expect(parsed.provider.custom.options.note).toBe("keep [a, ] and {b, }");
    expect(parsed.provider.custom.models["gpt-6"].name).toBe("GPT 6");
  });

  it("parses and deduplicates provider/model IDs from `opencode models` stdout", () => {
    const stdout = [
      "\x1b[32mopencode/deepseek-v4.1-flash-free\x1b[0m",
      "deepseek/deepseek-v4-pro",
      "opencode/deepseek-v4.1-flash-free",
      "not a model line",
      "invalid-without-slash",
      "qingyangwanxi/gpt-6.2-sol",
    ].join("\r\n");

    expect(parseOpenCodeModelsOutput(stdout)).toEqual([
      "opencode/deepseek-v4.1-flash-free",
      "deepseek/deepseek-v4-pro",
      "qingyangwanxi/gpt-6.2-sol",
    ]);
  });

  it("enriches discovered OpenCode models with catalog labels, efforts, defaults, and favorites", async () => {
    await mkdir(path.join(tmpHome, ".config", "opencode"), { recursive: true });
    await mkdir(path.join(tmpHome, ".local", "state", "opencode"), { recursive: true });
    await mkdir(path.join(tmpHome, ".cache", "opencode"), { recursive: true });

    await writeFile(
      path.join(tmpHome, ".config", "opencode", "opencode.jsonc"),
      `{
        // custom provider
        "provider": {
          "qingyangwanxi": {
            "name": "Qingyang",
            "models": {
              "gpt-6.2-sol": { "name": "GPT-6.2 Sol" }
            }
          }
        }
      }`,
      "utf8"
    );

    await writeFile(
      path.join(tmpHome, ".local", "state", "opencode", "model.json"),
      JSON.stringify({
        recent: [{ providerID: "opencode", modelID: "deepseek-v4.1-flash-free" }],
        favorite: [{ providerID: "deepseek", modelID: "deepseek-v4-pro" }],
        variant: { "opencode/deepseek-v4.1-flash-free": "high" },
      }),
      "utf8"
    );

    await writeFile(
      path.join(tmpHome, ".cache", "opencode", "models.json"),
      JSON.stringify({
        opencode: {
          name: "OpenCode",
          models: {
            "deepseek-v4.1-flash-free": {
              name: "DeepSeek V4.1 Flash Free",
              description: "Fast reasoning model",
              reasoning: true,
              reasoning_options: [
                { type: "toggle" },
                { type: "effort", values: ["low", "high", "max"] },
              ],
            },
          },
        },
        deepseek: {
          name: "DeepSeek",
          models: {
            "deepseek-v4-pro": {
              name: "DeepSeek V4 Pro",
              reasoning: true,
              reasoning_options: [
                { type: "effort", values: ["minimal", "low", "medium", "high", "xhigh", "max"] },
              ],
            },
          },
        },
      }),
      "utf8"
    );

    const meta = readOpenCodeLocalMetadata(tmpHome);
    const models = buildOpenCodeModelOptions(
      [
        "qingyangwanxi/gpt-6.2-sol",
        "deepseek/deepseek-v4-pro",
        "opencode/deepseek-v4.1-flash-free",
      ],
      meta
    );

    // Default model sorted first, then favorite, then remaining
    expect(models.map((m) => m.id)).toEqual([
      "opencode/deepseek-v4.1-flash-free",
      "deepseek/deepseek-v4-pro",
      "qingyangwanxi/gpt-6.2-sol",
    ]);

    expect(models[0]).toMatchObject({
      id: "opencode/deepseek-v4.1-flash-free",
      label: "DeepSeek V4.1 Flash Free",
      description: "Fast reasoning model",
      isDefault: true,
      reasoningEfforts: ["low", "high", "max"],
      defaultReasoningEffort: "high",
    });

    expect(models[1]).toMatchObject({
      id: "deepseek/deepseek-v4-pro",
      label: "DeepSeek V4 Pro",
      reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      defaultReasoningEffort: "medium",
    });

    expect(models[2]).toMatchObject({
      id: "qingyangwanxi/gpt-6.2-sol",
      label: "GPT-6.2 Sol",
      description: "Qingyang · qingyangwanxi/gpt-6.2-sol",
    });
  });

  it("formats `--model provider/model#variant` only when the effort is supported", () => {
    expect(
      formatOpenCodeModelArg("opencode/deepseek-v4.1-flash-free", "high", ["low", "high", "max"])
    ).toBe("opencode/deepseek-v4.1-flash-free#high");

    expect(
      formatOpenCodeModelArg("opencode/deepseek-v4.1-flash-free", "medium", ["low", "high", "max"])
    ).toBe("opencode/deepseek-v4.1-flash-free");

    expect(
      formatOpenCodeModelArg("opencode/deepseek-v4.1-flash-free#max", "low", ["low", "high", "max"])
    ).toBe("opencode/deepseek-v4.1-flash-free#max");

    expect(formatOpenCodeModelArg("qingyangwanxi/gpt-6.2-sol", "high", undefined)).toBe(
      "qingyangwanxi/gpt-6.2-sol"
    );
  });

  it("builds argv without user prompt and enables --auto/--thinking for headless runs", () => {
    const args = buildOpenCodeRunArgs({
      modelArg: "opencode/deepseek-v4.1-flash-free#high",
      externalSessionId: "ses_123",
      approvalPolicy: "auto-safe",
    });
    expect(args).toEqual([
      "run",
      "--format",
      "json",
      "--thinking",
      "--auto",
      "--model",
      "opencode/deepseek-v4.1-flash-free#high",
      "--session",
      "ses_123",
    ]);

    const askAllArgs = buildOpenCodeRunArgs({ approvalPolicy: "ask-all" });
    expect(askAllArgs).not.toContain("--auto");
  });

  it("prepends systemPrompt only on the first turn and keeps resumed turns focused on user prompt", () => {
    expect(buildOpenCodeStdinPrompt("审查代码改动", "你是 maomao\n工作区规则", false)).toBe(
      "你是 maomao\n工作区规则\n\n---\n\n审查代码改动"
    );
    expect(buildOpenCodeStdinPrompt("审查代码改动", "你是 maomao\n工作区规则", true)).toBe(
      "审查代码改动"
    );
  });
});
