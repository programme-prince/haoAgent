import { describe, expect, it } from "vitest";
import { MockRuntimeAdapter } from "./mock.js";

function createSession() {
  const adapter = new MockRuntimeAdapter();
  return adapter.createSession({
    botId: "mock-bot",
    botName: "MockBot",
    channelId: "ch_dm_mock",
    cwd: process.cwd(),
    systemPrompt: "",
    mcpServers: [],
    runtimeConfig: {},
    approvalPolicy: "ask-all",
  });
}

describe("MockSession steerTurn lifecycle", () => {
  it("drains a steer injected mid-turn into the active reply", async () => {
    const session = await createSession();
    let steered = false;
    let finalText = "";
    for await (const ev of session.sendTurn("[SLOW_TURN] start")) {
      if (!steered && ev.type === "text_delta") {
        steered = true;
        await session.steerTurn?.("补充检查");
      }
      if (ev.type === "turn_complete") {
        finalText = ev.finalText;
      }
    }
    expect(steered).toBe(true);
    expect(finalText).toContain("【插话响应】");
    expect(finalText).toContain("补充检查");
  });

  it("rejects steerTurn while suspended on turn_complete and after turn finishes", async () => {
    const session = await createSession();
    const iter = session.sendTurn("short")[Symbol.asyncIterator]();
    let sawTurnComplete = false;
    while (true) {
      const next = await iter.next();
      if (next.done) break;
      if (next.value.type === "turn_complete") {
        sawTurnComplete = true;
        await expect(session.steerTurn?.("too late")).rejects.toThrow("当前轮次尚未就绪或已结束");
        break;
      }
    }
    expect(sawTurnComplete).toBe(true);
    await iter.return?.(undefined);
    await expect(session.steerTurn?.("after close")).rejects.toThrow("当前轮次尚未就绪或已结束");
  });
});
