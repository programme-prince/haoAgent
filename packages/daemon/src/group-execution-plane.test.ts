import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRecord, BotDispatchDetail, ChannelRecord, ProjectRecord } from "@haoagent/shared";
import {
  buildProjectDispatchPrompt,
  deriveSessionTitleFromPrompt,
  extractGroupResultSummary,
  GROUP_RESULT_END_MARKER,
  GROUP_RESULT_START_MARKER,
  parseGitShortStat,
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
    const syncRes = await apiReq<{ groupId: string; receiptMessageId: string }>(
      `channels/${targetChannelId}/sync-to-group`,
      { wakeMaster: false }
    );
    expect(syncRes.groupId).toBe(group.id);
    expect(syncRes.receiptMessageId).toBeTruthy();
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
});
