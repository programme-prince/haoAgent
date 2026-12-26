import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelRecord, ProjectRecord } from "@haoagent/shared";
import { startDaemonServer, type DaemonInstance } from "./server.js";

let temp: string;
let repoRoot: string;
let daemon: DaemonInstance;

const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, windowsHide: true });

async function apiReq<T>(endpoint: string, body?: unknown, method = body ? "POST" : "GET"): Promise<T> {
  const res = await fetch(`${daemon.baseUrl}/api/v1/${endpoint}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

describe("group collaboration upgrades", () => {
  beforeEach(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-group-collab-"));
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
    daemon.settingsStore.updateSettings({ uiLocale: "zh-CN" });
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
    const researcher = daemon.botRegistry.createBot({
      id: "researcher",
      name: "调研员",
      avatar: "",
      role: "通用助手",
      persona: "初始人设",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: repoRoot,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
      isMaster: false,
    });
    const coder = daemon.botRegistry.createBot({
      id: "coder",
      name: "开发员",
      avatar: "",
      role: "通用助手",
      persona: "初始开发人设",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: repoRoot,
      approvalPolicy: "full-auto",
      extraMcpServers: [],
      isMaster: false,
    });
    return { master, researcher, coder };
  }

  it("binds and unbinds projects on group channels and archives stale runtime sessions on switch", async () => {
    const { master, researcher } = seedBots();
    const { project } = await apiReq<{ project: ProjectRecord }>("projects", { root: repoRoot });

    const { channel } = await apiReq<{ channel: ChannelRecord }>("channels", {
      type: "group",
      name: "项目研发群",
      masterBotId: master.id,
      memberBotIds: [master.id, researcher.id],
      projectId: project.id,
    });
    expect(channel.projectId).toBe(project.id);
    expect(channel.workspaceRoot).toBe(repoRoot);

    await expect(
      apiReq(`channels/${channel.id}`, { workspaceRoot: temp }, "PATCH")
    ).rejects.toThrow(/不能更换工作目录|cannot change working directory/i);

    const db = new DatabaseSync(path.join(temp, "haoagent.db"));
    try {
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO runtime_sessions (id, bot_id, channel_id, runtime_type, external_session_id, cwd, status, last_active_at, created_at)
         VALUES ('rs_test', ?, ?, 'mock', 'ext_1', ?, 'active', ?, ?)`
      ).run(master.id, channel.id, repoRoot, now, now);

      const { channel: unbound } = await apiReq<{ channel: ChannelRecord }>(
        `channels/${channel.id}`,
        { projectId: null },
        "PATCH"
      );
      expect(unbound.projectId).toBeUndefined();

      const row = db.prepare("SELECT status FROM runtime_sessions WHERE id = 'rs_test'").get() as { status: string };
      expect(row.status).toBe("archived");
    } finally {
      db.close();
    }
  });

  it("allows master bot to update other bots directly and blocks non-master callers", async () => {
    const { master, researcher, coder } = seedBots();
    const group = daemon.collabEngine.createChannel({
      type: "group",
      name: "分工群",
      masterBotId: master.id,
      memberBotIds: [master.id, researcher.id, coder.id],
      workspaceRoot: repoRoot,
    });

    const updated = await daemon.collabEngine.updateBot(
      { botId: master.id, channelId: group.id, traceId: "trc_1", hopDepth: 0, issuedAt: Date.now() },
      {
        targetBotId: researcher.id,
        role: "代码调研专家",
        persona: "你专门负责代码库深度调研并输出清晰方案文档。",
        approvalPolicy: "auto-safe",
      }
    );
    expect(updated.role).toBe("代码调研专家");
    expect(updated.persona).toContain("代码库深度调研");
    expect(fs.readFileSync(updated.personaPath, "utf-8")).toContain("代码库深度调研");

    await expect(
      daemon.collabEngine.updateBot(
        { botId: coder.id, channelId: group.id, traceId: "trc_2", hopDepth: 0, issuedAt: Date.now() },
        { targetBotId: researcher.id, role: "非法越权" }
      )
    ).rejects.toThrow(/只有主控 Bot/);

    const outsider = daemon.botRegistry.createBot({
      id: "outsider", name: "外人", avatar: "", role: "无关", persona: "无关人设",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: repoRoot,
      approvalPolicy: "auto-safe", extraMcpServers: [], isMaster: false,
    });
    await expect(
      daemon.collabEngine.updateBot(
        { botId: master.id, channelId: group.id, traceId: "trc_3", hopDepth: 0, issuedAt: Date.now() },
        { targetBotId: outsider.id, role: "越界修改" }
      )
    ).rejects.toThrow(/不是当前会话成员/);
    expect(daemon.botRegistry.getBot(outsider.id)?.role).toBe("无关");
  });

  it("lets bots create/list/remove managed worktrees and dispatches sendToBot into worktree cwd", async () => {
    const { master, coder } = seedBots();
    const { project } = await apiReq<{ project: ProjectRecord }>("projects", { root: repoRoot });
    const group = daemon.collabEngine.createChannel({
      type: "group",
      name: "Worktree群",
      masterBotId: master.id,
      memberBotIds: [master.id, coder.id],
      projectId: project.id,
    });

    const created = await daemon.collabEngine.createWorktree(
      { botId: coder.id, channelId: group.id, traceId: "trc_wt", hopDepth: 0, issuedAt: Date.now() },
      { branch: "feat/bot-wt" }
    );
    const wtPath = String(created.path);
    expect(fs.existsSync(wtPath)).toBe(true);
    expect(created.branch).toBe("feat/bot-wt");

    const listed = await daemon.collabEngine.listWorktrees(
      { botId: master.id, channelId: group.id, traceId: "trc_wt_list", hopDepth: 0, issuedAt: Date.now() },
      {}
    );
    expect((listed.worktrees as Array<{ branch: string }>).some((w) => w.branch === "feat/bot-wt")).toBe(true);

    const observedCwds: string[] = [];
    vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (_rt, opts) => {
      observedCwds.push(opts.cwd);
      return {
        externalSessionId: `ext_${observedCwds.length}`,
        async *sendTurn() {
          yield { type: "turn_complete", stopReason: "end_turn", finalText: `worked in ${opts.cwd}` };
        },
        async cancelTurn() {},
        async close() {},
      };
    });

    const result = await daemon.collabEngine.sendToBot(
      { botId: master.id, channelId: group.id, traceId: "trc_wt_send", hopDepth: 0, issuedAt: Date.now() },
      {
        targetBotId: coder.id,
        message: "在独立 worktree 里实现功能",
        waitReply: true,
        notifyOnComplete: true,
        timeoutSec: 30,
        mirrorToChannel: true,
        workspaceRoot: wtPath,
      }
    );
    expect(observedCwds).toEqual([wtPath]);
    expect(String(result.reply_text)).toContain(wtPath);

    const removed = await daemon.collabEngine.removeWorktree(
      { botId: master.id, channelId: group.id, traceId: "trc_wt_rm", hopDepth: 0, issuedAt: Date.now() },
      { path: wtPath }
    );
    expect(removed.removed).toBe(true);
    expect(fs.existsSync(wtPath)).toBe(false);
  }, 20_000);

  it("batches parallel async dispatch callbacks and keeps idle master bot responsive while workers run", async () => {
    const { master, researcher, coder } = seedBots();
    const group = daemon.collabEngine.createChannel({
      type: "group",
      name: "并发群",
      masterBotId: master.id,
      memberBotIds: [master.id, researcher.id, coder.id],
      workspaceRoot: repoRoot,
    });

    let releaseResearcher!: () => void;
    let releaseCoder!: () => void;
    const researcherGate = new Promise<void>((resolve) => { releaseResearcher = resolve; });
    const coderGate = new Promise<void>((resolve) => { releaseCoder = resolve; });
    const masterPrompts: string[] = [];

    vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (_rt, opts) => ({
      externalSessionId: `ext_${opts.botId}`,
      async *sendTurn(prompt) {
        if (opts.botId === researcher.id) {
          await researcherGate;
          yield { type: "turn_complete", stopReason: "end_turn", finalText: "调研结果A" };
          return;
        }
        if (opts.botId === coder.id) {
          await coderGate;
          yield { type: "turn_complete", stopReason: "end_turn", finalText: "实现结果B" };
          return;
        }
        masterPrompts.push(prompt);
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "主控已收到" };
      },
      async cancelTurn() {},
      async close() {},
    }));

    const originMsg = daemon.collabEngine.listMessages(group.id)[0];
    const originId = originMsg?.id ?? null;
    // 模拟主控同一轮并行异步派活给两个子 Bot
    const d1 = await daemon.collabEngine.sendToBot(
      { botId: master.id, channelId: group.id, traceId: "trc_batch", hopDepth: 0, issuedAt: Date.now() },
      { targetBotId: researcher.id, message: "任务1", waitReply: false, notifyOnComplete: true, timeoutSec: 30, mirrorToChannel: true }
    );
    const d2 = await daemon.collabEngine.sendToBot(
      { botId: master.id, channelId: group.id, traceId: "trc_batch", hopDepth: 0, issuedAt: Date.now() },
      { targetBotId: coder.id, message: "任务2", waitReply: false, notifyOnComplete: true, timeoutSec: 30, mirrorToChannel: true }
    );
    expect(originId).toBeNull();
    // 让两条记录共享同一个 origin_message_id 以验证同批聚合等待
    const db = new DatabaseSync(path.join(temp, "haoagent.db"));
    try {
      db.prepare("UPDATE bot_dispatches SET origin_message_id = ? WHERE id IN (?, ?)").run(
        String(d1.message_id),
        String(d1.dispatch_id),
        String(d2.dispatch_id)
      );
    } finally {
      db.close();
    }

    // 子 Bot 正在后台跑任务，但空闲的主 Bot 应该能立刻响应用户提问而不被整群锁排队
    const userRes = await daemon.collabEngine.handleUserMessage(group.id, {
      content: "主控，现在进度怎么样？",
      mentions: [master.id],
    });
    expect(userRes.queued).toBeUndefined();
    expect(userRes.triggeredBotIds).toEqual([master.id]);

    await vi.waitFor(() => {
      expect(masterPrompts.some((p) => p.includes("现在进度怎么样"))).toBe(true);
    }, { timeout: 2000 });

    const beforeReleaseCount = masterPrompts.length;
    // 先释放 researcher，由于同批 coder 仍在运行，主控暂不提前唤醒
    releaseResearcher();
    await new Promise((r) => setTimeout(r, 80));
    expect(masterPrompts.length).toBe(beforeReleaseCount);

    // 再释放 coder，两条回报一次性合并唤醒主控
    releaseCoder();
    await vi.waitFor(() => {
      expect(masterPrompts.length).toBe(beforeReleaseCount + 1);
    }, { timeout: 3000 });
    const batchPrompt = masterPrompts[masterPrompts.length - 1];
    expect(batchPrompt).toContain("异步协作批量回报 · 共 2 项");
    expect(batchPrompt).toContain("调研结果A");
    expect(batchPrompt).toContain("实现结果B");
  });
});
