import { describe, expect, it } from "vitest";
import type { ToolOutputSnapshot, WsServerEnvelope } from "@haoagent/shared";
import {
  CLIENT_OUTPUT_MAX_CHARS,
  formatInlineOutputPreview,
  makeToolOutputKey,
  mergeToolOutputSnapshots,
  reduceToolOutputEnvelope,
  shortCommandTitle,
  stripAnsiForPreview,
  type ToolOutputEntry,
} from "./tool-outputs.js";

function env(
  channelId: string,
  event: WsServerEnvelope["event"],
  seq = 1,
  traceId = "tr_1"
): WsServerEnvelope {
  return {
    seq,
    timestamp: "2026-12-15T01:00:00.000Z",
    channelId,
    traceId,
    event,
  };
}

describe("tool-outputs state reducer and formatting", () => {
  it("routes concurrent commands across channels/bots and deduplicates by seq", () => {
    let state: Record<string, ToolOutputEntry> = {};

    state = reduceToolOutputEnvelope(
      state,
      env("ch_1", {
        type: "message.tool",
        messageId: "m_1",
        botId: "bot_a",
        toolCall: {
          callId: "c_1",
          toolName: "commandExecution",
          args: { command: "powershell -Command \"npm run build\"", cwd: "D:\\repo" },
          status: "running",
          supportsLiveOutput: true,
        },
      })
    );
    state = reduceToolOutputEnvelope(
      state,
      env("ch_1", {
        type: "message.tool",
        messageId: "m_1",
        botId: "bot_a",
        toolCall: {
          callId: "c_2",
          toolName: "commandExecution",
          args: { command: "pnpm test" },
          status: "running",
          supportsLiveOutput: true,
        },
      })
    );
    state = reduceToolOutputEnvelope(
      state,
      env("ch_2", {
        type: "message.tool_output",
        messageId: "m_2",
        botId: "bot_b",
        callId: "c_1",
        delta: "bot-b output\n",
        seq: 1,
        totalChars: 13,
        droppedChars: 0,
      })
    );
    state = reduceToolOutputEnvelope(
      state,
      env("ch_1", {
        type: "message.tool_output",
        messageId: "m_1",
        botId: "bot_a",
        callId: "c_1",
        delta: "step 1\n",
        seq: 1,
        totalChars: 7,
        droppedChars: 0,
      })
    );
    // Duplicate seq=1 must be ignored
    state = reduceToolOutputEnvelope(
      state,
      env("ch_1", {
        type: "message.tool_output",
        messageId: "m_1",
        botId: "bot_a",
        callId: "c_1",
        delta: "step 1\n",
        seq: 1,
        totalChars: 7,
        droppedChars: 0,
      })
    );
    state = reduceToolOutputEnvelope(
      state,
      env("ch_1", {
        type: "message.tool_output",
        messageId: "m_1",
        botId: "bot_a",
        callId: "c_2",
        delta: "tests ok\n",
        seq: 1,
        totalChars: 9,
        droppedChars: 0,
      })
    );

    expect(state[makeToolOutputKey("m_1", "c_1")].output).toBe("step 1\n");
    expect(state[makeToolOutputKey("m_1", "c_2")].output).toBe("tests ok\n");
    expect(state[makeToolOutputKey("m_2", "c_1")].output).toBe("bot-b output\n");
    expect(state[makeToolOutputKey("m_2", "c_1")].channelId).toBe("ch_2");

    // message.done(cancelled) overrides synthetic error settlement (when no exitCode was reported)
    state = reduceToolOutputEnvelope(
      state,
      env("ch_1", {
        type: "message.tool",
        messageId: "m_1",
        botId: "bot_a",
        toolCall: {
          callId: "c_1",
          toolName: "commandExecution",
          args: { command: "npm run build" },
          status: "error",
        },
      })
    );
    state = reduceToolOutputEnvelope(
      state,
      env("ch_1", {
        type: "message.done",
        messageId: "m_1",
        status: "cancelled",
      })
    );
    expect(state[makeToolOutputKey("m_1", "c_1")].status).toBe("cancelled");
    expect(state[makeToolOutputKey("m_1", "c_2")].status).toBe("cancelled");
    expect(state[makeToolOutputKey("m_2", "c_1")].status).toBe("running");
  });

  it("merges reconnect HTTP snapshots without duplicating or regressing newer WS output", () => {
    let state: Record<string, ToolOutputEntry> = {};
    state = reduceToolOutputEnvelope(
      state,
      env("ch_1", {
        type: "message.tool_output",
        messageId: "m_1",
        botId: "bot_a",
        callId: "c_1",
        delta: "part-1\npart-2\n",
        seq: 2,
        totalChars: 14,
        droppedChars: 0,
      })
    );

    const staleSnap: ToolOutputSnapshot = {
      channelId: "ch_1",
      messageId: "m_1",
      traceId: "tr_1",
      botId: "bot_a",
      callId: "c_1",
      toolName: "commandExecution",
      command: "echo hi",
      status: "running",
      output: "part-1\n",
      droppedChars: 0,
      totalChars: 7,
      seq: 1,
      live: true,
      startedAt: "2026-12-15T01:00:00.000Z",
      updatedAt: "2026-12-15T01:00:00.000Z",
    };
    state = mergeToolOutputSnapshots(state, [staleSnap]);
    expect(state[makeToolOutputKey("m_1", "c_1")].output).toBe("part-1\npart-2\n");
    expect(state[makeToolOutputKey("m_1", "c_1")].command).toBe("echo hi");

    const newerSnap: ToolOutputSnapshot = {
      ...staleSnap,
      output: "part-1\npart-2\npart-3\n",
      totalChars: 21,
      seq: 3,
      status: "completed",
      exitCode: 0,
    };
    state = mergeToolOutputSnapshots(state, [newerSnap]);
    expect(state[makeToolOutputKey("m_1", "c_1")].output).toBe("part-1\npart-2\npart-3\n");
    expect(state[makeToolOutputKey("m_1", "c_1")].status).toBe("completed");
    expect(state[makeToolOutputKey("m_1", "c_1")].exitCode).toBe(0);
  });

  it("caps client output buffer size cleanly", () => {
    let state: Record<string, ToolOutputEntry> = {};
    const big = "X".repeat(CLIENT_OUTPUT_MAX_CHARS + 500);
    state = reduceToolOutputEnvelope(
      state,
      env("ch_1", {
        type: "message.tool_output",
        messageId: "m_big",
        botId: "bot_a",
        callId: "c_big",
        delta: big,
        seq: 1,
        totalChars: big.length,
        droppedChars: 0,
      })
    );
    const entry = state[makeToolOutputKey("m_big", "c_big")];
    expect(entry.output.length).toBe(CLIENT_OUTPUT_MAX_CHARS);
    expect(entry.droppedChars).toBe(500);
  });

  it("strips ANSI escape codes, resolves carriage-return progress bars, and keeps Chinese", () => {
    const raw = "\x1b[32m开始构建\x1b[0m\n进度 10%\r进度 50%\r进度 100%\n\x1b[31m完成\x1b[0m";
    expect(stripAnsiForPreview(raw)).toBe("开始构建\n进度 100%\n完成");
    expect(shortCommandTitle('powershell.exe -NoProfile -Command "pnpm build"')).toBe("pnpm build");

    const manyLines = Array.from({ length: 60 }, (_, i) => `line-${i + 1}`).join("\n");
    const preview = formatInlineOutputPreview(manyLines);
    expect(preview.clipped).toBe(true);
    expect(preview.text.startsWith("line-21")).toBe(true);
    expect(preview.text.endsWith("line-60")).toBe(true);
  });
});
