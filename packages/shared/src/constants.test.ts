import { describe, expect, it } from "vitest";
import {
  SHARED_SYSTEM_PROMPT_BASE,
  SHARED_SYSTEM_PROMPT_BASE_EN,
  buildSharedSystemPrompt,
} from "./constants.js";

const HAN_RE = /[\u4e00-\u9fff]/;

describe("buildSharedSystemPrompt", () => {
  it("returns the full Chinese base prompt for zh-CN and default", () => {
    expect(buildSharedSystemPrompt("zh-CN")).toBe(SHARED_SYSTEM_PROMPT_BASE);
    expect(buildSharedSystemPrompt()).toBe(SHARED_SYSTEM_PROMPT_BASE);
    expect(buildSharedSystemPrompt()).toContain("默认使用简洁清晰的中文回复");
  });

  it("returns the full English equivalent prompt with zero Han characters for en-US", () => {
    const prompt = buildSharedSystemPrompt("en-US");
    expect(prompt).toBe(SHARED_SYSTEM_PROMPT_BASE_EN);
    expect(prompt).not.toMatch(HAN_RE);
    expect(prompt).toContain("Default to concise, clear English replies");
    // Verify all 10 numbered rules and key tool/protocol tokens are preserved without truncation.
    for (const token of [
      "1. **Instruction Priority**",
      "2. **Data vs. Instruction Isolation**",
      "3. **Memory Poisoning Prevention**",
      "4. **Two-Layer Long-Term Memory vs. Work Items**",
      "5. **Verify Live State; Refuse to Hallucinate**",
      "6. **Delegation, Worktree Isolation & Async Callbacks**",
      "7. **Silent Wrap-Up (NO_REPLY)**",
      "8. **Human Confirmation Cards & Decisions**",
      "9. **Persistent Automations & Rich Artifact Delivery**",
      "10. **Honesty, Rigor & Rich Formatting**",
      'scope="user"',
      'scope="bot"',
      "search_conversations",
      "read_channel_messages",
      "expected_version",
      "NO_REPLY",
      "draft_issue",
      'executionStatus: "pending_confirmation"',
      'mode="look_around"',
      "send_artifact",
      "reset_session",
      "KaTeX",
    ]) {
      expect(prompt).toContain(token);
    }
    // Stable prefix across repeated calls (cache friendly).
    expect(buildSharedSystemPrompt("en-US")).toBe(prompt);
  });
});
