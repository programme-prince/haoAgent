import crypto from "node:crypto";
import { RUNTIME_METADATA, type RuntimeEvent, type RuntimeHealthInfo } from "@haoagent/shared";
import type { AgentRuntimeAdapter, RuntimeSession, StartSessionOptions } from "../interface.js";

/**
 * 确定性 Mock 适配器：用于自动化测试和零 Token 离线预览多 Bot 协作 UI
 */
class MockSession implements RuntimeSession {
  readonly id = `mock_${crypto.randomBytes(4).toString("hex")}`;
  readonly externalSessionId = `mock_ext_${crypto.randomBytes(4).toString("hex")}`;
  private cancelled = false;
  private completing = false;
  private finished = false;
  private readonly pendingSteers: string[] = [];

  constructor(private readonly options: StartSessionOptions) {}

  async *sendTurn(prompt: string): AsyncIterable<RuntimeEvent> {
    this.cancelled = false;
    this.completing = false;
    this.finished = false;
    this.pendingSteers.length = 0;
    yield { type: "session_ready", externalSessionId: this.externalSessionId };
    yield {
      type: "thought_delta",
      text: `[${this.options.botName}] 正在分析请求并检查独立记忆...`,
    };

    const buildReply = (inputPrompt: string): string => {
      if (inputPrompt.includes("[HAOAGENT_INLINE_REVISION]")) {
        const selectedMatch = inputPrompt.match(/选中片段：(.+)/);
        const instructionMarker = "【用户提问 / 修改意见】\n";
        const replyMarker = "\n\n【原回复 Markdown】";
        const selected = selectedMatch?.[1]?.trim() ?? "";
        const instructionStart = inputPrompt.indexOf(instructionMarker);
        const instructionEnd =
          instructionStart >= 0
            ? inputPrompt.indexOf(replyMarker, instructionStart + instructionMarker.length)
            : -1;
        const instruction =
          instructionStart >= 0 && instructionEnd >= 0
            ? inputPrompt.slice(instructionStart + instructionMarker.length, instructionEnd).trim()
            : "";
        const quotedReplacement =
          instruction.match(/[“"「『]([^“”"「」『』]+)[”"」』]/)?.[1]?.trim() ??
          instruction.match(/(?:改成|改为|换成|变成|应该是)\s*([^\n。！？!?]+)/)?.[1]?.trim() ??
          "";
        const looksLikeQuestionOnly =
          !quotedReplacement &&
          (/[？?]$/.test(instruction) || /^(为什么|怎么|什么是|能否|请问)/.test(instruction));

        if (!looksLikeQuestionOnly && selected && quotedReplacement && quotedReplacement !== selected) {
          return JSON.stringify({
            mode: "revise",
            reply: `已将「${selected}」修订为「${quotedReplacement}」，后续将按新版本执行。`,
            patches: [{ find: selected, replace: quotedReplacement }],
          });
        }
        return JSON.stringify({
          mode: "answer",
          reply: `（Mock 说明）针对「${selected || "选中内容"}」：${instruction || "已收到追问"}。`,
          patches: [],
        });
      }
      if (inputPrompt.includes("[FORCE_NO_REPLY]")) {
        return "NO_REPLY";
      }
      return `【${this.options.botName} (Mock)】已收到指令：「${inputPrompt.slice(0, 120)}」。当前工作区：\`${this.options.cwd || "未设置"}\`，已挂载 ${this.options.mcpServers.length} 个 MCP 服务。`;
    };

    const chunkDelayMs = prompt.includes("[SLOW_TURN]") ? 45 : 15;
    let combinedFinal = "";
    const streamText = async function* (
      self: MockSession,
      text: string,
      delayMs: number
    ): AsyncIterable<RuntimeEvent> {
      const chunks = text.match(/.{1,12}/g) ?? [text];
      for (const chunk of chunks) {
        if (self.cancelled) {
          return;
        }
        await new Promise((r) => setTimeout(r, delayMs));
        if (self.cancelled) {
          return;
        }
        yield { type: "text_delta", text: chunk };
      }
    };

    try {
      const firstReply = buildReply(prompt);
      for await (const ev of streamText(this, firstReply, chunkDelayMs)) {
        yield ev;
      }
      if (this.cancelled) {
        yield { type: "turn_complete", stopReason: "cancelled", finalText: "" };
        return;
      }
      combinedFinal = firstReply;

      while (this.pendingSteers.length > 0 && !this.cancelled) {
        const steered = this.pendingSteers.shift()!;
        const followUp = `\n\n【插话响应】已按新指示继续：「${steered.slice(0, 120)}」。`;
        for await (const ev of streamText(this, followUp, 15)) {
          yield ev;
        }
        if (this.cancelled) {
          yield { type: "turn_complete", stopReason: "cancelled", finalText: "" };
          return;
        }
        combinedFinal += followUp;
      }

      this.completing = true;
      yield { type: "turn_complete", stopReason: "end_turn", finalText: combinedFinal };
    } finally {
      this.completing = false;
      this.finished = true;
    }
  }

  async steerTurn(prompt: string): Promise<void> {
    if (this.cancelled || this.completing || this.finished) {
      throw new Error("当前轮次尚未就绪或已结束");
    }
    this.pendingSteers.push(prompt);
  }

  async resolveApproval(): Promise<void> {}

  async cancelTurn(): Promise<void> {
    this.cancelled = true;
  }

  async close(): Promise<void> {}
}

export class MockRuntimeAdapter implements AgentRuntimeAdapter {
  readonly type = "mock" as const;
  readonly capabilities = RUNTIME_METADATA.mock.capabilities;

  async checkHealth(): Promise<RuntimeHealthInfo> {
    return {
      type: "mock",
      displayName: "Mock 调试模拟器",
      description: "内置离线调试适配器，不调用真实大模型，仅用于界面测试与零 Token 联调",
      available: true,
      version: "mock-0.1.0",
      hint: "内置离线调试适配器，不消耗外部 Token",
      hintCode: "runtime.hint.mockOffline",
      isDebug: true,
      models: [{ id: "mock-0.1.0", label: "Mock 0.1.0", description: "本地回显模拟器", descriptionCode: "runtime.modelDesc.mockDefault", isDefault: true }],
    };
  }

  async createSession(options: StartSessionOptions): Promise<RuntimeSession> {
    return new MockSession(options);
  }
}
