import { describe, expect, it } from "vitest";
import type { MessageRecord } from "@haoagent/shared";
import {
  buildComposerContext,
  isEnhanceDraft,
  MAX_ENHANCE_DRAFT,
  parseEnhanced,
  parseSuggestions,
} from "./composer-assist.js";

function message(overrides: Partial<MessageRecord> & { id: string }): MessageRecord {
  const now = "2026-12-20T10:00:00.000Z";
  return {
    channelId: "ch_1",
    traceId: "trace_1",
    parentMessageId: null,
    senderType: "user",
    senderBotId: null,
    targetBotId: null,
    hopDepth: 0,
    content: "",
    thought: "",
    toolCalls: [],
    attachments: [],
    status: "done",
    sourceGateway: "desktop",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as MessageRecord;
}

describe("composer context", () => {
  it("keeps only finished turns and collects touched file paths", () => {
    const context = buildComposerContext([
      message({ id: "1", senderType: "user", content: "改一下输入框" }),
      message({
        id: "2", senderType: "bot", content: "已改完",
        toolCalls: [
          { callId: "a", toolName: "Edit", args: { file_path: "src/a.ts" }, status: "completed" },
          { callId: "b", toolName: "Write", args: {}, status: "completed", filePatch: { path: "src/b.ts", lines: [], kind: "update" } },
          { callId: "c", toolName: "Bash", args: { command: "pnpm test" }, status: "completed" },
        ],
      }),
      message({ id: "3", senderType: "bot", content: "还在跑", status: "streaming" }),
      message({ id: "4", senderType: "system", content: "系统提示" }),
    ]);
    expect(context.messages).toEqual([
      { role: "user", text: "改一下输入框" },
      { role: "bot", text: "已改完" },
    ]);
    expect(context.changedPaths).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("keeps the tail of long replies and caps the window", () => {
    const long = message({ id: "1", senderType: "bot", content: "x".repeat(2000) });
    expect(buildComposerContext([long]).messages[0].text).toBe(`…${"x".repeat(1500)}`);
    const many = Array.from({ length: 9 }, (_, i) => message({ id: String(i), content: `m${i}` }));
    expect(buildComposerContext(many).messages.map((m) => m.text)).toEqual(["m3", "m4", "m5", "m6", "m7", "m8"]);
  });
});

describe("suggestion parsing", () => {
  it("accepts fenced JSON, trims, dedupes and drops malformed entries", () => {
    expect(parseSuggestions('```json\n[{"text":" 跑一下单测 ","reason":" 刚改了 3 个文件 "},{"text":"跑一下单测"},{"text":"同步到 GitHub","reason":123},{"text":""},"x"]\n```'))
      .toEqual([
        { text: "跑一下单测", reason: "刚改了 3 个文件" },
        { text: "同步到 GitHub", reason: "" },
      ]);
  });

  it("keeps at most four suggestions and rejects non-arrays", () => {
    const five = Array.from({ length: 5 }, (_, i) => ({ text: `建议 ${i}`, reason: "" }));
    expect(parseSuggestions(JSON.stringify(five))).toHaveLength(4);
    expect(parseSuggestions("没有建议")).toEqual([]);
    expect(parseSuggestions('[{"text":')).toEqual([]);
    expect(parseSuggestions("x".repeat(8001))).toEqual([]);
  });

  it("drops oversized text and collapses newlines", () => {
    expect(parseSuggestions(JSON.stringify([{ text: "a\n b", reason: "r\nr" }]))).toEqual([{ text: "a b", reason: "r r" }]);
    expect(parseSuggestions(JSON.stringify([{ text: "x".repeat(201) }]))).toEqual([]);
  });
});

describe("enhance parsing", () => {
  it("validates the draft boundary", () => {
    expect(isEnhanceDraft({ draft: "帮我改一下" })).toBe(true);
    expect(isEnhanceDraft({ draft: "   " })).toBe(false);
    expect(isEnhanceDraft({ draft: "x".repeat(MAX_ENHANCE_DRAFT + 1) })).toBe(false);
    expect(isEnhanceDraft({ draft: 1 })).toBe(false);
    expect(isEnhanceDraft(null)).toBe(false);
  });

  it("strips fences and wrapping quotes and rejects empty output", () => {
    expect(parseEnhanced('```\n"请检查 src/a.ts 的边界条件"\n```')).toBe("请检查 src/a.ts 的边界条件");
    expect(parseEnhanced("  好的  ")).toBe("好的");
    expect(() => parseEnhanced("  ")).toThrow();
  });
});
