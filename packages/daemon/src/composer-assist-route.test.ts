import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: typeof DatabaseSyncType };
import { startDaemonServer, type DaemonInstance } from "./server.js";

/**
 * 输入框辅助接口的路由级行为：
 * - 建议与增强分开计数，自动生成的建议不能挡住用户手动按的 Ctrl+J。
 * - 两个接口都会把最近对话发给模型，只允许本机工作台调用。
 */
describe("daemon composer assist routes", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;
  let channelId: string;
  /** 每个 in-flight 请求的解析函数；测试用它精确控制"生成中"的时长。 */
  let pendingTurns: Array<(text: string) => void> = [];
  /** true 时模型调用会一直挂着，直到测试显式 resolve。 */
  let holdTurns = false;

  beforeEach(async () => {
    pendingTurns = [];
    holdTurns = false;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-assist-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
    });
    // 桩掉运行时：避免测试真的拉起 Claude SDK，同时能精确控制"生成中"的时间窗。
    vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async () => ({
      id: "stub",
      async *sendTurn() {
        if (holdTurns) {
          await new Promise<string>((resolve) => pendingTurns.push(resolve));
        }
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "[]" } as never;
      },
      resolveApproval: async () => {},
      cancelTurn: async () => {},
      close: async () => {},
    }) as never);

    const bot = daemon.botRegistry.createBot({
      id: "helper", name: "Helper", role: "", persona: "", avatar: "",
      runtimeType: "claude-sdk", runtimeConfig: {}, workspaceRoot: tmpDir,
      isMaster: true, extraMcpServers: [], approvalPolicy: "ask-all",
    });
    channelId = `ch_dm_${bot.id}`;

    // 建议接口在没有历史消息时会直接返回空数组、根本不会调用模型。
    // 这里直接写库造一轮已完成的对话，保证请求真的会走到模型。
    const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO messages
       (id, channel_id, trace_id, parent_message_id, sender_type, sender_bot_id, target_bot_id, hop_depth, content, thought, tool_calls_json, blocks_json, attachments_json, status, source_gateway, created_at, updated_at, group_reply_mode)
       VALUES (?, ?, ?, NULL, ?, NULL, NULL, 0, ?, '', '[]', '[]', '[]', 'done', 'desktop', ?, ?, NULL)`
    ).run("msg_seed_user", channelId, "trace_seed", "user", "帮我改一下输入框", now, now);
    db.prepare(
      `INSERT INTO messages
       (id, channel_id, trace_id, parent_message_id, sender_type, sender_bot_id, target_bot_id, hop_depth, content, thought, tool_calls_json, blocks_json, attachments_json, status, source_gateway, created_at, updated_at, group_reply_mode)
       VALUES (?, ?, ?, NULL, ?, NULL, NULL, 0, ?, '', '[]', '[]', '[]', 'done', 'desktop', ?, ?, NULL)`
    ).run("msg_seed_bot", channelId, "trace_seed", "bot", "已经改完了，还需要跑一次单测。", now, now);
    db.close();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("rejects cross-origin calls that would leak conversation context to the model", async () => {
    const res = await fetch(`${daemon.baseUrl}/api/v1/channels/${channelId}/composer-suggestions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: "{}",
    });
    expect(res.status).toBe(403);
    // 被拒后不应该真的发起模型调用。
    expect(pendingTurns.length).toBe(0);
  });

  it("accepts the local desktop origin", async () => {
    const res = await fetch(`${daemon.baseUrl}/api/v1/channels/${channelId}/composer-suggestions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "null" },
      body: "{}",
    });
    expect(res.status).toBe(200);
  });

  it("does not let a running suggestion block a concurrent enhance", async () => {
    holdTurns = true;
    const suggestions = fetch(`${daemon.baseUrl}/api/v1/channels/${channelId}/composer-suggestions`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    const enhance = fetch(`${daemon.baseUrl}/api/v1/channels/${channelId}/composer-enhance`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ draft: "改一下输入框" }),
    });
    // 等两个请求都进入"生成中"，确认它们没有互相挡下。
    await vi.waitFor(() => expect(pendingTurns.length).toBe(2));
    pendingTurns.forEach((resolve) => resolve("[]"));
    const [suggestionsRes, enhanceRes] = await Promise.all([suggestions, enhance]);
    expect(suggestionsRes.status).toBe(200);
    expect(enhanceRes.status).toBe(200);
  });

  it("rejects a second suggestion for the same channel while one is running", async () => {
    holdTurns = true;
    const first = fetch(`${daemon.baseUrl}/api/v1/channels/${channelId}/composer-suggestions`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    await vi.waitFor(() => expect(pendingTurns.length).toBe(1));
    const second = await fetch(`${daemon.baseUrl}/api/v1/channels/${channelId}/composer-suggestions`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    expect(second.status).toBe(409);
    pendingTurns.forEach((resolve) => resolve("[]"));
    await first;
  });

  it("rejects an empty or oversized enhancement draft", async () => {
    const empty = await fetch(`${daemon.baseUrl}/api/v1/channels/${channelId}/composer-enhance`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ draft: "   " }),
    });
    expect(empty.status).toBe(400);
    const huge = await fetch(`${daemon.baseUrl}/api/v1/channels/${channelId}/composer-enhance`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ draft: "x".repeat(4001) }),
    });
    expect(huge.status).toBe(400);
  });
});
