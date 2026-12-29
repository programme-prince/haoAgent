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
  readAntigravitySubagentTrace,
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-orchestrator & (%TEMP%)-"));
    tempDirs.push(dir);
    const script = path.join(dir, "capture.cjs");
    fs.writeFileSync(script, "require('node:fs').writeFileSync('args.json',JSON.stringify(process.argv.slice(2)))");
    const model = "gemini-pro-orchestrator-carbon";
    const orchestrator = { planner: "gemini-carbon-high", executor: "gemini-4-neon-low" };
    const prompt = 'verify & | < > ^ %TEMP% ! ( ) "quotes"\nnext line \\';
    const binary = process.platform === "win32" ? path.join(dir, "antigravity-fixture.cmd") : process.execPath;
    if (process.platform === "win32") {
      fs.writeFileSync(binary, '@ECHO off\r\nnode "%~dp0\\capture.cjs" %*\r\n');
    }
    for (const resumeExternalSessionId of [undefined, "existing"]) {
      const session = await new AntigravityAdapter().createSession({
        botId: "test", botName: "Test", channelId: "test", cwd: dir, systemPrompt: "", mcpServers: [],
        approvalPolicy: "ask-all", resumeExternalSessionId,
        runtimeConfig: { binary, args: process.platform === "win32" ? [] : [script], model, reasoningEffort: "high", orchestrator },
      });
      for await (const event of session.sendTurn(prompt)) expect(event.type).not.toBe("error");
      expect(JSON.parse(fs.readFileSync(path.join(dir, "args.json"), "utf8"))).toEqual([
        "-p", prompt, "--output-format", "stream-json", "--model", model,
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
        descriptionCode: "runtime.modelDesc.antigravityDefault",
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

  it("emits live per-step usage with TPS timing and avoids double-counting on result", () => {
    const state = createAntigravityStreamParserState();
    const lines = [
      JSON.stringify({
        event: "init",
        conversation_id: "conv-live",
        init: { model: "gemini-helium-high" },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv-live",
          step_index: 2,
          state: "DONE",
          step_type: "agent_response",
          duration_seconds: 7.512,
          usage: {
            input_tokens: 17326,
            output_tokens: 501,
            thinking_tokens: 437,
            cache_read_tokens: 0,
            total_tokens: 17827,
          },
        },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv-live",
          step_index: 3,
          state: "DONE",
          step_type: "tool",
          tool_name: "run_command",
          duration_seconds: 4.2,
          tool_info: { name: "run_command", parameters: { CommandLine: "dir" }, output: "ok" },
        },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv-live",
          step_index: 4,
          state: "DONE",
          step_type: "agent_response",
          text_delta: "20\n",
          duration_seconds: 5.982,
          usage: {
            input_tokens: 2310,
            output_tokens: 269,
            thinking_tokens: 266,
            cache_read_tokens: 16773,
            total_tokens: 2579,
          },
        },
      }),
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv-live",
          status: "SUCCESS",
          response: "20\n",
          usage: {
            input_tokens: 19636,
            output_tokens: 770,
            thinking_tokens: 703,
            cache_read_tokens: 16773,
            total_tokens: 20406,
          },
        },
      }),
    ];

    const emitted = lines.flatMap((line) => parseAntigravityStreamLine(line, state));
    const usages = emitted.filter((e) => e.type === "usage");
    expect(usages).toEqual([
      {
        type: "usage",
        key: "step:2",
        aggregated: false,
        usage: { input: 17326, output: 501, cached: 0, model: "gemini-helium-high" },
        requests: [
          {
            id: "step:2",
            usage: { input: 17326, output: 501, cached: 0, model: "gemini-helium-high" },
            genMs: 7512,
          },
        ],
      },
      {
        type: "usage",
        key: "step:4",
        aggregated: false,
        usage: { input: 19083, output: 269, cached: 16773, model: "gemini-helium-high" },
        requests: [
          {
            id: "step:4",
            usage: { input: 19083, output: 269, cached: 16773, model: "gemini-helium-high" },
            genMs: 5982,
          },
        ],
      },
    ]);
    const toolEvent = emitted.find((e) => e.type === "tool_call");
    expect(toolEvent).toMatchObject({
      type: "tool_call",
      toolCall: { callId: "step-3", durationMs: 4200 },
    });
  });

  it("emits only the positive remainder when result.usage exceeds per-step sums", () => {
    const state = createAntigravityStreamParserState(undefined, "gemini-helium-high");
    const stepEvents = parseAntigravityStreamLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "DONE",
          step_type: "agent_response",
          duration_seconds: 2.0,
          usage: {
            input_tokens: 1000,
            output_tokens: 100,
            cache_read_tokens: 200,
            cache_creation_input_tokens: 150,
          },
        },
      }),
      state
    );
    const resultEvents = parseAntigravityStreamLine(
      JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          usage: {
            input_tokens: 1500,
            output_tokens: 160,
            cache_read_tokens: 500,
            cache_creation_input_tokens: 220,
          },
        },
      }),
      state
    );
    expect(stepEvents.filter((e) => e.type === "usage")).toHaveLength(1);
    expect(resultEvents.filter((e) => e.type === "usage")).toEqual([
      {
        type: "usage",
        key: "result-remainder",
        aggregated: true,
        usage: { input: 800, output: 60, cached: 300, cacheWrite: 70, model: "gemini-helium-high" },
      },
    ]);
  });

  it("ignores usage/TPS on tool steps missing step_type='tool'", () => {
    const state = createAntigravityStreamParserState(undefined, "gemini-helium-high");
    const events = parseAntigravityStreamLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 7,
          state: "DONE",
          tool_name: "run_command",
          tool_info: { name: "run_command", parameters: { CommandLine: "echo ok" }, output: "ok" },
          duration_seconds: 12.5,
          usage: { input_tokens: 1000, output_tokens: 100, cache_read_tokens: 0 },
        },
      }),
      state
    );
    expect(events.filter((e) => e.type === "tool_call")).toHaveLength(1);
    expect(events.filter((e) => e.type === "usage")).toEqual([]);
  });

  it("extracts plan_update from update_steps (deduplicated) and runtime_activity from update_focus", () => {
    const state = createAntigravityStreamParserState();
    const stepsInput = {
      steps: [
        { status: "done", title: "Inspect working tree changes" },
        { status: "in_progress", title: "Fix any bugs found" },
        { status: "pending", title: "Run build, typecheck, and tests" },
      ],
    };
    const activeEvents = parseAntigravityStreamLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 5,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "update_steps",
          tool_info: { name: "update_steps", parameters: stepsInput },
        },
      }),
      state
    );
    const doneEvents = parseAntigravityStreamLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 5,
          state: "DONE",
          step_type: "tool",
          tool_name: "update_steps",
          tool_info: { name: "update_steps", parameters: stepsInput, output: "OK" },
        },
      }),
      state
    );
    const focusEvents = parseAntigravityStreamLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 6,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "update_focus",
          tool_info: { name: "update_focus", parameters: { focus: "Running test suite" } },
        },
      }),
      state
    );

    expect(activeEvents.filter((e) => e.type === "plan_update")).toEqual([
      {
        type: "plan_update",
        steps: [
          { title: "Inspect working tree changes", status: "done" },
          { title: "Fix any bugs found", status: "in_progress" },
          { title: "Run build, typecheck, and tests", status: "pending" },
        ],
      },
    ]);
    // Identical payload on DONE should not emit a redundant plan_update.
    expect(doneEvents.filter((e) => e.type === "plan_update")).toEqual([]);
    expect(focusEvents.filter((e) => e.type === "runtime_activity")).toEqual([
      { type: "runtime_activity", phase: "thinking", message: "Running test suite" },
    ]);

    const legacyFocusEvents = parseAntigravityStreamLine(
      JSON.stringify({
        type: "tool_use",
        id: "legacy-focus-1",
        name: "update_focus",
        input: { focus: "Summarizing findings" },
      }),
      state
    );
    expect(legacyFocusEvents.filter((e) => e.type === "runtime_activity")).toEqual([
      { type: "runtime_activity", phase: "thinking", message: "Summarizing findings" },
    ]);
  });

  it("prefers per-step usage.model over virtual orchestrator init model when provided", () => {
    const state = createAntigravityStreamParserState(undefined, "gemini-pro-orchestrator-neon");
    const events = parseAntigravityStreamLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 88,
          state: "DONE",
          step_type: "agent_response",
          duration_seconds: 5.0,
          usage: {
            model: "gemini-helium-high",
            input_tokens: 1000,
            output_tokens: 100,
            cache_read_tokens: 500,
          },
        },
      }),
      state
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "usage",
        key: "step:88",
        usage: { input: 1500, output: 100, cached: 500, model: "gemini-helium-high" },
      })
    );
  });

  it("synthesizes filePatch diffs for edit_file and write_file when captureFilePatches is enabled", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-agy-patch-"));
    try {
      const targetFile = path.join(dir, "manager.test.ts");
      fs.writeFileSync(targetFile, "const before = 1;\nconst keep = 2;\n", "utf8");

      const state = createAntigravityStreamParserState(undefined, "gemini-helium-high", {
        cwd: dir,
        captureFilePatches: true,
      });

      const activeEvents = parseAntigravityStreamLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            step_index: 3,
            state: "ACTIVE",
            step_type: "tool",
            tool_name: "edit_file",
            tool_info: { name: "edit_file", parameters: { Path: targetFile } },
          },
        }),
        state
      );
      expect(activeEvents).toContainEqual(
        expect.objectContaining({
          type: "tool_call",
          toolCall: expect.objectContaining({
            callId: "step-3",
            toolName: "edit_file",
            status: "running",
          }),
        })
      );

      // Simulate agy writing the edited content to disk before emitting DONE.
      fs.writeFileSync(targetFile, "const after = 10;\nconst keep = 2;\n", "utf8");

      const doneEvents = parseAntigravityStreamLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            step_index: 3,
            state: "DONE",
            step_type: "tool",
            tool_name: "edit_file",
            duration_seconds: 1.5,
            tool_info: { name: "edit_file", parameters: { Path: targetFile } },
          },
        }),
        state
      );
      expect(doneEvents).toContainEqual({
        type: "tool_call",
        toolCall: {
          callId: "step-3",
          toolName: "edit_file",
          args: { Path: targetFile },
          status: "completed",
          durationMs: 1500,
          filePatch: {
            path: targetFile,
            kind: "update",
            lines: ["@@ -1,2 +1,2 @@", "-const before = 1;", "+const after = 10;", " const keep = 2;"],
          },
        },
      });
      expect(state.fileSnapshots.size).toBe(0);

      // New file via write_file should produce a create filePatch.
      const createdFile = path.join(dir, "new-file.ts");
      parseAntigravityStreamLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            step_index: 4,
            state: "ACTIVE",
            step_type: "tool",
            tool_name: "write_file",
            tool_info: { name: "write_file", parameters: { Path: createdFile } },
          },
        }),
        state
      );
      fs.writeFileSync(createdFile, "export const created = true;\n", "utf8");
      const createDone = parseAntigravityStreamLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            step_index: 4,
            state: "DONE",
            step_type: "tool",
            tool_name: "write_file",
            tool_info: { name: "write_file", parameters: { Path: createdFile } },
          },
        }),
        state
      );
      expect(createDone).toContainEqual(
        expect.objectContaining({
          type: "tool_call",
          toolCall: expect.objectContaining({
            callId: "step-4",
            filePatch: {
              path: createdFile,
              kind: "create",
              lines: ["+export const created = true;"],
            },
          }),
        })
      );

      // Failed edit_file should not emit filePatch and must release its snapshot.
      parseAntigravityStreamLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            step_index: 5,
            state: "ACTIVE",
            step_type: "tool",
            tool_name: "edit_file",
            tool_info: { name: "edit_file", parameters: { Path: targetFile } },
          },
        }),
        state
      );
      const errDone = parseAntigravityStreamLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            step_index: 5,
            state: "ERROR",
            step_type: "tool",
            tool_name: "edit_file",
            tool_info: { name: "edit_file", parameters: { Path: targetFile }, error: "boom" },
          },
        }),
        state
      );
      const errTool = errDone.find((e) => e.type === "tool_call");
      expect(errTool?.type === "tool_call" ? errTool.toolCall.filePatch : "missing").toBeUndefined();
      expect(state.fileSnapshots.size).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses step_type=subagent with subagent_info and merges ACTIVE -> DONE fields", () => {
    const state = createAntigravityStreamParserState();
    const active = parseAntigravityStreamLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "parent-1",
          step_index: 3,
          state: "ACTIVE",
          step_type: "subagent",
          tool_name: "invoke_subagent",
          subagent_info: {
            subagents: [
              {
                type_name: "research",
                role: "Code Researcher",
                initial_prompt: "Check all files in src/",
              },
            ],
          },
        },
      }),
      state
    );
    const activeToolCalls = active.filter((e) => e.type === "tool_call");
    expect(activeToolCalls).toHaveLength(1);
    expect(activeToolCalls[0]).toMatchObject({
      type: "tool_call",
      toolCall: {
        callId: "step-3",
        toolName: "invoke_subagent",
        status: "running",
        args: {
          typeName: "research",
          role: "Code Researcher",
          prompt: "Check all files in src/",
        },
      },
    });

    // DONE event omits initial_prompt/role on purpose to verify merge preservation.
    const done = parseAntigravityStreamLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "parent-1",
          step_index: 3,
          state: "DONE",
          step_type: "subagent",
          tool_name: "invoke_subagent",
          duration_seconds: 4.5,
          subagent_info: {
            subagents: [
              {
                conversation_id: "child-abc-123",
                log_uri: "file:///tmp/brain/child-abc-123/.system_generated/logs/transcript.jsonl",
                workspace_uris: ["file:///repo"],
              },
            ],
          },
        },
      }),
      state
    );
    const doneToolCalls = done.filter((e) => e.type === "tool_call");
    expect(doneToolCalls).toHaveLength(1);
    expect(doneToolCalls[0]).toMatchObject({
      type: "tool_call",
      toolCall: {
        callId: "step-3",
        toolName: "invoke_subagent",
        status: "completed",
        durationMs: 4500,
        args: {
          typeName: "research",
          role: "Code Researcher",
          prompt: "Check all files in src/",
          conversationId: "child-abc-123",
          logUri: "file:///tmp/brain/child-abc-123/.system_generated/logs/transcript.jsonl",
          workspaceUris: ["file:///repo"],
        },
        resultPreview: "Code Researcher (child-abc-123)",
      },
    });
  });

  it("reads Antigravity subagent transcript safely with incremental updates and traversal guards", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-agy-subtrace-"));
    try {
      const convId = "child-trace-001";
      const logDir = path.join(home, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs");
      fs.mkdirSync(logDir, { recursive: true });
      const logFile = path.join(logDir, "transcript.jsonl");
      const lines = [
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "gemini-helium-high",
          input_tokens: 100,
          output_tokens: 20,
          cache_read_tokens: 50,
          thinking: "Let me inspect package.json",
          tool_calls: [{ name: "read_file", args: { Path: "D:/repo/package.json" } }],
        }),
        JSON.stringify({
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          content: "Created At: 2026-12-25T10:00:00Z\nCompleted At: 2026-12-25T10:00:02Z\nOK",
        }),
      ];
      fs.writeFileSync(logFile, lines.join("\n") + "\n", "utf8");

      const first = await readAntigravitySubagentTrace(convId, { home, env: {} });
      expect(first.available).toBe(true);
      expect(first.model).toBe("gemini-helium-high");
      expect(first.steps).toEqual([
        {
          stepIndex: 1,
          toolName: "read_file",
          summary: "D:/repo/package.json",
          status: "completed",
          durationMs: 2000,
          thinking: "Let me inspect package.json",
        },
      ]);
      expect(first.usage).toEqual({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 50 });

      // Append final send_message + PLANNER_RESPONSE to verify incremental read.
      const appended = [
        JSON.stringify({
          step_index: 3,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "send_message", args: { Message: "Detailed subagent report" } }],
        }),
        JSON.stringify({
          step_index: 4,
          type: "GENERIC",
          status: "DONE",
          content: "Sent",
        }),
        JSON.stringify({
          step_index: 5,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Done.",
        }),
      ];
      fs.appendFileSync(logFile, appended.join("\n") + "\n", "utf8");

      const second = await readAntigravitySubagentTrace(convId, { home, env: {} });
      expect(second.status).toBe("completed");
      expect(second.finalMessage).toBe("Detailed subagent report");
      expect(second.stepCount).toBe(5);

      // Invalid conversationId and path traversal guards
      const invalid = await readAntigravitySubagentTrace("../escape", { home, env: {} });
      expect(invalid).toMatchObject({ available: false, reason: "invalid_conversation_id" });

      const outsideFile = path.join(home, "secret.jsonl");
      fs.writeFileSync(outsideFile, "{}\n", "utf8");
      const outOfBounds = await readAntigravitySubagentTrace(convId, {
        home,
        env: {},
        logUri: `file:///${outsideFile.replace(/\\/g, "/").replace(/^\/+/, "")}`,
      });
      expect(outOfBounds).toMatchObject({ available: false, reason: "path_out_of_bounds" });

      const missing = await readAntigravitySubagentTrace("child-missing-999", { home, env: {} });
      expect(missing).toMatchObject({ available: false, reason: "transcript_not_found" });

      // Cross-conversation logUri and non-jsonl file under brain/ must be blocked
      const otherConvDir = path.join(home, ".gemini", "antigravity-cli", "brain", "other-conv", ".system_generated", "logs");
      fs.mkdirSync(otherConvDir, { recursive: true });
      const otherTranscript = path.join(otherConvDir, "transcript.jsonl");
      fs.writeFileSync(otherTranscript, "{}\n", "utf8");
      const crossConv = await readAntigravitySubagentTrace(convId, {
        home,
        env: {},
        logUri: `file:///${otherTranscript.replace(/\\/g, "/").replace(/^\/+/, "")}`,
      });
      expect(crossConv).toMatchObject({ available: false, reason: "path_out_of_bounds" });

      const nonJsonl = path.join(logDir, "notes.txt");
      fs.writeFileSync(nonJsonl, "secret\n", "utf8");
      const badExt = await readAntigravitySubagentTrace(convId, {
        home,
        env: {},
        logUri: `file:///${nonJsonl.replace(/\\/g, "/").replace(/^\/+/, "")}`,
      });
      expect(badExt).toMatchObject({ available: false, reason: "path_out_of_bounds" });

      // Intermediate narration alongside tool_calls must not prematurely mark an active run completed
      const activeConvId = "child-active-002";
      const activeLogDir = path.join(home, ".gemini", "antigravity-cli", "brain", activeConvId, ".system_generated", "logs");
      fs.mkdirSync(activeLogDir, { recursive: true });
      const activeLogFile = path.join(activeLogDir, "transcript.jsonl");
      fs.writeFileSync(
        activeLogFile,
        [
          JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Starting codebase scan...",
            tool_calls: [{ name: "read_file", args: { Path: "README.md" } }],
          }),
          JSON.stringify({
            step_index: 2,
            type: "GENERIC",
            status: "DONE",
            content: "OK",
          }),
        ].join("\n") + "\n",
        "utf8"
      );
      const activeTrace = await readAntigravitySubagentTrace(activeConvId, { home, env: {} });
      expect(activeTrace.available).toBe(true);
      expect(activeTrace.status).toBe("running");
      expect(activeTrace.finalMessage).toBeUndefined();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("preserves PascalCase tool_info.parameters when DONE arrives with subagent_info", () => {
    const state = createAntigravityStreamParserState();
    parseAntigravityStreamLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 7,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "invoke_subagent",
          tool_info: {
            name: "invoke_subagent",
            parameters: {
              Role: "Security Auditor",
              TypeName: "research",
              Prompt: "Audit path handling",
            },
          },
        },
      }),
      state
    );
    const done = parseAntigravityStreamLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 7,
          state: "DONE",
          step_type: "subagent",
          subagent_info: {
            subagents: [{ conversation_id: "child-sec-7" }],
          },
        },
      }),
      state
    );
    expect(done.filter((e) => e.type === "tool_call")[0]).toMatchObject({
      type: "tool_call",
      toolCall: {
        args: {
          role: "Security Auditor",
          typeName: "research",
          prompt: "Audit path handling",
          conversationId: "child-sec-7",
        },
        resultPreview: "Security Auditor (child-sec-7)",
      },
    });
  });

  it("omits staticSystemPrompt on resumed Antigravity turns while keeping dynamicSystemPrompt", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-agy-prompt-split-"));
    tempDirs.push(dir);
    const script = path.join(dir, "capture.cjs");
    fs.writeFileSync(script, "require('node:fs').writeFileSync('args.json',JSON.stringify(process.argv.slice(2)))");
    const binary = process.platform === "win32" ? path.join(dir, "antigravity-fixture.cmd") : process.execPath;
    if (process.platform === "win32") {
      fs.writeFileSync(binary, '@ECHO off\r\nnode "%~dp0\\capture.cjs" %*\r\n');
    }

    const fresh = await new AntigravityAdapter().createSession({
      botId: "test",
      botName: "Test",
      channelId: "test",
      cwd: dir,
      systemPrompt: "STATIC\n\nDYN",
      staticSystemPrompt: "STATIC",
      dynamicSystemPrompt: "DYN",
      mcpServers: [],
      approvalPolicy: "ask-all",
      runtimeConfig: { binary, args: process.platform === "win32" ? [] : [script] },
    });
    for await (const _e of fresh.sendTurn("hello")) { /* drain */ }
    const freshArgs = JSON.parse(fs.readFileSync(path.join(dir, "args.json"), "utf8")) as string[];
    expect(freshArgs[freshArgs.indexOf("-p") + 1]).toBe("STATIC\n\nDYN\n\n---\n\nhello");
    await fresh.close();

    const resumed = await new AntigravityAdapter().createSession({
      botId: "test",
      botName: "Test",
      channelId: "test",
      cwd: dir,
      systemPrompt: "STATIC\n\nDYN",
      staticSystemPrompt: "STATIC",
      dynamicSystemPrompt: "DYN",
      resumeExternalSessionId: "conv-existing",
      mcpServers: [],
      approvalPolicy: "ask-all",
      runtimeConfig: { binary, args: process.platform === "win32" ? [] : [script] },
    });
    for await (const _e of resumed.sendTurn("next")) { /* drain */ }
    const resumedArgs = JSON.parse(fs.readFileSync(path.join(dir, "args.json"), "utf8")) as string[];
    expect(resumedArgs[resumedArgs.indexOf("-p") + 1]).toBe("DYN\n\n---\n\nnext");
    await resumed.close();
  });
});
