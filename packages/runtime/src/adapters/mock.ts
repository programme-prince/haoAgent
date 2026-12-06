import crypto from "node:crypto";
import type { RuntimeEvent, RuntimeHealthInfo } from "@haoagent/shared";
import type { AgentRuntimeAdapter, RuntimeSession, StartSessionOptions } from "../interface.js";

/**
 * 确定性 Mock 适配器：用于自动化测试和零 Token 离线预览多 Bot 协作 UI
 */
class MockSession implements RuntimeSession {
  readonly id = `mock_${crypto.randomBytes(4).toString("hex")}`;
  readonly externalSessionId = `mock_ext_${crypto.randomBytes(4).toString("hex")}`;
  private cancelled = false;

  constructor(private readonly options: StartSessionOptions) {}

  async *sendTurn(prompt: string): AsyncIterable<RuntimeEvent> {
    this.cancelled = false;
    yield { type: "session_ready", externalSessionId: this.externalSessionId };
    yield {
      type: "thought_delta",
      text: `[${this.options.botName}] 正在分析请求并检查独立记忆...`,
    };

    const reply = prompt.includes("[FORCE_NO_REPLY]")
      ? "NO_REPLY"
      : `【${this.options.botName} (Mock)】已收到指令：「${prompt.slice(0, 120)}」。当前工作区：\`${this.options.cwd || "未设置"}\`，已挂载 ${this.options.mcpServers.length} 个 MCP 服务。`;

    const chunks = reply.match(/.{1,12}/g) ?? [reply];
    for (const chunk of chunks) {
      if (this.cancelled) {
        yield { type: "turn_complete", stopReason: "cancelled", finalText: "" };
        return;
      }
      await new Promise((r) => setTimeout(r, 15));
      yield { type: "text_delta", text: chunk };
    }

    yield { type: "turn_complete", stopReason: "end_turn", finalText: reply };
  }

  async resolveApproval(): Promise<void> {}

  async cancelTurn(): Promise<void> {
    this.cancelled = true;
  }

  async close(): Promise<void> {}
}

export class MockRuntimeAdapter implements AgentRuntimeAdapter {
  readonly type = "mock" as const;

  async checkHealth(): Promise<RuntimeHealthInfo> {
    return {
      type: "mock",
      displayName: "Mock 调试模拟器",
      description: "内置离线调试适配器，不调用真实大模型，仅用于界面测试与零 Token 联调",
      available: true,
      version: "mock-0.1.0",
      hint: "内置离线调试适配器，不消耗外部 Token",
      isDebug: true,
      models: [{ id: "mock-0.1.0", label: "Mock 0.1.0", description: "本地回显模拟器", isDefault: true }],
    };
  }

  async createSession(options: StartSessionOptions): Promise<RuntimeSession> {
    return new MockSession(options);
  }
}
