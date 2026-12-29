import { describe, expect, it } from "vitest";
import {
  estimatePromptTokens,
  parseLegacyInjectedUserPrompt,
  truncateInjectionContent,
} from "./context-injection.js";

describe("context-injection helpers", () => {
  it("estimates CJK and Latin prompt tokens cleanly", () => {
    expect(estimatePromptTokens("")).toBe(0);
    expect(estimatePromptTokens("hello world")).toBeGreaterThan(0);
    expect(estimatePromptTokens("指令优先级与安全边界")).toBeGreaterThan(
      estimatePromptTokens("abcd")
    );
  });

  it("truncates oversized section content and marks truncated flag", () => {
    expect(truncateInjectionContent("short", 10)).toEqual({ content: "short", truncated: false });
    const cut = truncateInjectionContent("0123456789abcdef", 10);
    expect(cut.truncated).toBe(true);
    expect(cut.content).toBe("0123456789\n…");
  });

  it("splits legacy full Chinese injected system prompt while ignoring horizontal rules inside SOUL.md", () => {
    const raw = [
      "你是运行在 haoAgent 多 Bot 协同工作台中的一名专业智能体成员。",
      "",
      "## 指令优先级与安全边界",
      "1. 规则",
      "",
      "## 当前身份与人设（SOUL.md，优先级低于用户当前明确请求）",
      "人设上段",
      "",
      "---",
      "",
      "人设下段",
      "",
      "## 平台自助配置能力（MCP 服务器）",
      "配置说明",
      "",
      "---",
      "",
      "帮我查一下今天的日志",
    ].join("\n");

    const parsed = parseLegacyInjectedUserPrompt(raw);
    expect(parsed).not.toBeNull();
    expect(parsed!.userPrompt).toBe("帮我查一下今天的日志");
    expect(parsed!.injectedPrefix).toContain("人设下段");
    expect(parsed!.injectedPrefix).toContain("## 平台自助配置能力（MCP 服务器）");
    expect(parsed!.headings).toEqual([
      "指令优先级与安全边界",
      "当前身份与人设（SOUL.md，优先级低于用户当前明确请求）",
      "平台自助配置能力（MCP 服务器）",
    ]);
  });

  it("splits legacy English and dynamic-only injected prefixes", () => {
    const enRaw = [
      "You are a specialist agent member operating inside the haoAgent multi-Bot collaboration workspace.",
      "",
      "## Instruction Priority & Safety Boundaries",
      "Rules",
      "",
      "## Self-Service Platform Configuration (MCP Servers)",
      "MCP notes",
      "",
      "---",
      "",
      "Fix the failing test",
    ].join("\n");
    const enParsed = parseLegacyInjectedUserPrompt(enRaw);
    expect(enParsed?.userPrompt).toBe("Fix the failing test");
    expect(enParsed?.headings).toContain("Instruction Priority & Safety Boundaries");

    const dynRaw = [
      "[当前频道活跃工作项，仅作状态参考]",
      "<<<",
      "- item-1 [open] Test",
      ">>>",
      "",
      "---",
      "",
      "继续下一步",
    ].join("\n");
    const dynParsed = parseLegacyInjectedUserPrompt(dynRaw);
    expect(dynParsed?.userPrompt).toBe("继续下一步");
    expect(dynParsed?.headings).toEqual(["当前频道活跃工作项"]);
  });

  it("does not match ordinary user messages that happen to contain horizontal rules", () => {
    const normal = "第一段需求\n\n---\n\n第二段补充";
    expect(parseLegacyInjectedUserPrompt(normal)).toBeNull();
  });

  it("splits legacy L1 group digest and inline revision notices in zh-CN and en-US", () => {
    const l1Zh = [
      "[群聊 L1 状态卡（Epoch #2）；如需查阅更早原话请调用 search_conversations(channel_id=\"g1\")]",
      "<<<",
      "当前目标：完成审查",
      ">>>",
      "",
      "---",
      "",
      "继续处理",
    ].join("\n");
    const parsedL1Zh = parseLegacyInjectedUserPrompt(l1Zh);
    expect(parsedL1Zh?.userPrompt).toBe("继续处理");
    expect(parsedL1Zh?.headings).toEqual(["群聊 L1 状态卡（Epoch #2）"]);

    const revEn = [
      "[Before sending this message, the user made the following inline revisions/reversions to your previous replies. Treat the latest text as authoritative.]",
      "<<<",
      '- Inline revision (message m1): "old" changed to "new"',
      ">>>",
      "",
      "---",
      "",
      "Proceed now",
    ].join("\n");
    const parsedRevEn = parseLegacyInjectedUserPrompt(revEn);
    expect(parsedRevEn?.userPrompt).toBe("Proceed now");
    expect(parsedRevEn?.headings).toEqual(["Before sending this message"]);
  });
});
