import { describe, expect, it } from "vitest";
import { SHARED_SYSTEM_PROMPT_BASE, buildSharedSystemPrompt } from "./constants.js";

describe("buildSharedSystemPrompt", () => {
  it("keeps Chinese as the default reply language", () => {
    expect(buildSharedSystemPrompt("zh-CN")).toBe(SHARED_SYSTEM_PROMPT_BASE);
    expect(buildSharedSystemPrompt()).toContain("默认使用简洁清晰的中文回复");
  });

  it("switches the default reply language to English for en-US", () => {
    const prompt = buildSharedSystemPrompt("en-US");
    expect(prompt).toContain("默认使用简洁清晰的英文回复");
    expect(prompt).not.toContain("默认使用简洁清晰的中文回复");
    expect(prompt).toContain("默认使用简洁清晰的英文回复（若用户明确使用其他语言提问或要求，则跟随用户语言）");
  });
});
