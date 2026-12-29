import { describe, expect, it } from "vitest";
import {
  SHARED_SYSTEM_PROMPT_BASE,
  SHARED_SYSTEM_PROMPT_BASE_EN,
  buildSharedSystemPrompt,
  buildTaskProgressPrompt,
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

describe("buildTaskProgressPrompt", () => {
  it.each([
    ["claude-sdk", ["TaskCreate", "TaskUpdate", "TodoWrite"]],
    ["codex-app", ["update_plan"]],
    ["opencode", ["todowrite"]],
    ["antigravity", ["update_steps"]],
    ["dsh", ["todo_write"]],
    ["acp", ["ACP"]],
  ] as const)("returns bilingual guidance for %s", (runtimeType, tokens) => {
    const zh = buildTaskProgressPrompt(runtimeType, "zh-CN");
    const en = buildTaskProgressPrompt(runtimeType, "en-US");
    expect(zh).toContain("## 任务进度展示");
    expect(en).toContain("## Task Progress Tracking");
    expect(en).not.toMatch(HAN_RE);
    expect(zh).toContain("优先调用 haoagent-hub MCP 工具 `report_task_progress`");
    expect(en).toContain("first call the haoagent-hub MCP tool `report_task_progress`");
    expect(zh).toContain("仅当 MCP 工具不可用");
    expect(en).toContain("Only if the MCP tool is unavailable");
    expect(zh).toContain("3–8");
    expect(en).toContain("3–8");
    for (const token of tokens) {
      expect(zh).toContain(token);
      expect(en).toContain(token);
    }
    expect(zh).toContain("in_progress");
    expect(en).toContain("in_progress");
    expect(buildTaskProgressPrompt(runtimeType, "zh-CN")).toBe(zh);
    expect(buildTaskProgressPrompt(runtimeType, "en-US")).toBe(en);
  });

  it("uses conditional wording for dsh/acp without hardcoding unsupported vendor tools", () => {
    for (const locale of ["zh-CN", "en-US"] as const) {
      const acp = buildTaskProgressPrompt("acp", locale);
      expect(acp).not.toContain("update_steps");
      expect(acp).not.toContain("todowrite");
      expect(acp).not.toContain("TaskCreate");
      expect(acp).not.toContain("update_plan");
    }
    expect(buildTaskProgressPrompt("dsh", "zh-CN")).toContain("若当前会话提供");
    expect(buildTaskProgressPrompt("dsh", "en-US")).toContain("If the current session provides");
  });

  it.each(["pi", "pty", "mock", undefined] as const)(
    "omits task progress guidance for %s",
    (runtimeType) => {
      expect(buildTaskProgressPrompt(runtimeType, "zh-CN")).toBe("");
      expect(buildTaskProgressPrompt(runtimeType, "en-US")).toBe("");
    }
  );
});
