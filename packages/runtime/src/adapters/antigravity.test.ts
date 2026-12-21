import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearAntigravityModelsCache,
  AntigravityAdapter,
  createAntigravityStreamParserState,
  discoverAntigravityModels,
  parseAntigravityModelsOutput,
  parseAntigravityStreamLine,
  resolveAntigravityCliModelArgs,
} from "./antigravity.js";

describe("antigravity model discovery", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    clearAntigravityModelsCache();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("folds effort-suffixed `agy models` entries into base models with sorted reasoningEfforts", () => {
    const raw = [
      "Fetching available models...",
      "gemini-4-neon-high\tGemini Neon (High)",
      "gemini-4-neon-xhigh\tGemini Neon (XHigh)",
      "gemini-4-neon-medium\tGemini Neon (Medium)",
      "gemini-4-neon-low\tGemini Neon (Low)",
      "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
      "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
      "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
      "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
      "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
    ].join("\n");

    const models = parseAntigravityModelsOutput(raw, "claude-opus-5-5-high");
    expect(models).toEqual([
      {
        id: "claude-opus-5-5",
        label: "Claude Opus 5.5",
        isDefault: true,
        providerId: "anthropic",
        providerLabel: "Anthropic",
        reasoningEfforts: ["low", "medium", "high"],
        antigravityVariants: { low: "claude-opus-5-5-low", medium: "claude-opus-5-5-medium", high: "claude-opus-5-5-high" },
        defaultReasoningEffort: "high",
      },
      {
        id: "gemini-4-neon",
        label: "Gemini Neon",
        isDefault: false,
        providerId: "google",
        providerLabel: "Google",
        reasoningEfforts: ["low", "medium", "high", "xhigh"],
        antigravityVariants: { low: "gemini-4-neon-low", medium: "gemini-4-neon-medium", high: "gemini-4-neon-high", xhigh: "gemini-4-neon-xhigh" },
        defaultReasoningEffort: "high",
      },
      {
        id: "gemini-pro-orchestrator-neon",
        label: "Orchestrator (Neon)",
        isDefault: false,
        providerId: "google",
        providerLabel: "Google",
        reasoningEfforts: [],
      },
    ]);
  });

  it("passes a literal settings argument on both fresh and resumed turns without a global effort", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-orchestrator-"));
    tempDirs.push(dir);
    const script = path.join(dir, "capture.cjs");
    fs.writeFileSync(script, "require('node:fs').writeFileSync('args.json',JSON.stringify(process.argv.slice(2)))");
    const model = "gemini-pro-orchestrator-carbon";
    const orchestrator = { planner: "gemini-carbon-high", executor: "gemini-4-neon-low" };
    for (const resumeExternalSessionId of [undefined, "existing"]) {
      const session = await new AntigravityAdapter().createSession({
        botId: "test", botName: "Test", channelId: "test", cwd: dir, systemPrompt: "", mcpServers: [],
        approvalPolicy: "ask-all", resumeExternalSessionId,
        runtimeConfig: { binary: process.execPath, args: [script], model, reasoningEffort: "high", orchestrator },
      });
      for await (const event of session.sendTurn("verify settings")) expect(event.type).not.toBe("error");
      expect(JSON.parse(fs.readFileSync(path.join(dir, "args.json"), "utf8"))).toEqual([
        "-p", "verify settings", "--output-format", "stream-json", "--model", model,
        "--settings", JSON.stringify({ orchestrator }), ...(resumeExternalSessionId ? ["--resume", "existing"] : []),
      ]);
      await session.close();
    }
    expect(resolveAntigravityCliModelArgs(undefined, model, "high")).toEqual(["--model", model]);
    expect(resolveAntigravityCliModelArgs(undefined, "gemini-4-neon-low", undefined, orchestrator))
      .toEqual(["--model", "gemini-4-neon-low"]);
  });

  it("keeps single-variant effort-named models unfolded so standalone models are not misclassified", () => {
    const models = parseAntigravityModelsOutput(
      "gemini-4-neon-high\tGemini Neon (High)\n",
      "gemini-custom"
    );
    expect(models.map((m) => ({ id: m.id, isDefault: m.isDefault, efforts: m.reasoningEfforts }))).toEqual([
      { id: "gemini-custom", isDefault: true, efforts: [] },
      { id: "gemini-4-neon-high", isDefault: false, efforts: [] },
    ]);
  });

  it("resolves folded base model + reasoningEffort back to the exact CLI variant id", () => {
    const raw = [
      "gemini-4-neon-high\tGemini Neon (High)",
      "gemini-4-neon-xhigh\tGemini Neon (XHigh)",
      "gemini-4-neon-low\tGemini Neon (Low)",
      "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
    ].join("\n");
    const models = parseAntigravityModelsOutput(raw);
    const catalog = {
      models,
      variantGroups: new Map([
        [
          "gemini-4-neon",
          {
            baseId: "gemini-4-neon",
            defaultEffort: "high",
            efforts: ["low", "high", "xhigh"],
            effortToCliId: new Map([
              ["low", "gemini-4-neon-low"],
              ["high", "gemini-4-neon-high"],
              ["xhigh", "gemini-4-neon-xhigh"],
            ]),
          },
        ],
      ]),
      cliIdToVariant: new Map([
        ["gemini-4-neon-low", { baseId: "gemini-4-neon", effort: "low" }],
        ["gemini-4-neon-high", { baseId: "gemini-4-neon", effort: "high" }],
        ["gemini-4-neon-xhigh", { baseId: "gemini-4-neon", effort: "xhigh" }],
      ]),
    };

    expect(resolveAntigravityCliModelArgs(catalog, "gemini-4-neon", "xhigh")).toEqual([
      "--model",
      "gemini-4-neon-xhigh",
    ]);
    expect(resolveAntigravityCliModelArgs(catalog, "gemini-4-neon")).toEqual([
      "--model",
      "gemini-4-neon-high",
    ]);
    expect(resolveAntigravityCliModelArgs(catalog, "gemini-4-neon-low", "high")).toEqual([
      "--model",
      "gemini-4-neon-high",
    ]);
    expect(resolveAntigravityCliModelArgs(catalog, "gemini-pro-orchestrator-neon", "high")).toEqual([
      "--model",
      "gemini-pro-orchestrator-neon",
    ]);
    expect(resolveAntigravityCliModelArgs(undefined, "gemini-4-neon-high", "high")).toEqual([
      "--model",
      "gemini-4-neon-high",
    ]);
  });

  it("falls back to settings.json default model when binary probe fails", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-agy-test-"));
    tempDirs.push(home);
    const cfgDir = path.join(home, ".gemini", "antigravity-cli");
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, "settings.json"), JSON.stringify({ model: "gemini-4-neon-high" }));

    const models = await discoverAntigravityModels("__nonexistent_agy_bin__", {}, home);
    expect(models).toEqual([
      {
        id: "gemini-4-neon-high",
        label: "gemini-4-neon-high",
        description: "来自 ~/.gemini/antigravity-cli/settings.json 默认配置",
        isDefault: true,
        providerId: "google",
        providerLabel: "Google",
        reasoningEfforts: [],
      },
    ]);
  });

  it("parses real `agy --output-format stream-json` init, tool, text_delta, and result events", () => {
    const state = createAntigravityStreamParserState();
    const lines = [
      JSON.stringify({
        event: "init",
        conversation_id: "conv-123",
        init: { model: "gemini-helium-high", cwd: "D:\\repo" },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv-123",
          step_index: 3,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "run_command",
          tool_info: { name: "run_command", parameters: { CommandLine: "dir" } },
        },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv-123",
          step_index: 3,
          state: "DONE",
          step_type: "tool",
          tool_name: "run_command",
          tool_info: {
            name: "run_command",
            parameters: { CommandLine: "dir" },
            output: "17 items",
          },
        },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv-123",
          step_index: 5,
          state: "ACTIVE",
          step_type: "agent_response",
          text_delta: "17",
        },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv-123",
          step_index: 5,
          state: "DONE",
          step_type: "agent_response",
          text_delta: "\n",
        },
      }),
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv-123",
          status: "SUCCESS",
          response: "17\n",
          usage: {
            input_tokens: 20397,
            output_tokens: 877,
            thinking_tokens: 810,
            cache_read_tokens: 15341,
            total_tokens: 21274,
          },
        },
      }),
    ];

    const emitted = lines.flatMap((line) => parseAntigravityStreamLine(line, state));
    expect(state.externalSessionId).toBe("conv-123");
    expect(state.model).toBe("gemini-helium-high");
    expect(state.finalText).toBe("17\n");
    expect(emitted).toEqual([
      { type: "session_ready", externalSessionId: "conv-123" },
      {
        type: "tool_call",
        toolCall: {
          callId: "step-3",
          toolName: "run_command",
          args: { CommandLine: "dir" },
          status: "running",
        },
      },
      {
        type: "tool_call",
        toolCall: {
          callId: "step-3",
          toolName: "run_command",
          args: { CommandLine: "dir" },
          status: "completed",
          resultPreview: "17 items",
        },
      },
      { type: "text_delta", text: "17" },
      { type: "text_delta", text: "\n" },
      {
        type: "usage",
        key: "result",
        aggregated: true,
        usage: {
          input: 35738,
          output: 877,
          cached: 15341,
          model: "gemini-helium-high",
        },
      },
    ]);
  });

  it("falls back to result.response when no text_delta streamed and reports result errors", () => {
    const state = createAntigravityStreamParserState();
    const okEvents = parseAntigravityStreamLine(
      JSON.stringify({
        event: "result",
        result: { conversation_id: "c2", status: "SUCCESS", response: "Hello!" },
      }),
      state
    );
    expect(state.finalText).toBe("Hello!");
    expect(okEvents).toEqual([
      { type: "session_ready", externalSessionId: "c2" },
      { type: "text_delta", text: "Hello!" },
    ]);

    const errState = createAntigravityStreamParserState();
    const errEvents = parseAntigravityStreamLine(
      JSON.stringify({
        event: "result",
        result: { status: "ERROR", message: "Quota exceeded" },
      }),
      errState
    );
    expect(errState.sawError).toBe(true);
    expect(errState.sawSuccessResult).toBe(false);
    expect(errEvents).toEqual([{ type: "error", code: "AGY_ERROR", message: "Quota exceeded" }]);

    const okState = createAntigravityStreamParserState();
    parseAntigravityStreamLine(
      JSON.stringify({
        event: "result",
        result: { status: "SUCCESS", response: "Done" },
      }),
      okState
    );
    expect(okState.sawError).toBe(false);
    expect(okState.sawSuccessResult).toBe(true);
  });
});
