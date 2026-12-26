import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MessageTimelineBlock } from "@haoagent/shared";
import { startDaemonServer, type DaemonInstance } from "../server.js";
import { openDaemonDatabase } from "../db/schema.js";
import {
  applyRevisionPatches,
  buildUnsyncedRevisionsNotice,
  parseRevisionResponse,
  revertRevisionPatches,
} from "./message-revision.js";

describe("message-revision pure helpers", () => {
  it("returns just the explanation when the model emits unescaped LaTeX in its answer", () => {
    const reply = String.raw`这行式子的意思是：把函数 $f(x)$ 在点 $a$ 附近近似成多项式。
$\sum_{k=0}^n \frac{f^{(k)}(a)}{k!}(x-a)^k$ 表示从 0 阶加到 $n$ 阶。`;
    const raw = `{"mode":"answer","reply":"${reply}","patches":[]}`;
    for (const input of [raw, "下面是解释：\n" + raw, raw + "\n以上是解释。", "```json\n" + raw + "\n```", JSON.stringify(raw)]) {
      expect(parseRevisionResponse(input)).toEqual({ mode: "answer", reply, patches: [] });
    }
  });

  it("distinguishes math commands from JSON escapes and keeps properly escaped values intact", () => {
    const reply = String.raw`$\frac{1}{2} + \theta \times \beta \rightarrow \nabla$`;
    const expected = { mode: "answer", reply, patches: [] };
    expect(parseRevisionResponse(`{"mode":"answer","reply":"${reply}","patches":[]}`)).toEqual(expected);
    expect(parseRevisionResponse(JSON.stringify(expected))).toEqual(expected);
    const mixed = String.raw`{"mode":"answer","reply":"第一行\n\"第二行\" $\\sum_{i=0}^n \frac{x}{2}$","patches":[]}`;
    expect(parseRevisionResponse(mixed).reply).toBe('第一行\n"第二行" $\\sum_{i=0}^n \\frac{x}{2}$');
  });

  it("never exposes broken envelopes or applies patches recovered from malformed JSON", () => {
    for (const raw of [
      '{"mode":"answer","reply":"","patches":[]}',
      '{"mode":"answer","reply":"截断的回答',
      String.raw`{"mode":"revise","reply":"已修改","patches":[{"find":"x","replace":"$\sum_i$"}]}`,
    ]) {
      const parsed = parseRevisionResponse(raw);
      expect(parsed.mode).toBe("answer");
      expect(parsed.patches).toEqual([]);
      expect(parsed.reply).toContain("重试");
      expect(parsed.reply).not.toMatch(/mode|reply|patches/);
    }
  });

  it("parses fenced JSON, raw JSON, and safely falls back to answer mode on plain text", () => {
    const fenced = parseRevisionResponse(
      '```json\n{"mode":"revise","reply":"已修改","patches":[{"find":"**会话 → 活动记录**","replace":"**会话 → hook记录**"}]}\n```'
    );
    expect(fenced.mode).toBe("revise");
    expect(fenced.patches).toEqual([
      { find: "**会话 → 活动记录**", replace: "**会话 → hook记录**" },
    ]);

    const plain = parseRevisionResponse("这是因为活动记录已有现成入口。");
    expect(plain.mode).toBe("answer");
    expect(plain.patches).toEqual([]);
    expect(plain.reply).toContain("活动记录");
  });

  it("applies and reverts patches in Markdown tables and blocks while disambiguating duplicates", () => {
    const original = [
      "### 界面放哪里",
      "",
      "| 位置 | 用途 |",
      "| --- | --- |",
      "| **项目设置 → Hooks** | 首版主入口 |",
      "| **会话 → 活动记录** | 显示本轮触发了哪些 Hook |",
      "",
      "另外说明：这里也提到了 会话 → 活动记录 作为旧名称参考。",
    ].join("\n");

    const blocks: MessageTimelineBlock[] = [
      { type: "thought", text: "思考如何放入口" },
      { type: "text", text: original },
    ];

    const applied = applyRevisionPatches(
      original,
      blocks,
      [{ find: "**会话 → 活动记录**", replace: "**会话 → hook记录**" }],
      {
        selectedText: "会话 → 活动记录",
        prefixContext: "首版主入口",
        suffixContext: "显示本轮触发了哪些 Hook",
      }
    );

    expect(applied.appliedPatches).toHaveLength(1);
    expect(applied.content).toContain("| **会话 → hook记录** | 显示本轮触发了哪些 Hook |");
    expect(applied.content).toContain("旧名称参考");
    expect(applied.appliedPatches[0].originalText).toBe("会话 → 活动记录");
    expect(applied.appliedPatches[0].revisedText).toBe("会话 → hook记录");
    expect((applied.blocks[1] as { type: "text"; text: string }).text).toBe(applied.content);

    const reverted = revertRevisionPatches(
      applied.content,
      applied.blocks,
      applied.appliedPatches
    );
    expect(reverted.revertedCount).toBe(1);
    expect(reverted.content).toBe(original);
    expect((reverted.blocks[1] as { type: "text"; text: string }).text).toBe(original);
  });

  it("formats unsynced applied and reverted revisions for context sync", () => {
    const notice = buildUnsyncedRevisionsNotice([
      {
        id: "rev_1",
        messageId: "msg_1",
        channelId: "ch_1",
        selectedText: "会话 → 活动记录",
        userInstruction: '我希望的是"会话 → hook记录"',
        assistantNote: "已修改",
        patches: [
          {
            originalMarkdown: "**会话 → 活动记录**",
            revisedMarkdown: "**会话 → hook记录**",
            originalText: "会话 → 活动记录",
            revisedText: "会话 → hook记录",
            prefixContext: "",
            suffixContext: "",
          },
        ],
        status: "reverted",
        syncedToRuntime: false,
        createdAt: new Date().toISOString(),
        revertedAt: new Date().toISOString(),
      },
    ]);
    expect(notice).toContain("撤销修订");
    expect(notice).toContain("会话 → hook记录");
    expect(notice).toContain("会话 → 活动记录");
  });
});

describe("inline message revision end-to-end", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-rev-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
    });
    daemon.settingsStore.updateSettings({ uiLocale: "zh-CN" });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("revises a bot message in-place silently, preserves turn duration, and syncs revert on next turn", async () => {
    const bot = daemon.botRegistry.createBot({
      id: "planner",
      name: "Planner",
      role: "架构设计",
      persona: "",
      avatar: "",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      isMaster: true,
      extraMcpServers: [],
      approvalPolicy: "ask-all",
    });

    const channelId = `ch_dm_${bot.id}`;
    const createdAt = "2026-12-13T10:00:00.000Z";
    const updatedAt = "2026-12-13T10:00:35.000Z";
    const originalMd = [
      "### 界面放哪里",
      "",
      "| 位置 | 用途 |",
      "| --- | --- |",
      "| **会话 → 活动记录** | 显示本轮触发了哪些 Hook |",
    ].join("\n");

    const botMsgId = "msg_000000000_seed";
    const seedDb = openDaemonDatabase(path.join(tmpDir, "haoagent.db"));
    try {
      seedDb
        .prepare(
          `INSERT INTO messages
           (id, channel_id, trace_id, parent_message_id, sender_type, sender_bot_id, target_bot_id,
            hop_depth, content, thought, tool_calls_json, blocks_json, attachments_json, status,
            source_gateway, created_at, updated_at)
           VALUES (?, ?, 'trc_seed', NULL, 'bot', ?, NULL, 0, ?, '', '[]', ?, '[]', 'done', 'desktop', ?, ?)`
        )
        .run(
          botMsgId,
          channelId,
          bot.id,
          originalMd,
          JSON.stringify([{ type: "text", text: originalMd }]),
          createdAt,
          updatedAt
        );
    } finally {
      seedDb.close();
    }

    // 1. 纯追问不改动原文
    const askRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${channelId}/messages/${botMsgId}/revise`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          selectedText: "会话 → 活动记录",
          instruction: "为什么放在活动记录里？",
        }),
      }
    );
    expect(askRes.status).toBe(200);
    const askJson = (await askRes.json()) as { mode: string; reply: string; message: { content: string } };
    expect(askJson.mode).toBe("answer");
    expect(askJson.message.content).toBe(originalMd);

    // 2. 修订意见原地更新且不新增可见聊天消息
    const revRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${channelId}/messages/${botMsgId}/revise`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          selectedText: "会话 → 活动记录",
          prefixContext: "用途",
          suffixContext: "显示本轮触发了哪些 Hook",
          instruction: '我希望的是"会话 → hook记录"',
        }),
      }
    );
    expect(revRes.status).toBe(200);
    const revJson = (await revRes.json()) as {
      mode: string;
      revision: { id: string; status: string };
      message: { content: string; updatedAt: string; revisions?: unknown[] };
    };
    expect(revJson.mode).toBe("revise");
    expect(revJson.message.content).toContain("| **会话 → hook记录** |");
    expect(revJson.message.updatedAt).toBe(updatedAt);
    expect(revJson.message.revisions).toHaveLength(1);

    // 主消息流仍只有这一条消息，没有多出可见的隐藏修订对话气泡
    const listed = daemon.collabEngine.listMessages(channelId);
    expect(listed).toHaveLength(1);
    expect(listed[0].content).toContain("会话 → hook记录");
    expect((listed[0].blocks?.[0] as { type: "text"; text: string }).text).toContain("会话 → hook记录");

    // 3. 撤销修订恢复原文并标记 unsynced，下一轮用户消息会自动把撤销记录同步给运行时
    const undoRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${channelId}/messages/${botMsgId}/revisions/${revJson.revision.id}/revert`,
      { method: "POST" }
    );
    expect(undoRes.status).toBe(200);
    const undoJson = (await undoRes.json()) as {
      message: { content: string; revisions?: Array<{ status: string; syncedToRuntime: boolean }> };
    };
    expect(undoJson.message.content).toBe(originalMd);
    expect(undoJson.message.revisions?.[0]?.status).toBe("reverted");
    expect(undoJson.message.revisions?.[0]?.syncedToRuntime).toBe(false);

    // 发送下一条普通消息后，未同步的撤销记录被注入并置为 synced
    const sendRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${channelId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "按上面的方案开始实现" }),
    });
    expect(sendRes.status).toBe(202);

    // 等待 mock 回合完成
    for (let i = 0; i < 40; i++) {
      const msgs = daemon.collabEngine.listMessages(channelId);
      const last = msgs[msgs.length - 1];
      if (msgs.length >= 3 && last.senderType === "bot" && last.status === "done") {
        // Mock 回显会包含同步提示块
        expect(last.content).toContain("原位修订/撤销");
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    const finalMsgs = daemon.collabEngine.listMessages(channelId);
    expect(finalMsgs[0].revisions?.[0]?.syncedToRuntime).toBe(true);
  });
});
