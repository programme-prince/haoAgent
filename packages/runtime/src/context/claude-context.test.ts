import { describe, expect, it } from "vitest";
import { parseClaudeContext } from "./claude-context.js";

const SID = "11223344-1234-4321-aaaa-112233445566";

function assistantEntry(
  model: { requestedModel?: string; messageModel?: string },
  overrides: Record<string, unknown> = {}
) {
  return {
    type: "assistant",
    sessionId: SID,
    ...(model.requestedModel !== undefined ? { requestedModel: model.requestedModel } : {}),
    message: {
      ...(model.messageModel !== undefined ? { model: model.messageModel } : {}),
      usage: {
        input_tokens: 180_000,
        cache_read_input_tokens: 4_000,
        output_tokens: 1_000,
      },
    },
    ...overrides,
  };
}

describe("parseClaudeContext", () => {
  it("infers 1M window for DeepSeek V4 / Flash models without [1m]", () => {
    for (const model of [
      "deepseek-flash",
      "provider/deepseek-flash",
      "deepseek-v4.1-flash",
      "DeepSeek-V4.1-Flash",
      "deepseekv4.1flash",
      "wb-deepseek-v4.1-flash",
      '["deepseek-official","deepseek-flash"]',
    ]) {
      const parsed = parseClaudeContext([assistantEntry({ requestedModel: model })], SID);
      expect(parsed, model).toEqual({
        tokens: 185_000,
        window: 1_000_000,
        lastCompaction: null,
      });
    }
  });

  it("falls back to message.model when requestedModel is unrecognized", () => {
    const parsed = parseClaudeContext(
      [assistantEntry({ requestedModel: "group/native", messageModel: "deepseek-flash" })],
      SID
    );
    expect(parsed?.window).toBe(1_000_000);
  });

  it("prefers actual served message.model over untagged requestedModel alias while honoring explicit tags", () => {
    expect(
      parseClaudeContext(
        [assistantEntry({ requestedModel: "claude-sonnet-4-6", messageModel: "deepseek-flash" })],
        SID
      )?.window
    ).toBe(1_000_000);
    expect(
      parseClaudeContext(
        [assistantEntry({ requestedModel: "claude-opus-4-6[1m]", messageModel: "claude-opus-4-6" })],
        SID
      )?.window
    ).toBe(1_000_000);
    expect(
      parseClaudeContext(
        [assistantEntry({ requestedModel: "deepseek-flash", messageModel: "group/opaque" })],
        SID
      )?.window
    ).toBe(1_000_000);
  });

  it("keeps [1m] at 1M, legacy DeepSeek at 128K, Claude at 200K, and unknown at null", () => {
    expect(parseClaudeContext([assistantEntry({ requestedModel: "routing[1m]" })], SID)?.window).toBe(1_000_000);
    expect(parseClaudeContext([assistantEntry({ requestedModel: "deepseek-chat" })], SID)?.window).toBe(128_000);
    expect(parseClaudeContext([assistantEntry({ requestedModel: "deepseek-reasoner" })], SID)?.window).toBe(128_000);
    expect(parseClaudeContext([assistantEntry({ requestedModel: "deepseek-v3" })], SID)?.window).toBe(128_000);
    expect(parseClaudeContext([assistantEntry({ requestedModel: "claude-sonnet-4-6" })], SID)?.window).toBe(200_000);
    expect(parseClaudeContext([assistantEntry({ requestedModel: "other" })], SID)?.window).toBeNull();
  });

  it("ignores sidechain entries and preserves window across compact_boundary", () => {
    const parsed = parseClaudeContext(
      [
        assistantEntry({ requestedModel: "deepseek-flash" }),
        assistantEntry({ requestedModel: "other" }, { isSidechain: true }),
        {
          type: "system",
          subtype: "compact_boundary",
          sessionId: SID,
          compactMetadata: { trigger: "auto", postTokens: 12_000 },
        },
      ],
      SID
    );
    expect(parsed).toEqual({
      tokens: 12_000,
      window: 1_000_000,
      lastCompaction: { automatic: true, tokens: 12_000 },
    });
  });
});
