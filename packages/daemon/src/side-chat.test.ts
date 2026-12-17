import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeSession } from "@haoagent/runtime";
import type { SideChat } from "@haoagent/shared";
import { startDaemonServer, type DaemonInstance } from "./server.js";

describe("read-only side chats", () => {
  let dir: string;
  let daemon: DaemonInstance;
  let parent: string;
  let chat: SideChat;
  const start = () => startDaemonServer({ port: 0, dataDir: dir, watchMemoryFiles: false,
    seedDefaults: false, startAutomationScheduler: false });

  const post = (channel: string, body: object, action = "side-chats", auth?: string) =>
    fetch(`${daemon.baseUrl}/api/v1/channels/${channel}/${action}`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Haoagent-Review": "confirm",
        ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body),
    });

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-side-test-"));
    daemon = await start();
    const bot = daemon.botRegistry.createBot({ id: "alpha", name: "Alpha", role: "test", persona: "", avatar: "",
      runtimeType: "codex-app", runtimeConfig: {}, workspaceRoot: dir, isMaster: true, extraMcpServers: [], approvalPolicy: "full-auto" });
    const engine = daemon.collabEngine;
    parent = engine.createBotSession(bot.id, { runtimeType: "codex-app", approvalPolicy: "full-auto" },
      { workspaceRoot: dir, worktreeBranch: "sandbox" }).id;
    const message = (engine as any).insertMessage({ channelId: parent, traceId: "test", senderType: "user",
      senderBotId: null, targetBotId: null, parentMessageId: null, hopDepth: 0, content: "unselected text | selection",
      thought: "", toolCalls: [], attachments: [], status: "done", sourceGateway: "desktop" });
    const response = await post(parent, { action: "open", messageId: message.id, selection: "selection" });
    expect(response.ok).toBe(true);
    chat = ((await response.json()) as { chat: SideChat }).chat;
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("rejects ordinary sends, queue, steering, writable fork and HTTP or MCP dispatch to a side id", async () => {
    const engine = daemon.collabEngine;
    expect(engine.getChannel(chat.id)).toBeNull();
    expect(engine.getChannel(parent)?.session?.approvalPolicy).toBe("full-auto");
    const create = vi.spyOn(daemon.runtimeManager, "createSession").mockRejectedValue(new Error("unexpected runtime"));
    for (const mode of ["normal", "queue", "steer"]) {
      expect((await post(chat.id, { content: "write", mode }, "messages")).ok).toBe(false);
    }
    expect((await post(chat.id, {}, "fork")).ok).toBe(false);
    expect((await post(chat.id, { task: "write", title: "write" }, "dispatch-subsession")).ok).toBe(false);
    const ctx = { botId: "alpha", channelId: parent, traceId: "test", hopDepth: 0 };
    const token = daemon.tokenRegistry.issue(ctx);
    const response = await fetch(`${daemon.baseUrl}/mcp`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "dispatch_subsession",
        arguments: { session_id: chat.id, title: "test", task: "write", approval_policy: "full-auto" } } }),
    });
    const result = await response.json() as { result: { isError?: boolean; content: { text: string }[] } };
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0].text).toContain(chat.id);
    expect(engine.listChannelQueue(chat.id)).toEqual([]);
    expect(create).not.toHaveBeenCalled();
    expect(engine.forkChannelSession(parent, { upToMessageId: chat.sourceMessageId }).copiedCount).toBe(1);
  });

  it("fails closed on a tool event and ignores client policy, cwd, MCP and runtime overrides", async () => {
    const engine = daemon.collabEngine;
    const create = vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async () => ({
      id: "isolated", async *sendTurn(prompt) {
        expect(prompt).not.toContain("unselected text");
        yield { type: "tool_call", toolCall: { callId: "write", toolName: "Write", args: {}, status: "running" } };
        throw new Error("unexpected resume");
      }, async close() {}, async cancelTurn() {}, async resolveApproval() {},
    } as RuntimeSession));
    const input = { action: "ask", id: chat.id, revision: chat.revision, question: "write",
      approvalPolicy: "full-auto", runtimeType: "codex-app", cwd: dir, mcpServers: [{ name: "hub" }] };
    expect((await post(parent, input)).status).toBe(202);
    const result = await engine.sideChats.wait(parent, chat.id);
    expect(result.turns[0].status).toBe("error");
    expect(result.draft).toBe("write");
    expect(create.mock.calls[0][0]).toBe("claude-sdk");
    expect(create.mock.calls[0][1]).toMatchObject({ reviewOnly: true, approvalPolicy: "ask-all", mcpServers: [] });
    expect(create.mock.calls[0][1].cwd).not.toBe(dir);
    expect(create.mock.calls[0][1].resumeExternalSessionId).toBeUndefined();
    expect(engine.listMessages(parent)).toHaveLength(1);
    expect((await post(parent, input)).status).toBe(409);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("persists parent, branch point, workspace, draft and answers across daemon restart", async () => {
    vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({
      id: "isolated", async *sendTurn() { yield { type: "turn_complete", finalText: "answer", stopReason: "end_turn" }; },
      async close() {}, async cancelTurn() {}, async resolveApproval() {},
    });
    await post(parent, { action: "ask", id: chat.id, revision: chat.revision, question: "explain" });
    const answered = await daemon.collabEngine.sideChats.wait(parent, chat.id);
    expect(answered.turns[0].answer).toBe("answer");
    await post(parent, { action: "draft", id: chat.id, revision: answered.revision, draft: "follow up" });
    await daemon.close();
    daemon = await start();
    const [restored] = daemon.collabEngine.sideChats.list(parent);
    expect(restored).toMatchObject({ id: chat.id, parentSessionId: parent, workspaceRoot: dir,
      sourceMessageId: chat.sourceMessageId, worktreeBranch: "sandbox", quote: "selection", draft: "follow up",
      turns: [{ question: "explain", answer: "answer", status: "done" }] });
    expect((await post("ch_dm_alpha", { action: "wait", id: chat.id })).ok).toBe(false);
    expect((await post("ch_dm_alpha", { action: "open", messageId: chat.sourceMessageId })).ok).toBe(false);
    expect(daemon.collabEngine.deleteChannel(parent)).toBe(true);
    expect(daemon.collabEngine.sideChats.list(parent)).toEqual([]);
  });
});
