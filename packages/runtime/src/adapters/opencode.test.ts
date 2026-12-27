import http from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReasoningEffort, RuntimeEvent } from "@haoagent/shared";
import { CUSTOM_OPENCODE_PROVIDER_ID } from "../shared/custom-api-models.js";
import {
  applyOpenCodeGatewayNames,
  buildOpenCodeMcpConfigs,
  buildOpenCodeModelOptions,
  buildOpenCodeRunArgs,
  buildOpenCodeSessionPermissions,
  buildOpenCodeStdinPrompt,
  formatOpenCodeModelArg,
  mapOpenCodeFormToUserQuestions,
  mapUserQuestionAnswersToFormAnswer,
  OpenCodeServerSession,
  parseOpenCodeModelRef,
  parseOpenCodeLiveModels,
  parseOpenCodeLiveProviders,
  parseOpenCodeModelsOutput,
  parseUnifiedDiffLines,
  readOpenCodeLocalMetadata,
  readOpenCodeTimings,
  resolveOpenCodeUsageModel,
  SseEventParser,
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
                { type: "effort", values: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] },
              ],
            },
            "plain-chat": {
              name: "Plain Chat",
              reasoning: false,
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
        "deepseek/plain-chat",
        "opencode/deepseek-v4.1-flash-free",
      ],
      meta
    );

    // Default model sorted first, then favorite, then remaining
    expect(models.map((m) => m.id)).toEqual([
      "opencode/deepseek-v4.1-flash-free",
      "deepseek/deepseek-v4-pro",
      "qingyangwanxi/gpt-6.2-sol",
      "deepseek/plain-chat",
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
      reasoningEfforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
      defaultReasoningEffort: "medium",
    });

    expect(models[2]).toMatchObject({
      id: "qingyangwanxi/gpt-6.2-sol",
      label: "GPT-6.2 Sol",
      description: "Qingyang · qingyangwanxi/gpt-6.2-sol",
    });

    // Models with reasoning: false explicitly advertise empty reasoningEfforts and no fake default
    expect(models[3]).toMatchObject({
      id: "deepseek/plain-chat",
      label: "Plain Chat",
      reasoningEfforts: [],
    });
    expect(models[3].defaultReasoningEffort).toBeUndefined();
  });

  it("detects a local router from the provider baseURL instead of its user-chosen name", async () => {
    const cfgDir = path.join(tmpHome, ".config", "opencode");
    await mkdir(cfgDir, { recursive: true });
    await writeFile(
      path.join(cfgDir, "opencode.json"),
      JSON.stringify({
        provider: {
          custom: {
            name: "custom",
            options: { baseURL: "http://127.0.0.1:3901/v1" },
            models: { "deepseek/deepseek-flash": { name: "DeepSeek Flash" } },
          },
        },
      }),
      "utf8"
    );
    const meta = readOpenCodeLocalMetadata(tmpHome);
    expect(meta.providerBaseUrls).toEqual({ custom: "http://127.0.0.1:3901/v1" });

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === "http://127.0.0.1:3901/") {
        return new Response(JSON.stringify({ name: "magpie", models: 21 }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await applyOpenCodeGatewayNames(meta);
    } finally {
      vi.unstubAllGlobals();
    }

    expect(meta.gatewayLabels).toEqual({ custom: "Magpie" });
    // The live catalog reports the user-chosen name (`custom`); the detected router wins.
    const live = { providerNames: { custom: "custom" }, models: {} };
    const models = buildOpenCodeModelOptions(["custom/deepseek/deepseek-flash"], meta, live);
    expect(models[0]).toMatchObject({
      id: "custom/deepseek/deepseek-flash",
      providerId: "custom",
      providerLabel: "Magpie",
    });
  });

  it("prefers the live server catalog so model names are never stale or provider-ambiguous", () => {
    const staleMeta = {
      defaultModel: "opencode/deepseek-v4.1-flash-free",
      favorites: new Set<string>(),
      variants: {},
      providerNames: { opencode: "OpenCode", deepseek: "DeepSeek" },
      catalogModels: {
        "opencode/deepseek-v4.1-flash-free": { name: "DeepSeek V4.1 Flash Free" },
        "deepseek/deepseek-flash": { name: "DeepSeek V4.1 Flash 1017", isFree: true, costLabel: "free" },
      },
      customModelIds: [],
    };

    const live = {
      providerNames: { opencode: "OpenCode", deepseek: "DeepSeek" },
      models: {
        "opencode/deepseek-v4.1-flash-free": {
          id: "opencode/deepseek-v4.1-flash-free",
          providerId: "opencode",
          name: "DeepSeek V4.1 Flash 1214 Free",
          reasoningEfforts: ["low", "high", "max"] as ReasoningEffort[],
        },
        "deepseek/deepseek-flash": {
          id: "deepseek/deepseek-flash",
          providerId: "deepseek",
          name: "DeepSeek V4.1 Flash 1214",
          costLabel: "$0.2/$0.6",
        },
      },
    };

    const models = buildOpenCodeModelOptions(
      ["opencode/deepseek-v4.1-flash-free", "deepseek/deepseek-flash"],
      staleMeta,
      live
    );

    expect(models[0]).toMatchObject({
      id: "opencode/deepseek-v4.1-flash-free",
      label: "DeepSeek V4.1 Flash 1214 Free",
      providerId: "opencode",
      providerLabel: "OpenCode",
      reasoningEfforts: ["low", "high", "max"],
      isDefault: true,
    });
    expect(models[1]).toMatchObject({
      id: "deepseek/deepseek-flash",
      label: "DeepSeek V4.1 Flash 1214",
      providerId: "deepseek",
      providerLabel: "DeepSeek",
      costLabel: "$0.2/$0.6",
    });
    expect(models[1].isFree).not.toBe(true);
  });

  it("parses live `/api/model` + `/api/provider` payloads defensively", () => {
    const models = parseOpenCodeLiveModels({
      location: { directory: "D:\\workspace" },
      data: [
        {
          id: "deepseek-v4.1-flash-free",
          modelID: "deepseek-v4.1-flash-free",
          providerID: "opencode",
          name: "DeepSeek V4.1 Flash 1214 Free",
          enabled: true,
          limit: { context: 200000 },
          variants: [
            { id: "low", settings: { reasoningEffort: "low" } },
            { id: "max", settings: { reasoningEffort: "max" } },
          ],
        },
        { id: "hidden-model", modelID: "hidden-model", providerID: "opencode", enabled: false },
      ],
    });

    expect(Object.keys(models)).toEqual(["opencode/deepseek-v4.1-flash-free"]);
    expect(models["opencode/deepseek-v4.1-flash-free"]).toMatchObject({
      providerId: "opencode",
      name: "DeepSeek V4.1 Flash 1214 Free",
      contextLimit: 200000,
      reasoningEfforts: ["low", "max"],
    });

    expect(parseOpenCodeLiveProviders({ data: [{ id: "opencode", name: "OpenCode" }] })).toEqual({
      opencode: "OpenCode",
    });
    // Unknown payload shapes must not throw.
    expect(parseOpenCodeLiveModels("nope")).toEqual({});
    expect(parseOpenCodeLiveProviders(null)).toEqual({});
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

  it("resolves OpenCode step-finish model from event payload, opencode.db message row, or fallback", () => {
    const dbPath = path.join(tmpHome, "opencode.db");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(
        `CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)`
      );
      db.prepare(`INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)`).run(
        "msg_1",
        "ses_1",
        1000,
        JSON.stringify({
          role: "assistant",
          providerID: "qingyangwanxi",
          modelID: "gpt-6.2-sol",
        })
      );
    } finally {
      db.close();
    }

    // 1. Direct payload modelID/providerID wins
    expect(
      resolveOpenCodeUsageModel({
        parsed: { type: "step_finish" },
        part: { type: "step-finish", providerID: "opencode", modelID: "deepseek-v4.1-flash-free" },
        dbPath,
      })
    ).toBe("opencode/deepseek-v4.1-flash-free");

    // 2. When step-finish omits modelID (real OpenCode CLI v2 behavior), look up by messageID in opencode.db
    const cache = new Map<string, string>();
    expect(
      resolveOpenCodeUsageModel({
        parsed: { type: "step_finish", sessionID: "ses_1" },
        part: { type: "step-finish", messageID: "msg_1" },
        sessionId: "ses_1",
        fallbackModel: "opencode/default",
        cache,
        dbPath,
      })
    ).toBe("qingyangwanxi/gpt-6.2-sol");
    expect(cache.get("msg_1")).toBe("qingyangwanxi/gpt-6.2-sol");

    // 3. Session fallback when messageID is absent
    expect(
      resolveOpenCodeUsageModel({
        parsed: { type: "step_finish", sessionID: "ses_1" },
        part: { type: "step-finish" },
        sessionId: "ses_1",
        dbPath,
      })
    ).toBe("qingyangwanxi/gpt-6.2-sol");

    // 4. Fallback model when DB doesn't have the session
    expect(
      resolveOpenCodeUsageModel({
        parsed: { type: "step_finish" },
        part: { type: "step-finish" },
        sessionId: "ses_missing",
        fallbackModel: "opencode/deepseek-v4.1-flash-free",
        dbPath,
      })
    ).toBe("opencode/deepseek-v4.1-flash-free");
  });

  it("maps models, permissions, MCP configs, diffs, SSE frames, and forms cleanly", () => {
    expect(parseOpenCodeModelRef("opencode/hy4-flash-free", "high", ["low", "high"])).toEqual({
      providerID: "opencode",
      id: "hy4-flash-free",
      variant: "high",
    });
    expect(buildOpenCodeSessionPermissions("full-auto")).toEqual([
      { action: "*", resource: "*", effect: "allow" },
    ]);
    expect(buildOpenCodeSessionPermissions("ask-all").some((r) => r.action === "edit" && r.effect === "ask")).toBe(true);

    const mcps = buildOpenCodeMcpConfigs([
      {
        name: "haoagent-hub",
        transport: "http",
        url: "http://127.0.0.1:18790/mcp",
        headers: { Authorization: "Bearer tok" },
      },
      {
        name: "fs-tools",
        transport: "stdio",
        command: "node",
        args: ["server.js"],
        env: { FOO: "bar" },
      },
    ]);
    expect(mcps).toEqual([
      {
        name: "haoagent-hub",
        config: {
          type: "remote",
          url: "http://127.0.0.1:18790/mcp",
          headers: { Authorization: "Bearer tok" },
          oauth: false,
        },
      },
      {
        name: "fs-tools",
        config: {
          type: "local",
          command: ["node", "server.js"],
          environment: { FOO: "bar" },
        },
      },
    ]);

    expect(
      parseUnifiedDiffLines(
        "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;\n"
      )
    ).toEqual(["@@ -1,1 +1,2 @@", " const a = 1;", "+const b = 2;"]);

    const parser = new SseEventParser();
    expect(parser.feed("event: session.text.delta\ndata: {\"a\":1}\n\n")).toEqual([
      { event: "session.text.delta", data: "{\"a\":1}" },
    ]);

    const { questions, fieldByQuestion } = mapOpenCodeFormToUserQuestions({
      id: "frm_1",
      sessionID: "ses_1",
      title: "部署选项",
      fields: [
        {
          key: "env",
          title: "目标环境",
          type: "string",
          options: [{ value: "prod", label: "生产环境" }, { value: "staging", label: "预发环境" }],
        },
        { key: "confirm", title: "是否覆盖", type: "boolean" },
        {
          key: "targets",
          title: "构建目标",
          type: "multiselect",
          options: [{ value: "win", label: "Windows" }, { value: "mac", label: "macOS" }],
        },
      ],
    });
    expect(questions).toHaveLength(3);
    expect(
      mapUserQuestionAnswersToFormAnswer(fieldByQuestion, {
        目标环境: "生产环境",
        是否覆盖: "是",
        构建目标: "Windows, macOS",
      })
    ).toEqual({ env: "prod", confirm: true, targets: ["win", "mac"] });
  });

  it("drives OpenCodeServerSession over HTTP+SSE with MCP, permissions, forms, diffs, compaction, retries, and usage", async () => {
    vi.stubEnv("XDG_STATE_HOME", tmpHome);
    vi.stubEnv("XDG_CACHE_HOME", tmpHome);
    vi.stubEnv("XDG_CONFIG_HOME", tmpHome);
    const sampleFile = path.join(tmpHome, "notes.txt");
    await writeFile(sampleFile, "hello attachment", "utf8");

    const receivedRequests: Array<{ method: string; url: string; body: unknown }> = [];
    let sseRes: http.ServerResponse | undefined;
    const sendSse = (type: string, data: Record<string, unknown>) => {
      sseRes?.write(`event: ${type}\ndata: ${JSON.stringify({ id: "ev_1", created: Date.now(), type, data })}\n\n`);
    };

    const server = http.createServer((req, res) => {
      const url = req.url || "";
      const method = req.method || "GET";
      if (method === "GET" && url === "/api/event") {
        res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "keep-alive" });
        sseRes = res;
        sendSse("server.connected", {});
        return;
      }
      let rawBody = "";
      req.on("data", (c) => {
        rawBody += c.toString("utf8");
      });
      req.on("end", () => {
        const body = rawBody ? JSON.parse(rawBody) : null;
        receivedRequests.push({ method, url, body });

        if (method === "PUT" && url.startsWith("/api/experimental/mcp/")) {
          res.writeHead(204);
          res.end();
          return;
        }
        if (method === "POST" && url === "/api/session") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: { id: "ses_live_1" } }));
          return;
        }
        if (method === "PUT" && url === "/api/experimental/session/ses_live_1/instructions/entries/haoagent-system") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (method === "GET" && url === "/api/session/ses_live_1/diff") {
          const hasEdited = receivedRequests.some((r) => r.url.endsWith("/prompt"));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: hasEdited
                ? [
                    {
                      file: "src/app.ts",
                      patch: "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,2 @@\n const x = 1;\n+const y = 2;\n",
                      additions: 1,
                      deletions: 0,
                      status: "modified",
                    },
                  ]
                : [],
            })
          );
          return;
        }
        if (method === "POST" && url === "/api/session/ses_live_1/prompt") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          // Stream full lifecycle events over SSE
          setTimeout(() => {
            sendSse("session.step.started", {
              sessionID: "ses_live_1",
              assistantMessageID: "msg_1",
              agent: "build",
              model: { providerID: "opencode", id: "hy4-flash-free" },
              started: Date.now(),
            });
            sendSse("session.retry.scheduled", {
              sessionID: "ses_live_1",
              assistantMessageID: "msg_1",
              attempt: 1,
              at: Date.now() + 2000,
              error: { type: "APIError", message: "rate limited", status: 429 },
            });
            sendSse("session.reasoning.delta", {
              sessionID: "ses_live_1",
              assistantMessageID: "msg_1",
              ordinal: 0,
              delta: "思考中...",
            });
            sendSse("session.tool.input.started", {
              sessionID: "ses_live_1",
              assistantMessageID: "msg_1",
              id: "call_todo",
              name: "todowrite",
            });
            sendSse("session.tool.called", {
              sessionID: "ses_live_1",
              assistantMessageID: "msg_1",
              id: "call_todo",
              input: { todos: [{ content: "修改文件", status: "in_progress" }] },
              executed: false,
            });
            sendSse("session.tool.input.started", {
              sessionID: "ses_live_1",
              assistantMessageID: "msg_1",
              id: "call_edit",
              name: "edit",
            });
            sendSse("session.tool.called", {
              sessionID: "ses_live_1",
              assistantMessageID: "msg_1",
              id: "call_edit",
              input: { filePath: "src/app.ts" },
              executed: false,
            });
            sendSse("permission.asked", {
              id: "per_1",
              sessionID: "ses_live_1",
              action: "edit",
              resources: ["src/app.ts"],
            });
          }, 15);
          return;
        }
        if (method === "POST" && url === "/api/session/ses_live_1/permission/per_1/reply") {
          res.writeHead(204);
          res.end();
          setTimeout(() => {
            sendSse("session.tool.success", {
              sessionID: "ses_live_1",
              assistantMessageID: "msg_1",
              id: "call_edit",
              content: [{ type: "text", text: "edited src/app.ts" }],
              executed: true,
            });
            sendSse("form.created", {
              form: {
                id: "frm_1",
                sessionID: "ses_live_1",
                title: "确认发布？",
                fields: [{ key: "go", title: "是否发布", type: "boolean" }],
              },
            });
          }, 15);
          return;
        }
        if (method === "POST" && url === "/api/session/ses_live_1/form/frm_1/reply") {
          res.writeHead(204);
          res.end();
          setTimeout(() => {
            sendSse("session.compaction.ended", {
              sessionID: "ses_live_1",
              reason: "auto",
              text: "summary",
            });
            sendSse("session.text.delta", {
              sessionID: "ses_live_1",
              assistantMessageID: "msg_1",
              ordinal: 0,
              delta: "已完成修改",
            });
            sendSse("session.step.ended", {
              sessionID: "ses_live_1",
              assistantMessageID: "msg_1",
              finish: "stop",
              cost: 0,
              tokens: { input: 1000, output: 200, reasoning: 50, cache: { read: 500, write: 0 } },
            });
            sendSse("session.execution.succeeded", { sessionID: "ses_live_1" });
          }, 15);
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const session = new OpenCodeServerSession(
      {
        botId: "haohao",
        botName: "haohao",
        channelId: "ch_1",
        cwd: tmpHome,
        systemPrompt: "你是测试助手",
        mcpServers: [
          {
            name: "haoagent-hub",
            transport: "http",
            url: "http://127.0.0.1:18790/mcp",
            headers: { Authorization: "Bearer secret" },
          },
        ],
        runtimeConfig: { model: "opencode/hy4-flash-free", reasoningEffort: "high" },
        approvalPolicy: "ask-all",
      },
      {
        baseUrl: `http://127.0.0.1:${addr.port}`,
        authHeader: "Basic test",
        close: () => {},
      }
    );

    try {
      await session.init();
      const events: RuntimeEvent[] = [];
      for await (const ev of session.sendTurn("请帮我修改代码", [{ type: "file", path: sampleFile, name: "notes.txt" }])) {
        events.push(ev);
        if (ev.type === "approval_request") {
          if (ev.actionType === "human_input") {
            await session.resolveApproval(ev.approvalId, "allow", undefined, { 是否发布: "是" });
          } else {
            await session.resolveApproval(ev.approvalId, "allow");
          }
        }
      }

      // Verify MCP & instructions & attachments were sent
      expect(receivedRequests.some((r) => r.method === "PUT" && r.url === "/api/experimental/mcp/haoagent-hub")).toBe(true);
      const createReq = receivedRequests.find((r) => r.method === "POST" && r.url === "/api/session");
      expect((createReq?.body as { model?: unknown })?.model).toEqual({
        providerID: "opencode",
        id: "hy4-flash-free",
      });
      expect(
        receivedRequests.some(
          (r) =>
            r.method === "PUT" &&
            r.url === "/api/experimental/session/ses_live_1/instructions/entries/haoagent-system"
        )
      ).toBe(true);
      const promptReq = receivedRequests.find((r) => r.url === "/api/session/ses_live_1/prompt");
      expect((promptReq?.body as { files?: unknown[] })?.files).toHaveLength(1);

      // Verify events emitted
      expect(events.some((e) => e.type === "runtime_notice" && e.message.includes("429"))).toBe(true);
      expect(events.some((e) => e.type === "thought_delta" && e.text === "思考中...")).toBe(true);
      expect(events.some((e) => e.type === "plan_update" && e.steps[0]?.title === "修改文件")).toBe(true);
      expect(events.some((e) => e.type === "compaction")).toBe(true);
      expect(
        events.some(
          (e) =>
            e.type === "tool_call" &&
            e.toolCall.callId === "call_edit" &&
            e.toolCall.filePatch?.path === "src/app.ts" &&
            e.toolCall.filePatch.lines.includes("+const y = 2;")
        )
      ).toBe(true);
      expect(
        events.some(
          (e) =>
            e.type === "usage" &&
            e.usage.model === "opencode/hy4-flash-free" &&
            e.usage.input === 1500 &&
            e.usage.output === 250 &&
            e.usage.cached === 500
        )
      ).toBe(true);
      const complete = events.find((e) => e.type === "turn_complete");
      expect(complete).toMatchObject({ stopReason: "end_turn", finalText: "已完成修改" });
    } finally {
      await session.close();
      sseRes?.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  type SendSse = (type: string, data?: Record<string, unknown>) => void;

  it.each([true, false])("checks OpenCode's deny-all permissions and cleans up only the fresh side session (ack %s)", async ack => {
    const calls: string[] = [];
    const server = http.createServer((req, res) => {
      calls.push(`${req.method} ${req.url}`);
      if (req.url === "/api/event") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write("event: server.connected\ndata: {}\n\n");
        return;
      }
      let body = "";
      req.on("data", c => { body += c; });
      req.on("end", () => {
        if (req.url !== "/api/session") return res.writeHead(204).end();
        const { permissions } = JSON.parse(body);
        expect(permissions).toEqual([{ action: "*", resource: "*", effect: "deny" }]);
        res.end(JSON.stringify({ data: { id: "side", permissions: ack ? permissions : [] } }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const session = new OpenCodeServerSession({
      botId: "test", botName: "test", channelId: "side", cwd: tmpHome, systemPrompt: "readonly",
      reviewOnly: true, resumeExternalSessionId: "main", approvalPolicy: "full-auto", runtimeConfig: {},
      mcpServers: [{ name: "ignored", transport: "stdio", command: "ignored" }],
    }, { baseUrl: `http://127.0.0.1:${port}`, authHeader: "Basic test", close() {} });
    try {
      if (ack) await session.init();
      else await expect(session.init()).rejects.toThrow("禁用工具");
    } finally {
      await session.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    expect(calls).toEqual(["GET /api/event", "POST /api/session", "DELETE /api/session/side"]);
  });

  it.each([
    { lookupStatus: 404, returnedId: undefined, patchStatus: undefined, error: "无法恢复原会话" },
    { lookupStatus: 200, returnedId: "ses_other", patchStatus: undefined, error: "无法恢复原会话" },
    { lookupStatus: 200, returnedId: "ses_original", patchStatus: 403, error: "无法为原会话应用当前审批策略" },
  ])("strict OpenCode resume rejects a $lookupStatus lookup and $patchStatus permission result without creating a session", async ({
    lookupStatus, returnedId, patchStatus, error,
  }) => {
    const calls: string[] = [];
    const server = http.createServer((req, res) => {
      req.resume();
      calls.push(req.method + " " + req.url);
      if (req.url === "/api/event") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write("event: server.connected\ndata: {}\n\n");
      } else if (req.method === "GET" && req.url === "/api/session/ses_original") {
        res.writeHead(lookupStatus).end(JSON.stringify({ data: { id: returnedId } }));
      } else if (req.method === "PATCH" && req.url === "/api/session/ses_original") {
        res.writeHead(patchStatus ?? 500).end();
      } else if (req.method === "POST" && req.url === "/api/session") {
        res.end(JSON.stringify({ data: { id: "ses_replacement" } }));
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const session = new OpenCodeServerSession({
      botId: "test", botName: "test", channelId: "history", cwd: tmpHome, systemPrompt: "", mcpServers: [],
      resumeExternalSessionId: "ses_original", requireNativeResume: true,
      approvalPolicy: "ask-all", runtimeConfig: { model: "test/model" },
    }, { baseUrl: "http://127.0.0.1:" + port, authHeader: "Basic test", close() {} });
    try {
      await expect(session.init()).rejects.toThrow(error);
      expect(session.externalSessionId).toBe("ses_original");
    } finally {
      await session.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    expect(calls).toEqual([
      "GET /api/event", "GET /api/session/ses_original",
      ...(patchStatus !== undefined ? ["PATCH /api/session/ses_original"] : []),
    ]);
  });

  async function runToolStream(
    onPrompt: (send: SendSse) => void,
    onOutput?: (cursor: number) => { output: string; cursor: number; size: number },
    onDelta?: (send: SendSse, delta: string) => void
  ) {
    let stream: http.ServerResponse | undefined;
    const send: SendSse = (type, data) => {
      const payload = { type, data: { sessionID: "ses_cmd", ...data } };
      stream?.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    const server = http.createServer((req, res) => {
      req.resume();
      if (req.url === "/api/event") {
        stream = res;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        send("server.connected");
      } else if (req.url === "/api/session") {
        res.end(JSON.stringify({ data: { id: "ses_cmd" } }));
      } else if (req.url === "/api/session/ses_cmd/prompt") {
        res.end("{}");
        onPrompt(send);
      } else if (req.url?.startsWith("/api/shell/sh_1/output?cursor=") && onOutput) {
        res.end(JSON.stringify({ data: onOutput(Number(req.url.split("=")[1])) }));
      } else {
        res.writeHead(204).end();
      }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const session = new OpenCodeServerSession(
      {
        botId: "haohao", botName: "haohao", channelId: "ch_cmd", cwd: tmpHome,
        systemPrompt: "", mcpServers: [], runtimeConfig: {}, approvalPolicy: "full-auto",
      },
      { baseUrl: `http://127.0.0.1:${port}`, authHeader: "Basic test", close: () => {} }
    );
    try {
      await session.init();
      const events: RuntimeEvent[] = [];
      for await (const ev of session.sendTurn("run")) {
        events.push(ev);
        if (ev.type === "tool_output") onDelta?.(send, ev.delta);
      }
      return events;
    } finally {
      await session.close();
      stream?.end();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }

  it("clears an OpenCode plan only after an empty TodoWrite succeeds", async () => {
    const events = await runToolStream(send => {
      send("session.tool.called", { id: "failed", name: "todowrite", input: { todos: [] } });
      send("session.tool.failed", { id: "failed", error: { message: "denied" } });
      send("session.tool.called", { id: "ok", name: "todowrite", input: { todos: [] } });
      send("session.tool.success", { id: "ok", content: [] });
      send("session.execution.succeeded");
    });
    expect(events.filter(e => e.type === "plan_update")).toEqual([{ type: "plan_update", steps: [] }]);
    expect(events[events.findIndex(e => e.type === "plan_update") - 1]).toMatchObject({
      type: "tool_call", toolCall: { callId: "ok", status: "completed" },
    });
  });

  it("pairs OpenCode streamed time with the matching step and keeps compaction separate", async () => {
    const events = await runToolStream(send => {
      const tokens = { input: 100, output: 414, reasoning: 485 };
      send("session.step.started", { assistantMessageID: "msg_a" });
      send("session.tool.called", { id: "tool", name: "test" });
      const end = { assistantMessageID: "msg_a", tokens, time: { firstToken: 1000, streamed: 3569, completed: 4454 } };
      send("session.step.ended", end);
      send("session.next.step.ended", end);
      send("session.compaction.started", {});
      send("session.compaction.ended", { tokens });
      send("session.step.started", { assistantMessageID: "msg_b" });
      send("session.step.failed", { tokens });
      send("session.execution.succeeded", {});
    });
    const bills = events.filter(e => e.type === "usage");
    expect(bills.map(e => [e.key, e.requests?.[0]?.genMs])).toEqual([
      ["msg_a", 2569], ["msg_a", 2569], ["compaction:1", undefined], ["msg_b", undefined],
    ]);
  });

  it("checks native session, message and output before accepting OpenCode timing", () => {
    const file = path.join(tmpHome, "timings.db");
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,data TEXT)");
    db.prepare("INSERT INTO session_message VALUES ('msg_a','s','assistant',?)").run(JSON.stringify({
      time: { firstToken: 1000, streamed: 3569, completed: 4454 }, tokens: { output: 414, reasoning: 485 },
    }));
    db.close();
    const req = { messageId: "msg_a", sessionId: "s", output: 899 };
    expect(readOpenCodeTimings([req], file).get("msg_a")).toBe(2569);
    expect(readOpenCodeTimings([{...req, sessionId:"other"}, {...req, output:414}], file).size).toBe(0);
  });

  it("streams only new command text across both event formats and fills the missing success suffix", async () => {
    const first = "  " + "x".repeat(70_000) + "\r\n";
    const text = (value: string) => ({ type: "text", text: value });
    const events = await runToolStream(send => {
      send("session.tool.input.started", { id: "a", name: "shell" });
      send("session.tool.called", { id: "a", input: { command: "echo test" } });
      send("session.next.tool.called", { callID: "b", tool: "PowerShell", input: {} });
      send("session.tool.progress", { id: "a", content: [text(first), { type: "file", uri: "file:///x" }, text(" ")] });
      send("session.next.tool.progress", { callID: "b", content: [text("hello")] });
      send("session.next.tool.progress", { callID: "a", content: [text(first + " ")] });
      send("session.tool.progress", { id: "a", content: [text(first + " more")] });
      send("session.tool.progress", { id: "b", content: [text(" world\n")] });
      send("session.tool.success", { id: "a", content: [text(first + " more")] });
      send("session.next.tool.success", { callID: "b", content: [text("hello world\nend\n")] });
      send("session.next.execution.succeeded");
    });
    expect(events.filter(e => e.type === "tool_output")).toEqual([
      { type: "tool_output", callId: "a", delta: first + " ", stream: "combined" },
      { type: "tool_output", callId: "b", delta: "hello", stream: "combined" },
      { type: "tool_output", callId: "a", delta: "more", stream: "combined" },
      { type: "tool_output", callId: "b", delta: " world\n", stream: "combined" },
      { type: "tool_output", callId: "b", delta: "end\n", stream: "combined" },
    ]);
    const calls = events.filter(e => e.type === "tool_call").map(e => e.toolCall);
    expect(calls.filter(c => c.status === "running").map(c => c.supportsLiveOutput)).toEqual([true, true, true]);
    expect(calls.at(-1)).toMatchObject({ callId: "b", status: "completed", resultPreview: "hello world\nend" });
  });

  it("keeps non-command progress as activity and discards failed command state", async () => {
    const events = await runToolStream(send => {
      const content = [{ type: "text", text: "test" }];
      send("session.tool.called", { id: "r", name: "read" });
      send("session.next.tool.progress", { callID: "r", content });
      send("session.tool.success", { id: "r", content });
      send("session.next.tool.input.started", { callID: "x", name: "bash" });
      send("session.tool.progress", { id: "x", content });
      send("session.next.tool.failed", { callID: "x", error: { message: "failed" } });
      send("session.tool.progress", { id: "x", content: [{ type: "text", text: "late" }] });
      send("session.tool.called", { id: "x", name: "command" });
      send("session.tool.progress", { id: "x", content });
      send("session.tool.success", { id: "x", content });
      send("session.tool.called", { id: "y", name: "run_command" });
      send("session.tool.success", { id: "y", content });
      send("session.execution.succeeded");
    });
    expect(events.filter(e => e.type === "tool_output").map(e => [e.callId, e.delta])).toEqual([
      ["x", "test"], ["x", "test"],
    ]);
    const read = events.findIndex(e => e.type === "tool_call" && e.toolCall.callId === "r");
    expect(events[read + 1]).toEqual({ type: "runtime_activity" });
    expect(events[read]).not.toHaveProperty("toolCall.supportsLiveOutput");
    expect(events).toContainEqual(expect.objectContaining({
      toolCall: expect.objectContaining({ callId: "y", resultPreview: "test" }),
    }));
  });

  it("reads shellID output before success and drains truncated results by byte cursor", async () => {
    const cursors: number[] = [];
    const events = await runToolStream(send => {
      send("session.tool.called", { id: "cmd", name: "shell" });
      const data = { id: "cmd", metadata: { shellID: "sh_1" } };
      send("session.tool.progress", data);
      send("session.tool.progress", data);
    }, cursor => {
      cursors.push(cursor);
      if (cursors.length === 1) return { output: "", cursor: 0, size: 0 };
      if (cursor === 0) return { output: "你", cursor: 3, size: 3 };
      return { output: "好\n", cursor: 7, size: 7 };
    }, (send, delta) => {
      if (delta !== "你") return;
      send("session.tool.success", {
        id: "cmd", metadata: { truncated: true }, content: [{ type: "text", text: "...好" }],
      });
      send("session.execution.succeeded");
    });
    expect(cursors).toEqual([0, 0, 3]);
    expect(events.filter(e => e.type === "tool_output").map(e => e.delta)).toEqual(["你", "好\n"]);
    expect(events.at(-2)).toMatchObject({ type: "tool_call", toolCall: { status: "completed" } });
  });

  it("preserves fast foreground output but keeps background notices in the preview", async () => {
    const events = await runToolStream(send => {
      for (const status of ["completed", "running"]) {
        send("session.tool.called", { id: status, name: "shell" });
        send("session.tool.progress", { id: status, metadata: { shellID: "sh_1" } });
        send("session.tool.success", {
          id: status,
          metadata: { status, truncated: false },
          content: [{ type: "text", text: status === "completed" ? "  fast\n" : "background job" }],
        });
      }
      send("session.execution.succeeded");
    });
    expect(events.filter(e => e.type === "tool_output")).toEqual([
      { type: "tool_output", callId: "completed", delta: "  fast\n", stream: "combined" },
    ]);
    expect(events.at(-2)).toMatchObject({ type: "tool_call", toolCall: { resultPreview: "background job" } });
  });

  it.each([
    ["system default and saved variant", false, undefined, { providerID: "opencode", id: "deepseek-v4.1-flash-free", variant: "high" }],
    ["managed account default", true, undefined, { providerID: CUSTOM_OPENCODE_PROVIDER_ID, id: "account-model" }],
    ["explicit model over the account default", true, `${CUSTOM_OPENCODE_PROVIDER_ID}/explicit-model`, { providerID: CUSTOM_OPENCODE_PROVIDER_ID, id: "explicit-model" }],
  ] as const)("forwards the %s to OpenCode", async (_label, managed, model, expected) => {
    const xdgState = path.join(tmpHome, "xdg-state");
    const xdgCache = path.join(tmpHome, "xdg-cache");
    const xdgConfig = path.join(tmpHome, "xdg-config");
    await mkdir(path.join(xdgState, "opencode"), { recursive: true });
    await mkdir(path.join(xdgCache, "opencode"), { recursive: true });
    await mkdir(path.join(xdgConfig, "opencode"), { recursive: true });
    vi.stubEnv("XDG_STATE_HOME", xdgState);
    vi.stubEnv("XDG_CACHE_HOME", xdgCache);
    vi.stubEnv("XDG_CONFIG_HOME", xdgConfig);

    await writeFile(
      path.join(xdgState, "opencode", "model.json"),
      JSON.stringify({
        recent: [{ providerID: "opencode", modelID: "deepseek-v4.1-flash-free" }],
        variant: { "opencode/deepseek-v4.1-flash-free": "high" },
      }),
      "utf8"
    );
    await writeFile(
      path.join(xdgCache, "opencode", "models.json"),
      JSON.stringify({
        opencode: {
          models: {
            "deepseek-v4.1-flash-free": {
              reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
            },
          },
        },
      }),
      "utf8"
    );

    const managedConfig = path.join(tmpHome, "managed", "config");
    if (managed) {
      await mkdir(path.join(managedConfig, "opencode"), { recursive: true });
      await writeFile(
        path.join(managedConfig, "opencode", "opencode.json"),
        JSON.stringify({ model: `${CUSTOM_OPENCODE_PROVIDER_ID}/account-model` }),
        "utf8"
      );
    }

    let createdBody: Record<string, unknown> | undefined;
    let sseRes: http.ServerResponse | undefined;
    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/event") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        sseRes = res;
        res.write(`event: server.connected\ndata: {}\n\n`);
        return;
      }
      let raw = "";
      req.on("data", (c) => { raw += c.toString("utf8"); });
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/api/session") {
          createdBody = JSON.parse(raw);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: { id: "ses_default_1" } }));
          return;
        }
        res.writeHead(204);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const session = new OpenCodeServerSession(
      {
        botId: "haohao",
        botName: "haohao",
        channelId: "ch_def",
        cwd: tmpHome,
        systemPrompt: "",
        mcpServers: [],
        runtimeConfig: managed ? {
          model,
          env: {
            XDG_CONFIG_HOME: managedConfig,
            XDG_STATE_HOME: path.join(tmpHome, "managed", "state"),
          },
        } : {},
        approvalPolicy: "full-auto",
      },
      { baseUrl: `http://127.0.0.1:${addr.port}`, authHeader: "Basic test", close: () => {} }
    );
    try {
      await session.init();
      expect(createdBody?.model).toEqual(expected);
    } finally {
      await session.close();
      sseRes?.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
