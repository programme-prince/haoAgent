import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRecord, BotDispatchDetail, ChannelRecord, MessageRecord, ProjectRecord } from "@haoagent/shared";
import {
  buildProjectDispatchPrompt,
  deriveSessionTitleFromPrompt,
  extractGroupResultSummary,
  GROUP_RESULT_END_MARKER,
  GROUP_RESULT_START_MARKER,
  parseGitShortStat,
  readGitShortStat,
} from "./core/group-execution-helpers.js";
import { startDaemonServer, type DaemonInstance } from "./server.js";

let temp: string;
let repoRoot: string;
let daemon: DaemonInstance;

const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, windowsHide: true });

async function apiReq<T>(endpoint: string, body?: unknown, method = body !== undefined ? "POST" : "GET"): Promise<T> {
  const res = await fetch(`${daemon.baseUrl}/api/v1/${endpoint}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

describe("group execution helpers", () => {
  it("extracts marked group summary and falls back cleanly for short/long text", () => {
    const marked = `长篇分析内容\n${GROUP_RESULT_START_MARKER}\n- **状态**：已完成\n- **核心结论**：完成解耦\n${GROUP_RESULT_END_MARKER}`;
    expect(extractGroupResultSummary(marked)).toContain("完成解耦");
    expect(extractGroupResultSummary(marked)).not.toContain("长篇分析内容");

    const short = "简短回答";
    expect(extractGroupResultSummary(short)).toBe("简短回答");

    const long = `开头内容 ${"A".repeat(800)}\n\n## 总结\n这里是总结部分，说明主要改动与验证通过情况。${"B".repeat(200)}`;
    const extractedLong = extractGroupResultSummary(long);
    expect(extractedLong).toContain("这里是总结部分");
    expect(extractedLong).toContain("点击上方派活胶囊");
  });

  it("derives concise titles and parses git shortstat", () => {
    expect(deriveSessionTitleFromPrompt("请实现 OAuth 登录回调。然后补充测试")).toBe("请实现 OAuth 登录回调");
    expect(deriveSessionTitleFromPrompt("[meta[nested] Implement OAuth [hint]!")).toBe("Implement OAuth");
    expect(parseGitShortStat(" 3 files changed, 84 insertions(+), 12 deletions(-)")).toEqual({
      filesChanged: 3,
      additions: 84,
      deletions: 12,
    });
    expect(parseGitShortStat("")).toBeUndefined();
  });

  it("builds task packet prompt with incremental mode on reuse", () => {
    const p = buildProjectDispatchPrompt({
      groupId: "ch_grp_1",
      groupName: "核心研发群",
      dispatchId: "dsp_1",
      senderName: "总管",
      workspaceRoot: "/repo",
      worktreeBranch: "feat/oauth",
      expectedWrite: false,
      message: "审查登录回调代码",
      recentMessages: ["[用户]: 帮我看看 OAuth 逻辑"],
      reusedExistingSession: true,
    });
    expect(p).toContain("上次派活后群聊新增消息");
    expect(p).toContain("只读调研 / 审查");
    expect(p).toContain(GROUP_RESULT_START_MARKER);
  });
});

describe("group execution plane integration", () => {
  beforeEach(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-group-plane-"));
    repoRoot = path.join(temp, "demo-repo");
    fs.mkdirSync(repoRoot, { recursive: true });
    git("init", "-q", "-b", "main");
    git("config", "core.autocrlf", "false");
    fs.writeFileSync(path.join(repoRoot, "README.md"), "# Demo\n");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "init");

    daemon = await startDaemonServer({
      dataDir: path.join(temp, "data"),
      dbPath: path.join(temp, "haoagent.db"),
      port: 0,
      seedDefaults: false,
      startAutomationScheduler: false,
      watchMemoryFiles: false,
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await daemon.close();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function seedBots() {
    const master = daemon.botRegistry.createBot({
      id: "master",
      name: "总管",
      avatar: "",
      role: "主控统筹",
      persona: "你是主控协调者",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: repoRoot,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
      isMaster: true,
    });
    const coder = daemon.botRegistry.createBot({
      id: "coder",
      name: "开发员",
      avatar: "",
      role: "全栈开发",
      persona: "负责编写和测试代码",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: repoRoot,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
      isMaster: false,
    });
    const reviewer = daemon.botRegistry.createBot({
      id: "reviewer",
      name: "审查员",
      avatar: "",
      role: "代码审查",
      persona: "只读审查",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: repoRoot,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
      isMaster: false,
    });
    return { master, coder, reviewer };
  }

  it("routes project-bound group send_to_bot to DM project session and reuses by itemId", async () => {
    const { master, coder } = seedBots();
    const { project } = await apiReq<{ project: ProjectRecord }>("projects", { root: repoRoot });
    const { channel: group } = await apiReq<{ channel: ChannelRecord }>("channels", {
      type: "group",
      name: "执行面测试群",
      masterBotId: master.id,
      memberBotIds: [master.id, coder.id],
      projectId: project.id,
    });

    const first = await daemon.collabEngine.sendToBot(
      { botId: master.id, channelId: group.id, traceId: "tr_1", hopDepth: 0, issuedAt: Date.now() },
      {
        targetBotId: coder.id,
        message: "实现 OAuth 登录回调模块",
        title: "实现 OAuth 回调",
        itemId: "item_oauth",
        waitReply: true,
        notifyOnComplete: false,
        timeoutSec: 30,
      }
    );

    expect(first.session_mode).toBe("new_project_session");
    const targetChannelId = String(first.target_channel_id);
    expect(targetChannelId).toBeTruthy();

    const targetCh = daemon.collabEngine.getChannel(targetChannelId);
    expect(targetCh?.type).toBe("dm");
    expect(targetCh?.projectId).toBe(project.id);
    expect(targetCh?.sourceGroupId).toBe(group.id);
    expect(targetCh?.sourceGroupName).toBe(group.name);

    // Bot inside the dispatched DM session can read its source group
    const groupMsgs = await daemon.collabEngine.readChannelMessages(
      { botId: coder.id, channelId: targetChannelId, traceId: "tr_read", hopDepth: 0, issuedAt: Date.now() },
      group.id,
      10
    );
    expect(Array.isArray(groupMsgs)).toBe(true);

    // Second dispatch with the same itemId automatically reuses the DM session
    const second = await daemon.collabEngine.sendToBot(
      { botId: master.id, channelId: group.id, traceId: "tr_2", hopDepth: 0, issuedAt: Date.now() },
      {
        targetBotId: coder.id,
        message: "补充单元测试",
        itemId: "item_oauth",
        waitReply: true,
        notifyOnComplete: false,
        timeoutSec: 30,
      }
    );
    expect(second.session_mode).toBe("reused_project_session");
    expect(second.target_channel_id).toBe(targetChannelId);

    const { dispatches } = await apiReq<{ dispatches: BotDispatchDetail[] }>(
      `channels/${group.id}/dispatches`
    );
    expect(dispatches.length).toBe(2);
    expect(dispatches[0].targetChannelId).toBe(targetChannelId);

    // Manual sync-to-group works from the project DM session
    const syncRes = await apiReq<{
      groupId: string;
      receiptMessageId: string;
      alreadySynced: boolean;
      wokeMaster: boolean;
    }>(
      `channels/${targetChannelId}/sync-to-group`,
      { wakeMaster: false }
    );
    expect(syncRes.groupId).toBe(group.id);
    expect(syncRes.receiptMessageId).toBeTruthy();
    expect(syncRes.alreadySynced).toBe(false);
    expect(syncRes.wokeMaster).toBe(false);
  }, 20_000);

  it("keeps inline mode for unbound group channels", async () => {
    const { master, coder } = seedBots();
    const { channel: unbound } = await apiReq<{ channel: ChannelRecord }>("channels", {
      type: "group",
      name: "未绑定项目群",
      masterBotId: master.id,
      memberBotIds: [master.id, coder.id],
    });
    const res = await daemon.collabEngine.sendToBot(
      { botId: master.id, channelId: unbound.id, traceId: "tr_inline", hopDepth: 0, issuedAt: Date.now() },
      {
        targetBotId: coder.id,
        message: "你好，测试群内直跑",
        waitReply: true,
        notifyOnComplete: false,
        timeoutSec: 30,
      }
    );
    expect(res.target_channel_id).toBeUndefined();
    expect(res.session_mode).toBeUndefined();
  });

  it("blocks concurrent expected_write=true on same workspace and allows expected_write=false", async () => {
    const { master, coder, reviewer } = seedBots();
    const { project } = await apiReq<{ project: ProjectRecord }>("projects", { root: repoRoot });
    const { channel: group } = await apiReq<{ channel: ChannelRecord }>("channels", {
      type: "group",
      name: "并发守卫群",
      masterBotId: master.id,
      memberBotIds: [master.id, coder.id, reviewer.id],
      projectId: project.id,
    });

    const engine = daemon.collabEngine as unknown as {
      acquireWorkspaceDispatch: (ws: string, entry: { dispatchId: string; botId: string; targetChannelId: string; expectedWrite: boolean }) => string | null;
      releaseWorkspaceDispatch: (ws: string, dispatchId: string) => void;
    };

    expect(
      engine.acquireWorkspaceDispatch(repoRoot, {
        dispatchId: "dsp_a",
        botId: coder.id,
        targetChannelId: "ch_a",
        expectedWrite: true,
      })
    ).toBeNull();

    const conflict = engine.acquireWorkspaceDispatch(repoRoot, {
      dispatchId: "dsp_b",
      botId: reviewer.id,
      targetChannelId: "ch_b",
      expectedWrite: true,
    });
    expect(conflict).toContain("create_worktree");

    // Read-only task is allowed concurrently on the same directory
    expect(
      engine.acquireWorkspaceDispatch(repoRoot, {
        dispatchId: "dsp_c",
        botId: reviewer.id,
        targetChannelId: "ch_c",
        expectedWrite: false,
      })
    ).toBeNull();

    engine.releaseWorkspaceDispatch(repoRoot, "dsp_a");
    engine.releaseWorkspaceDispatch(repoRoot, "dsp_c");
  });

  async function waitForCondition(check: () => boolean, timeoutMs = 8000): Promise<void> {
    const started = Date.now();
    while (!check()) {
      if (Date.now() - started > timeoutMs) {
        throw new Error(`waitForCondition timed out after ${Date.now() - started}ms`);
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }

  function fakeLongReplySession(text: string) {
    return {
      id: "sess_long_reply",
      externalSessionId: "ext_long_reply",
      async *sendTurn() {
        yield { type: "session_ready", externalSessionId: "ext_long_reply" };
        yield { type: "text_delta", text };
        yield { type: "turn_complete", stopReason: "end_turn", finalText: text };
      },
      async resolveApproval() {},
      async cancelTurn() {},
      async close() {},
    };
  }

  function dispatchBlocksOf(messages: MessageRecord[], dispatchId: string) {
    const result: Array<{ messageId: string; content: string; block: Record<string, unknown> }> = [];
    for (const msg of messages) {
      for (const block of msg.blocks ?? []) {
        if (block.type === "bot_dispatch" && (block as { dispatchId?: string }).dispatchId === dispatchId) {
          result.push({ messageId: msg.id, content: msg.content, block: block as unknown as Record<string, unknown> });
        }
      }
    }
    return result;
  }

  it("returns full raw text as reply_text for project waitReply=true while keeping the short group receipt", async () => {
    const { master, coder } = seedBots();
    const { project } = await apiReq<{ project: ProjectRecord }>("projects", { root: repoRoot });
    const { channel: group } = await apiReq<{ channel: ChannelRecord }>("channels", {
      type: "group",
      name: "长文派活群",
      masterBotId: master.id,
      memberBotIds: [master.id, coder.id],
      projectId: project.id,
    });
    const longReply = [
      "这是完整正文开头 " + "长内容".repeat(500),
      GROUP_RESULT_START_MARKER,
      "- **状态**：已完成",
      "- **核心结论**：群回执只保留这段短摘要",
      GROUP_RESULT_END_MARKER,
      "完整正文结尾 END_OF_LONG_REPLY",
    ].join("\n");
    const spy = vi
      .spyOn(daemon.runtimeManager, "createSession")
      .mockImplementation(async () => fakeLongReplySession(longReply) as never);
    try {
      const res = await daemon.collabEngine.sendToBot(
        { botId: master.id, channelId: group.id, traceId: "tr_long", hopDepth: 0, issuedAt: Date.now() },
        {
          targetBotId: coder.id,
          message: "请输出完整长文审查结论",
          waitReply: true,
          notifyOnComplete: false,
          timeoutSec: 30,
        }
      );
      expect(res.session_mode).toBe("new_project_session");
      const replyText = String(res.reply_text ?? "");
      expect(replyText.length).toBeGreaterThan(1200);
      expect(replyText).toContain("END_OF_LONG_REPLY");
      expect(replyText).toContain("长内容".repeat(480));

      const messages = daemon.collabEngine.listMessages(group.id, 100);
      const receipt = messages.find(
        (m) => m.senderType === "bot" && m.content.includes("群回执只保留这段短摘要")
      );
      expect(receipt).toBeTruthy();
      expect(receipt!.content).not.toContain("END_OF_LONG_REPLY");
      expect(receipt!.content.length).toBeLessThan(600);
    } finally {
      spy.mockRestore();
    }
  }, 20_000);

  it("rejects explicit and auto reuse of DMs from another group or with no source group", async () => {
    const { master, coder } = seedBots();
    const { project } = await apiReq<{ project: ProjectRecord }>("projects", { root: repoRoot });
    const ctx = { botId: master.id, traceId: "tr_cross", hopDepth: 0, issuedAt: Date.now() };
    const mkGroup = async (name: string) =>
      (await apiReq<{ channel: ChannelRecord }>("channels", {
        type: "group",
        name,
        masterBotId: master.id,
        memberBotIds: [master.id, coder.id],
        projectId: project.id,
      })).channel;
    const g1 = await mkGroup("来源群一");
    const g2 = await mkGroup("来源群二");

    const first = await daemon.collabEngine.sendToBot({ ...ctx, channelId: g1.id }, {
      targetBotId: coder.id,
      message: "在群一创建项目会话",
      waitReply: true,
      notifyOnComplete: false,
      timeoutSec: 30,
    });
    const dmFromG1 = String(first.target_channel_id);
    expect(dmFromG1).toBeTruthy();

    await expect(
      daemon.collabEngine.sendToBot({ ...ctx, channelId: g2.id }, {
        targetBotId: coder.id,
        message: "跨群误复用",
        sessionMode: "reuse",
        targetSessionId: dmFromG1,
        waitReply: true,
        notifyOnComplete: false,
        timeoutSec: 30,
      })
    ).rejects.toThrow(/不属于当前群聊/);

    const manualDm = daemon.collabEngine.createBotSession(
      coder.id,
      { runtimeType: "mock", projectId: project.id, name: "手工无来源会话" },
      { workspaceRoot: repoRoot, projectId: project.id }
    );
    await expect(
      daemon.collabEngine.sendToBot({ ...ctx, channelId: g1.id }, {
        targetBotId: coder.id,
        message: "复用无来源 DM",
        sessionMode: "reuse",
        targetSessionId: manualDm.id,
        waitReply: true,
        notifyOnComplete: false,
        timeoutSec: 30,
      })
    ).rejects.toThrow(/不属于当前群聊/);

    // Auto reuse by itemId must also validate sourceGroupId against stale dispatch rows.
    const fromG2 = await daemon.collabEngine.sendToBot({ ...ctx, channelId: g2.id }, {
      targetBotId: coder.id,
      message: "在群二创建项目会话",
      waitReply: true,
      notifyOnComplete: false,
      timeoutSec: 30,
    });
    const dmFromG2 = String(fromG2.target_channel_id);
    const db = (daemon.collabEngine as unknown as { db: import("node:sqlite").DatabaseSync }).db;
    db.prepare(
      `INSERT INTO bot_dispatches
         (id, channel_id, from_bot_id, started_at_ms, sent_json, callback_status, target_bot_id, target_channel_id, session_mode, workspace_root, item_id)
       VALUES ('dsp_stale_cross', ?, ?, ?, ?, 'off', ?, ?, 'reused_project_session', ?, 'item_cross')`
    ).run(g1.id, master.id, Date.now(), JSON.stringify({ targetBotId: coder.id }), coder.id, dmFromG2, repoRoot);
    const autoRes = await daemon.collabEngine.sendToBot({ ...ctx, channelId: g1.id }, {
      targetBotId: coder.id,
      message: "按 itemId 自动复用不得跨群",
      itemId: "item_cross",
      sessionMode: "auto",
      waitReply: true,
      notifyOnComplete: false,
      timeoutSec: 30,
    });
    expect(String(autoRes.target_channel_id)).not.toBe(dmFromG2);
    expect(daemon.collabEngine.getChannel(String(autoRes.target_channel_id))?.sourceGroupId).toBe(g1.id);
  }, 30_000);

  it("settles cancellation once: one receipt, one terminal progress, lock held until stop then released", async () => {
    const { master, coder } = seedBots();
    const { project } = await apiReq<{ project: ProjectRecord }>("projects", { root: repoRoot });
    const { channel: group } = await apiReq<{ channel: ChannelRecord }>("channels", {
      type: "group",
      name: "取消竞态群",
      masterBotId: master.id,
      memberBotIds: [master.id, coder.id],
      projectId: project.id,
    });
    const events: Array<{ dispatchId?: string; status?: string; type: string }> = [];
    const bus = (daemon.collabEngine as unknown as { eventBus: import("./core/event-bus.js").DaemonEventBus }).eventBus;
    const unsubscribe = bus.subscribe((env) => {
      if (env.channelId !== group.id) return;
      const ev = env.event as { type: string; dispatchId?: string; status?: string };
      if (ev.type === "dispatch.progress") events.push(ev);
    });
    try {
      const sent = await daemon.collabEngine.sendToBot(
        { botId: master.id, channelId: group.id, traceId: "tr_cancel", hopDepth: 0, issuedAt: Date.now() },
        {
          targetBotId: coder.id,
          message: "[SLOW_TURN] 请执行一个较长任务用于取消竞态验证",
          expectedWrite: true,
          waitReply: false,
          notifyOnComplete: false,
          timeoutSec: 30,
        }
      );
      const dispatchId = String(sent.dispatch_id);
      const targetChannelId = String(sent.target_channel_id);
      const activeTurns = (daemon.collabEngine as unknown as { activeTurns: Map<string, { dispatchId?: string }> }).activeTurns;
      await waitForCondition(() => [...activeTurns.values()].some((t) => t.dispatchId === dispatchId));
      await new Promise((resolve) => setTimeout(resolve, 60));

      const cancelled = await daemon.collabEngine.cancelGroupDispatch(group.id, dispatchId);
      expect(cancelled.cancelled).toBe(true);
      await waitForCondition(() => ![...activeTurns.values()].some((t) => t.dispatchId === dispatchId));
      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(daemon.collabEngine["isSessionBusy"](targetChannelId)).toBe(false);
      const dispatches = daemon.collabEngine.listChannelDispatches(group.id);
      const row = dispatches.find((d) => d.id === dispatchId);
      expect(row?.status).toBe("cancelled");

      const terminalEvents = events.filter(
        (e) => e.dispatchId === dispatchId && ["completed", "error", "timeout", "cancelled"].includes(String(e.status))
      );
      expect(terminalEvents).toHaveLength(1);
      expect(terminalEvents[0].status).toBe("cancelled");

      const groupMessages = daemon.collabEngine.listMessages(group.id, 100);
      const receipts = dispatchBlocksOf(groupMessages, dispatchId).filter(
        (item) => item.block.kind === "failed" || item.block.status === "cancelled"
      );
      expect(receipts).toHaveLength(1);
      expect(receipts[0].content).toContain("取消");

      const secondCancel = await daemon.collabEngine.cancelGroupDispatch(group.id, dispatchId);
      expect(secondCancel.cancelled).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(dispatchBlocksOf(daemon.collabEngine.listMessages(group.id, 100), dispatchId).filter(
        (item) => item.block.kind === "failed" || item.block.status === "cancelled"
      )).toHaveLength(1);
      expect(events.filter(
        (e) => e.dispatchId === dispatchId && ["completed", "error", "timeout", "cancelled"].includes(String(e.status))
      )).toHaveLength(1);

      const engine = daemon.collabEngine as unknown as {
        acquireWorkspaceDispatch: (ws: string, entry: { dispatchId: string; botId: string; targetChannelId: string; expectedWrite: boolean }) => string | null;
        releaseWorkspaceDispatch: (ws: string, dispatchId: string) => void;
      };
      const conflict = engine.acquireWorkspaceDispatch(repoRoot, {
        dispatchId: "dsp_probe_after_cancel",
        botId: coder.id,
        targetChannelId: "probe",
        expectedWrite: true,
      });
      expect(conflict).toBeNull();
      engine.releaseWorkspaceDispatch(repoRoot, "dsp_probe_after_cancel");
    } finally {
      unsubscribe();
    }
  }, 20_000);

  it("does not let cancelling an old dispatch abort a newer turn in the same project session", async () => {
    const { master, coder } = seedBots();
    const { project } = await apiReq<{ project: ProjectRecord }>("projects", { root: repoRoot });
    const { channel: group } = await apiReq<{ channel: ChannelRecord }>("channels", {
      type: "group",
      name: "旧任务取消群",
      masterBotId: master.id,
      memberBotIds: [master.id, coder.id],
      projectId: project.id,
    });
    const ctx = { botId: master.id, channelId: group.id, traceId: "tr_old", hopDepth: 0, issuedAt: Date.now() };
    const current = await daemon.collabEngine.sendToBot(ctx, {
      targetBotId: coder.id,
      message: "[SLOW_TURN] 新任务正在执行",
      waitReply: false,
      notifyOnComplete: false,
      timeoutSec: 30,
    });
    const currentId = String(current.dispatch_id);
    const targetChannelId = String(current.target_channel_id);
    const activeTurns = (daemon.collabEngine as unknown as { activeTurns: Map<string, { dispatchId?: string }> }).activeTurns;
    await waitForCondition(() => [...activeTurns.values()].some((t) => t.dispatchId === currentId));

    const db = (daemon.collabEngine as unknown as { db: import("node:sqlite").DatabaseSync }).db;
    db.prepare(
      `INSERT INTO bot_dispatches
         (id, channel_id, from_bot_id, started_at_ms, sent_json, callback_status, target_bot_id, target_channel_id, session_mode, workspace_root, expected_write)
       VALUES ('dsp_old_cancelled', ?, ?, ?, ?, 'off', ?, ?, 'reused_project_session', ?, 1)`
    ).run(
      group.id,
      master.id,
      Date.now() - 60_000,
      JSON.stringify({ type: "bot_dispatch", dispatchId: "dsp_old_cancelled", targetBotId: coder.id, targetChannelId, sessionMode: "reused_project_session", fromBotId: master.id, waitReply: false, status: "running", summary: "old" }),
      coder.id,
      targetChannelId,
      repoRoot
    );
    const oldCancel = await daemon.collabEngine.cancelGroupDispatch(group.id, "dsp_old_cancelled");
    expect(oldCancel.cancelled).toBe(true);
    // The newer turn must still be running, then finish normally as completed.
    expect([...activeTurns.values()].some((t) => t.dispatchId === currentId)).toBe(true);
    await waitForCondition(() => ![...activeTurns.values()].some((t) => t.dispatchId === currentId), 5000);
    await waitForCondition(
      () => daemon.collabEngine.listChannelDispatches(group.id).find((d) => d.id === currentId)?.status === "completed",
      3000
    );
    const currentRow = daemon.collabEngine.listChannelDispatches(group.id).find((d) => d.id === currentId);
    expect(currentRow?.status).toBe("completed");
  }, 20_000);

  it("leaves no orphan session on lock conflict and releases the lock when a turn rejects", async () => {
    const { master, coder, reviewer } = seedBots();
    const { project } = await apiReq<{ project: ProjectRecord }>("projects", { root: repoRoot });
    const { channel: group } = await apiReq<{ channel: ChannelRecord }>("channels", {
      type: "group",
      name: "锁与异常群",
      masterBotId: master.id,
      memberBotIds: [master.id, coder.id, reviewer.id],
      projectId: project.id,
    });
    const ctx = { botId: master.id, channelId: group.id, traceId: "tr_lock", hopDepth: 0, issuedAt: Date.now() };
    const activeTurns = (daemon.collabEngine as unknown as { activeTurns: Map<string, { dispatchId?: string }> }).activeTurns;
    const first = await daemon.collabEngine.sendToBot(ctx, {
      targetBotId: coder.id,
      message: "[SLOW_TURN] 占用写锁",
      expectedWrite: true,
      waitReply: false,
      notifyOnComplete: false,
      timeoutSec: 30,
    });
    const firstId = String(first.dispatch_id);
    await waitForCondition(() => [...activeTurns.values()].some((t) => t.dispatchId === firstId));

    const channelCount = daemon.collabEngine.listChannels(true).length;
    await expect(
      daemon.collabEngine.sendToBot({ ...ctx, traceId: "tr_conflict" }, {
        targetBotId: reviewer.id,
        message: "冲突的写任务",
        expectedWrite: true,
        waitReply: true,
        notifyOnComplete: false,
        timeoutSec: 30,
      })
    ).rejects.toThrow(/create_worktree/);
    expect(daemon.collabEngine.listChannels(true).length).toBe(channelCount);
    expect(
      daemon.collabEngine
        .listChannels(true)
        .some((c) => c.type === "dm" && c.memberBotIds[0] === reviewer.id && c.sourceGroupId === group.id)
    ).toBe(false);

    await daemon.collabEngine.cancelGroupDispatch(group.id, firstId);
    await waitForCondition(() => ![...activeTurns.values()].some((t) => t.dispatchId === firstId));
    await new Promise((resolve) => setTimeout(resolve, 40));

    const spy = vi.spyOn(daemon.collabEngine, "runBotTurn").mockRejectedValueOnce(new Error("boom turn"));
    try {
      await expect(
        daemon.collabEngine.sendToBot({ ...ctx, traceId: "tr_boom" }, {
          targetBotId: coder.id,
          message: "会抛出异常的任务",
          expectedWrite: true,
          waitReply: true,
          notifyOnComplete: false,
          timeoutSec: 30,
        })
      ).rejects.toThrow(/boom turn/);
      await new Promise((resolve) => setTimeout(resolve, 40));
    } finally {
      spy.mockRestore();
    }
    const engine = daemon.collabEngine as unknown as {
      acquireWorkspaceDispatch: (ws: string, entry: { dispatchId: string; botId: string; targetChannelId: string; expectedWrite: boolean }) => string | null;
      releaseWorkspaceDispatch: (ws: string, dispatchId: string) => void;
    };
    const probe = engine.acquireWorkspaceDispatch(repoRoot, {
      dispatchId: "dsp_probe_after_error",
      botId: coder.id,
      targetChannelId: "probe",
      expectedWrite: true,
    });
    expect(probe).toBeNull();
    engine.releaseWorkspaceDispatch(repoRoot, "dsp_probe_after_error");
  }, 20_000);

  it("syncs the same project message to the group idempotently and reports actual wake results", async () => {
    const { master, coder } = seedBots();
    const { project } = await apiReq<{ project: ProjectRecord }>("projects", { root: repoRoot });
    const { channel: group } = await apiReq<{ channel: ChannelRecord }>("channels", {
      type: "group",
      name: "同步回群幂等群",
      masterBotId: master.id,
      memberBotIds: [master.id, coder.id],
      projectId: project.id,
    });
    const ctx = { botId: master.id, channelId: group.id, traceId: "tr_sync", hopDepth: 0, issuedAt: Date.now() };
    const first = await daemon.collabEngine.sendToBot(ctx, {
      targetBotId: coder.id,
      message: "项目任务一",
      itemId: "item_sync",
      waitReply: true,
      notifyOnComplete: false,
      timeoutSec: 30,
    });
    const dmId = String(first.target_channel_id);
    const dmMessages = daemon.collabEngine.listMessages(dmId, 100);
    const firstBotMsg = [...dmMessages].reverse().find((m) => m.senderType === "bot" && m.status === "done");
    expect(firstBotMsg).toBeTruthy();

    const sync1 = await daemon.collabEngine.syncSessionToGroup(dmId, {
      wakeMaster: true,
      messageId: firstBotMsg!.id,
    });
    expect(sync1.wokeMaster).toBe(true);
    expect(sync1.alreadySynced).toBe(false);
    expect(sync1.masterBusy).toBeUndefined();
    const syncMessages1 = daemon.collabEngine
      .listMessages(group.id, 100)
      .filter((m) => m.traceId === `sync_${firstBotMsg!.id}`);
    expect(syncMessages1).toHaveLength(1);
    expect(syncMessages1[0].id).toBe(sync1.receiptMessageId);
    await waitForCondition(() => !daemon.collabEngine.listChannels().find((c) => c.id === group.id)?.session?.busy);
    await new Promise((resolve) => setTimeout(resolve, 40));

    const sync2 = await daemon.collabEngine.syncSessionToGroup(dmId, {
      wakeMaster: true,
      messageId: firstBotMsg!.id,
    });
    expect(sync2.receiptMessageId).toBe(sync1.receiptMessageId);
    expect(sync2.summary).toBe(sync1.summary);
    expect(sync2.wokeMaster).toBe(false);
    expect(sync2.alreadySynced).toBe(true);
    expect(
      daemon.collabEngine.listMessages(group.id, 200).filter((m) => m.traceId === `sync_${firstBotMsg!.id}`)
    ).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const wakeMessages = daemon.collabEngine
      .listMessages(group.id, 200)
      .filter((m) => m.traceId === `sync_wake_${sync1.receiptMessageId}`);
    expect(wakeMessages.length).toBeLessThanOrEqual(1);

    // Second message: a rejected wake must report false rather than fake success.
    const second = await daemon.collabEngine.sendToBot({ ...ctx, traceId: "tr_sync2" }, {
      targetBotId: coder.id,
      message: "项目任务二",
      itemId: "item_sync",
      waitReply: true,
      notifyOnComplete: false,
      timeoutSec: 30,
    });
    const secondBotMsg = [...daemon.collabEngine.listMessages(String(second.target_channel_id), 100)]
      .reverse()
      .find((m) => m.senderType === "bot" && m.status === "done");
    expect(secondBotMsg).toBeTruthy();
    const wakeSpy = vi.spyOn(daemon.collabEngine, "runBotTurn").mockRejectedValueOnce(new Error("wake failed"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const sync3 = await daemon.collabEngine.syncSessionToGroup(dmId, {
        wakeMaster: true,
        messageId: secondBotMsg!.id,
      });
      expect(sync3.wokeMaster).toBe(false);
      expect(sync3.alreadySynced).toBe(false);
      expect(
        daemon.collabEngine.listMessages(group.id, 200).filter((m) => m.traceId === `sync_${secondBotMsg!.id}`)
      ).toHaveLength(1);
    } finally {
      wakeSpy.mockRestore();
      errorSpy.mockRestore();
    }
  }, 30_000);

  it("rejects sync-to-group with 409 while session is busy or streaming and marks masterBusy when group is busy", async () => {
    const { master, coder } = seedBots();
    const { project } = await apiReq<{ project: ProjectRecord }>("projects", { root: repoRoot });
    const { channel: group } = await apiReq<{ channel: ChannelRecord }>("channels", {
      type: "group",
      name: "同步忙碌防护群",
      masterBotId: master.id,
      memberBotIds: [master.id, coder.id],
      projectId: project.id,
    });
    const ctx = { botId: master.id, channelId: group.id, traceId: "tr_busy_guard", hopDepth: 0, issuedAt: Date.now() };
    const first = await daemon.collabEngine.sendToBot(ctx, {
      targetBotId: coder.id,
      message: "第一轮任务",
      itemId: "item_busy_guard",
      waitReply: true,
      notifyOnComplete: false,
      timeoutSec: 30,
    });
    const dmId = String(first.target_channel_id);
    const engine = daemon.collabEngine as unknown as {
      activeTurns: Map<string, { botId: string; channelId: string; controller: AbortController }>;
      db: {
        prepare: (sql: string) => { run: (...args: unknown[]) => void };
      };
    };
    const turnKey = JSON.stringify([dmId, coder.id]);
    const runSpy = vi.spyOn(daemon.collabEngine, "runBotTurn");

    // 1) Active turn on the project DM session -> 409 in zh-CN & en-US, no receipt, no wake.
    engine.activeTurns.set(turnKey, {
      botId: coder.id,
      channelId: dmId,
      controller: new AbortController(),
    });
    try {
      const resZh = await fetch(`${daemon.baseUrl}/api/v1/channels/${dmId}/sync-to-group`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-HaoAgent-Locale": "zh-CN" },
        body: JSON.stringify({ wakeMaster: true }),
      });
      expect(resZh.status).toBe(409);
      const bodyZh = (await resZh.json()) as { code?: string; error?: string };
      expect(bodyZh.code).toBe("collab.sessionBusyCannotSync");
      expect(bodyZh.error).toBe("当前会话任务进行中，完成后可同步结果回群聊");

      const resEn = await fetch(`${daemon.baseUrl}/api/v1/channels/${dmId}/sync-to-group`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-HaoAgent-Locale": "en-US" },
        body: JSON.stringify({ wakeMaster: true }),
      });
      expect(resEn.status).toBe(409);
      const bodyEn = (await resEn.json()) as { code?: string; error?: string };
      expect(bodyEn.code).toBe("collab.sessionBusyCannotSync");
      expect(bodyEn.error).toBe("A task is currently running in this session. Sync results back to the group after it completes.");

      expect(daemon.collabEngine.listMessages(group.id, 100).filter((m) => m.traceId.startsWith("sync_"))).toHaveLength(0);
      expect(runSpy).not.toHaveBeenCalled();
    } finally {
      engine.activeTurns.delete(turnKey);
    }

    // 2) Streaming message row without activeTurns -> still rejected with 409, no receipt, no wake.
    const now = new Date().toISOString();
    engine.db
      .prepare(
        `INSERT INTO messages (id, channel_id, trace_id, sender_type, sender_bot_id, hop_depth, content, thought, tool_calls_json, blocks_json, attachments_json, status, source_gateway, created_at, updated_at)
         VALUES (?, ?, ?, 'bot', ?, 0, 'partial', '', '[]', '[]', '[]', 'streaming', 'api', ?, ?)`
      )
      .run("msg_streaming_guard", dmId, "tr_stream_guard", coder.id, now, now);
    try {
      await expect(
        daemon.collabEngine.syncSessionToGroup(dmId, { wakeMaster: true })
      ).rejects.toMatchObject({ code: "collab.sessionBusyCannotSync", statusCode: 409 });
      expect(daemon.collabEngine.listMessages(group.id, 100).filter((m) => m.traceId.startsWith("sync_"))).toHaveLength(0);
      expect(runSpy).not.toHaveBeenCalled();
    } finally {
      engine.db.prepare("DELETE FROM messages WHERE id = ?").run("msg_streaming_guard");
    }

    // 3) Once DM is idle, if the origin group is busy, receipt is posted with masterBusy=true and wokeMaster=false.
    const groupTurnKey = JSON.stringify([group.id, master.id]);
    engine.activeTurns.set(groupTurnKey, {
      botId: master.id,
      channelId: group.id,
      controller: new AbortController(),
    });
    try {
      const syncedWhileMasterBusy = await daemon.collabEngine.syncSessionToGroup(dmId, { wakeMaster: true });
      expect(syncedWhileMasterBusy.alreadySynced).toBe(false);
      expect(syncedWhileMasterBusy.wokeMaster).toBe(false);
      expect(syncedWhileMasterBusy.masterBusy).toBe(true);
      expect(
        daemon.collabEngine.listMessages(group.id, 100).filter((m) => m.id === syncedWhileMasterBusy.receiptMessageId)
      ).toHaveLength(1);
      expect(runSpy).not.toHaveBeenCalled();
    } finally {
      engine.activeTurns.delete(groupTurnKey);
    }

    runSpy.mockRestore();
  }, 30_000);

  it("bubbles pending approvals from dispatched project session to origin group", async () => {
    const { master, coder } = seedBots();
    const { project } = await apiReq<{ project: ProjectRecord }>("projects", { root: repoRoot });
    const { channel: group } = await apiReq<{ channel: ChannelRecord }>("channels", {
      type: "group",
      name: "审批冒泡群",
      masterBotId: master.id,
      memberBotIds: [master.id, coder.id],
      projectId: project.id,
    });

    const dm = daemon.collabEngine.createBotSession(
      coder.id,
      { runtimeType: "mock", projectId: project.id, name: "执行任务" },
      { workspaceRoot: repoRoot, projectId: project.id, sourceGroupId: group.id, sourceDispatchId: "dsp_apr" }
    );
    const db = (daemon.collabEngine as unknown as { db: import("node:sqlite").DatabaseSync }).db;
    db.prepare(
      `INSERT INTO bot_dispatches
         (id, channel_id, from_bot_id, started_at_ms, sent_json, callback_status, target_bot_id, target_channel_id, session_mode, workspace_root)
       VALUES ('dsp_apr', ?, ?, ?, '{}', 'off', ?, ?, 'new_project_session', ?)`
    ).run(group.id, master.id, Date.now(), coder.id, dm.id, repoRoot);

    const events: Array<{ channelId: string; type: string }> = [];
    const bus = (daemon.collabEngine as unknown as { eventBus: import("./core/event-bus.js").DaemonEventBus }).eventBus;
    const unsubscribe = bus.subscribe((env) => {
      events.push({ channelId: env.channelId, type: env.event.type });
    });
    try {
      const { record, promise } = daemon.approvalHub.requestApproval({
        traceId: "tr_apr",
        channelId: dm.id,
        botId: coder.id,
        actionType: "command",
        summary: "执行 pnpm test",
      });
      expect(record.originGroupChannelId).toBe(group.id);
      expect(record.dispatchId).toBe("dsp_apr");
      expect(events.some((e) => e.channelId === group.id && e.type === "approval.requested")).toBe(true);
      expect(events.some((e) => e.channelId === group.id && e.type === "dispatch.progress")).toBe(true);

      const pending = await apiReq<{ approvals: ApprovalRecord[] }>("approvals/pending");
      expect(pending.approvals.find((a) => a.id === record.id)?.originGroupChannelId).toBe(group.id);

      await apiReq(`approvals/${record.id}/decide`, { decision: "allow", decidedBy: "desktop" });
      const resolved = await promise;
      expect(resolved.status).toBe("allowed");
      expect(events.some((e) => e.channelId === group.id && e.type === "approval.resolved")).toBe(true);
    } finally {
      unsubscribe();
    }
  });

  it("readGitShortStat parses real dirty repo diffs and hard-times out hanging processes", async () => {
    fs.appendFileSync(path.join(repoRoot, "README.md"), "extra line\n");
    const stat = await readGitShortStat(repoRoot, 3000);
    expect(stat).toEqual({ filesChanged: 1, additions: 1, deletions: 0 });

    const pidFile = path.join(temp, "hanging.pid");
    const started = Date.now();
    const result = await readGitShortStat(repoRoot, 400, {
      command: process.execPath,
      args: [
        "-e",
        `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`,
      ],
    });
    const elapsed = Date.now() - started;
    expect(result).toBeUndefined();
    expect(elapsed).toBeLessThan(3000);

    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    await vi.waitFor(
      () => {
        let alive = true;
        try {
          process.kill(pid, 0);
        } catch (err) {
          alive = (err as NodeJS.ErrnoException)?.code === "EPERM";
        }
        expect(alive).toBe(false);
      },
      { timeout: 5000, interval: 50 }
    );

    const grandPidFile = path.join(temp, "grandchild.pid");
    try {
      const openPipeStart = Date.now();
      const openPipeResult = await readGitShortStat(repoRoot, 400, {
        command: process.execPath,
        args: [
          "-e",
          `const { spawn } = require("node:child_process"); const fs = require("node:fs"); ` +
            `const g = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: ["ignore", 1, "ignore"], detached: true, windowsHide: true }); ` +
            `fs.writeFileSync(${JSON.stringify(grandPidFile)}, String(g.pid)); g.unref(); ` +
            `process.stdout.write(" 1 file changed, 1 insertion(+)\\n");`,
        ],
      });
      expect(openPipeResult).toBeUndefined();
      expect(Date.now() - openPipeStart).toBeLessThan(3000);

      const nonZeroStart = Date.now();
      const nonZeroResult = await readGitShortStat(repoRoot, 3000, {
        command: process.execPath,
        args: ["-e", "process.exit(1)"],
      });
      expect(nonZeroResult).toBeUndefined();
      expect(Date.now() - nonZeroStart).toBeLessThan(3000);
    } finally {
      if (fs.existsSync(grandPidFile)) {
        const gpid = Number(fs.readFileSync(grandPidFile, "utf8").trim());
        if (Number.isInteger(gpid) && gpid > 0) {
          try {
            process.kill(gpid, "SIGKILL");
          } catch {
            // already gone
          }
          await vi.waitFor(
            () => {
              let alive = true;
              try {
                process.kill(gpid, 0);
              } catch (err) {
                alive = (err as NodeJS.ErrnoException)?.code === "EPERM";
              }
              expect(alive).toBe(false);
            },
            { timeout: 5000, interval: 50 }
          ).catch(() => {});
        }
      }
    }
  }, 15_000);

  it("settles dispatch and triggers callback wake even when git shortstat hangs forever", async () => {
    const { master, coder } = seedBots();
    const { project } = await apiReq<{ project: ProjectRecord }>("projects", { root: repoRoot });
    const { channel: group } = await apiReq<{ channel: ChannelRecord }>("channels", {
      type: "group",
      name: "阻塞兜底群",
      masterBotId: master.id,
      memberBotIds: [master.id, coder.id],
      projectId: project.id,
    });
    const origin = daemon.collabEngine.insertMessage({
      channelId: group.id,
      traceId: "tr_git_hang_origin",
      parentMessageId: null,
      senderType: "bot",
      senderBotId: master.id,
      targetBotId: null,
      hopDepth: 0,
      content: "派活给 coder",
      thought: "",
      toolCalls: [],
      attachments: [],
      status: "done",
      sourceGateway: "api",
    });

    const engineInternal = daemon.collabEngine as unknown as {
      gitShortStatReader: (cwd: string, timeoutMs: number) => Promise<unknown>;
      db: import("node:sqlite").DatabaseSync;
    };
    const originalReader = engineInternal.gitShortStatReader;
    let hangStartedAt: number | undefined;
    engineInternal.gitShortStatReader = () => {
      hangStartedAt = Date.now();
      return new Promise(() => {});
    };
    try {
      const dispatched = await daemon.collabEngine.sendToBot(
        { channelId: group.id, botId: master.id, traceId: "tr_git_hang", hopDepth: 0, messageId: origin.id },
        {
          targetBotId: coder.id,
          message: "执行修改任务",
          expectedWrite: true,
          waitReply: false,
          notifyOnComplete: true,
          timeoutSec: 30,
        }
      );
      const dispatchId = String(dispatched.dispatch_id);

      await vi.waitFor(
        () => {
          const row = engineInternal.db
            .prepare("SELECT terminal_json, callback_status, group_receipt_message_id FROM bot_dispatches WHERE id = ?")
            .get(dispatchId) as { terminal_json: string | null; callback_status: string; group_receipt_message_id: string | null } | undefined;
          expect(row?.terminal_json).toBeTruthy();
          expect(row?.group_receipt_message_id).toBeTruthy();
          expect(["pending", "sending", "delivered"]).toContain(row?.callback_status);
        },
        { timeout: 12_000, interval: 100 }
      );
      expect(hangStartedAt).toBeDefined();
      // Bounded git summary hard-cap is 2s; allow CI scheduling slack while still failing if it stalls.
      expect(Date.now() - hangStartedAt!).toBeLessThan(5000);

      await vi.waitFor(
        () => {
          const row = engineInternal.db
            .prepare("SELECT callback_status FROM bot_dispatches WHERE id = ?")
            .get(dispatchId) as { callback_status: string } | undefined;
          expect(row?.callback_status).toBe("delivered");
        },
        { timeout: 10_000, interval: 100 }
      );
    } finally {
      engineInternal.gitShortStatReader = originalReader;
    }
  }, 25_000);

  it("watchdog rescues orphaned finished dispatches without mis-settling active, cancelled, or timed-out ones", async () => {
    const { master, coder } = seedBots();
    const { project } = await apiReq<{ project: ProjectRecord }>("projects", { root: repoRoot });
    const { channel: group } = await apiReq<{ channel: ChannelRecord }>("channels", {
      type: "group",
      name: "看门狗测试群",
      masterBotId: master.id,
      memberBotIds: [master.id, coder.id],
      projectId: project.id,
    });
    const dm = daemon.collabEngine.createBotSession(
      coder.id,
      { runtimeType: "mock", projectId: project.id, name: "执行任务" },
      { workspaceRoot: repoRoot, projectId: project.id, sourceGroupId: group.id }
    );
    const db = (daemon.collabEngine as unknown as {
      db: import("node:sqlite").DatabaseSync;
      activeTurns: Map<string, { botId: string; channelId: string; controller: AbortController; dispatchId?: string }>;
    }).db;
    const activeTurns = (daemon.collabEngine as unknown as {
      activeTurns: Map<string, { botId: string; channelId: string; controller: AbortController; dispatchId?: string }>;
    }).activeTurns;

    const nowMs = Date.now();
    const oldIso = new Date(nowMs - 60_000).toISOString();
    const freshIso = new Date(nowMs - 1_000).toISOString();

    const makeMsg = (id: string, status: string, content: string, updatedAt: string) => {
      db.prepare(
        `INSERT INTO messages (id, channel_id, trace_id, sender_type, sender_bot_id, content, thought, tool_calls_json, attachments_json, status, source_gateway, created_at, updated_at)
         VALUES (?, ?, ?, 'bot', ?, ?, '', '[]', '[]', ?, 'api', ?, ?)`
      ).run(id, dm.id, `tr_${id}`, coder.id, content, status, oldIso, updatedAt);
    };
    const makeDispatch = (id: string, targetMsgId: string | null, terminalJson: string | null = null, status = "running") => {
      const sent = {
        type: "bot_dispatch",
        kind: "sent",
        dispatchId: id,
        fromBotId: master.id,
        targetBotId: coder.id,
        targetChannelId: dm.id,
        targetChannelName: dm.name,
        targetMessageId: targetMsgId ?? undefined,
        waitReply: false,
        notifyOnComplete: true,
        status,
        sessionMode: "new_project_session",
        workspaceRoot: repoRoot,
        summary: `task ${id}`,
      };
      db.prepare(
        `INSERT INTO bot_dispatches
           (id, channel_id, from_bot_id, started_at_ms, sent_json, terminal_json, callback_status, target_bot_id, target_channel_id, target_message_id, session_mode, workspace_root)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new_project_session', ?)`
      ).run(id, group.id, master.id, nowMs - 120_000, JSON.stringify(sent), terminalJson, terminalJson ? "delivered" : "off", coder.id, dm.id, targetMsgId, repoRoot);
    };

    // 1. Orphaned completed dispatch (should be rescued + receipt + callback)
    makeMsg("msg_wd_done", "done", "任务已完成", oldIso);
    makeDispatch("dsp_wd_done", "msg_wd_done");

    // 2. Orphaned completed dispatch that was already manually synced (settle without duplicate receipt)
    makeMsg("msg_wd_synced", "done", "已同步任务", oldIso);
    makeDispatch("dsp_wd_synced", "msg_wd_synced");
    db.prepare(
      `INSERT INTO messages (id, channel_id, trace_id, sender_type, sender_bot_id, content, thought, tool_calls_json, attachments_json, status, source_gateway, created_at, updated_at)
       VALUES ('msg_manual_sync', ?, 'sync_msg_wd_synced', 'bot', ?, '已同步任务', '', '[]', '[]', 'done', 'api', ?, ?)`
    ).run(group.id, coder.id, oldIso, oldIso);

    // 3. Within grace period (must NOT be settled yet)
    makeMsg("msg_wd_fresh", "done", "刚完成", freshIso);
    makeDispatch("dsp_wd_fresh", "msg_wd_fresh");

    // 4. Still streaming (must NOT be settled)
    makeMsg("msg_wd_stream", "streaming", "进行中", oldIso);
    makeDispatch("dsp_wd_stream", "msg_wd_stream");

    // 5. Active turn in memory even with done message (must NOT be settled)
    makeMsg("msg_wd_active", "done", "还在收尾", oldIso);
    makeDispatch("dsp_wd_active", "msg_wd_active");
    activeTurns.set("fake_active_turn", {
      botId: coder.id,
      channelId: dm.id,
      controller: new AbortController(),
      dispatchId: "dsp_wd_active",
    });

    // 6. Deleted/suppressed NO_REPLY message (FK sets target_message_id to NULL; must NOT be settled)
    makeDispatch("dsp_wd_deleted", null);

    // 7. Already cancelled / already timed-out (must remain untouched)
    makeMsg("msg_wd_cancelled_done", "done", "迟到的结果", oldIso);
    const cancelledTerminal = JSON.stringify({ type: "bot_dispatch", kind: "failed", dispatchId: "dsp_wd_cancelled", status: "cancelled", summary: "已取消" });
    makeDispatch("dsp_wd_cancelled", "msg_wd_cancelled_done", cancelledTerminal, "cancelled");
    const timeoutTerminal = JSON.stringify({ type: "bot_dispatch", kind: "failed", dispatchId: "dsp_wd_timeout", status: "timeout", summary: "已超时" });
    makeDispatch("dsp_wd_timeout", "msg_wd_cancelled_done", timeoutTerminal, "timeout");

    // 8. Orphaned error message (should settle as error, never completed)
    makeMsg("msg_wd_error", "error", "执行报错", oldIso);
    makeDispatch("dsp_wd_error", "msg_wd_error");

    try {
      const rescued = daemon.collabEngine.sweepStalledBotDispatches({ graceMs: 15_000, nowMs });
      expect(rescued).toBe(3); // dsp_wd_done, dsp_wd_synced, dsp_wd_error

      const readRow = (id: string) =>
        db
          .prepare("SELECT terminal_json, callback_status, group_receipt_message_id FROM bot_dispatches WHERE id = ?")
          .get(id) as { terminal_json: string | null; callback_status: string; group_receipt_message_id: string | null };

      const doneRow = readRow("dsp_wd_done");
      expect(JSON.parse(doneRow.terminal_json!).status).toBe("completed");
      expect(doneRow.group_receipt_message_id).toBeTruthy();
      expect(["pending", "sending", "delivered"]).toContain(doneRow.callback_status);

      const syncedRow = readRow("dsp_wd_synced");
      expect(JSON.parse(syncedRow.terminal_json!).status).toBe("completed");
      expect(syncedRow.group_receipt_message_id).toBeNull();
      expect(
        db.prepare("SELECT COUNT(*) AS cnt FROM messages WHERE channel_id = ? AND trace_id = 'sync_msg_wd_synced'").get(group.id)
      ).toEqual({ cnt: 1 });

      const errRow = readRow("dsp_wd_error");
      expect(JSON.parse(errRow.terminal_json!).status).toBe("error");

      expect(readRow("dsp_wd_fresh").terminal_json).toBeNull();
      expect(readRow("dsp_wd_stream").terminal_json).toBeNull();
      expect(readRow("dsp_wd_active").terminal_json).toBeNull();
      expect(readRow("dsp_wd_deleted").terminal_json).toBeNull();
      expect(JSON.parse(readRow("dsp_wd_cancelled").terminal_json!).status).toBe("cancelled");
      expect(JSON.parse(readRow("dsp_wd_timeout").terminal_json!).status).toBe("timeout");

      // Second sweep is strictly idempotent.
      expect(daemon.collabEngine.sweepStalledBotDispatches({ graceMs: 15_000, nowMs })).toBe(0);

      await vi.waitFor(
        () => {
          expect(readRow("dsp_wd_done").callback_status).toBe("delivered");
        },
        { timeout: 10_000, interval: 100 }
      );
    } finally {
      activeTurns.delete("fake_active_turn");
    }
  }, 20_000);
});
