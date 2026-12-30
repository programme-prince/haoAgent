import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeHealthInfo } from "@haoagent/shared";
import { startDaemonServer, type DaemonInstance } from "./server.js";

let temp: string;
let repoRoot: string;
let daemon: DaemonInstance;

const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, windowsHide: true });

function mockCatalogs(): RuntimeHealthInfo[] {
  return [
    {
      type: "claude-sdk",
      available: true,
      models: [
        { id: "claude-sonnet-4-6", label: "Claude Sonnet", reasoningEfforts: ["low", "medium", "high"] },
        { id: "claude-opus-4-6", label: "Claude Opus", reasoningEfforts: ["low", "medium", "high"] },
      ],
    },
    {
      type: "codex-app",
      available: true,
      models: [
        { id: "gpt-6.2-astra", label: "GPT", reasoningEfforts: ["low", "medium", "high", "xhigh"] },
      ],
    },
  ] as unknown as RuntimeHealthInfo[];
}

describe("sendToBot session-level runtime/model overrides", () => {
  beforeEach(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-s2b-override-"));
    repoRoot = path.join(temp, "repo");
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
    vi.spyOn(daemon.aiAccountStore, "getActiveAccountModelHint").mockReturnValue({
      provider: "codex-app",
      activeAccountId: null,
      accountKind: "system-default",
      isCustomApi: false,
      knownModelIds: [],
      quickModels: [],
      fingerprint: "test",
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await daemon.close();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function seedProjectAndBots(masterApprovalPolicy: "ask-all" | "full-auto" = "full-auto") {
    const master = daemon.botRegistry.createBot({
      id: "master",
      name: "总管",
      avatar: "",
      role: "主控统筹",
      persona: "",
      runtimeType: "codex-app",
      runtimeConfig: {},
      workspaceRoot: repoRoot,
      approvalPolicy: masterApprovalPolicy,
      extraMcpServers: [],
      isMaster: true,
    });
    const coder = daemon.botRegistry.createBot({
      id: "coder",
      name: "开发员",
      avatar: "",
      role: "开发",
      persona: "",
      runtimeType: "codex-app",
      runtimeConfig: { model: "gpt-6.2-astra", reasoningEffort: "medium" },
      workspaceRoot: repoRoot,
      approvalPolicy: "full-auto",
      extraMcpServers: [],
      isMaster: false,
    });
    return { master, coder };
  }

  async function createProjectGroup(masterId: string, coderId: string, bound = true) {
    const projectRes = await fetch(`${daemon.baseUrl}/api/v1/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root: repoRoot }),
    });
    const { project } = (await projectRes.json()) as { project: { id: string } };
    return daemon.collabEngine.createChannel({
      type: "group",
      name: bound ? "绑定项目组" : "普通群",
      masterBotId: masterId,
      memberBotIds: [masterId, coderId],
      ...(bound ? { projectId: project.id } : { workspaceRoot: repoRoot }),
    });
  }

  function mockRuntimeSession(
    rt: { seen: Array<{ type: string; model?: string; effort?: string; resume?: string; approvalPolicy?: string }> },
    recordApproval = false
  ) {
    vi.spyOn(daemon.runtimeManager, "getCachedHealth").mockImplementation((types) => {
      const all = mockCatalogs();
      return types ? all.filter((item) => (types as readonly string[]).includes(item.type)) : all;
    });
    return vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (type, opts) => {
      const seen = { type, model: opts.runtimeConfig.model, effort: opts.runtimeConfig.reasoningEffort } as {
        type: string; model?: string; effort?: string; resume?: string; approvalPolicy?: string;
      };
      if (opts.resumeExternalSessionId) seen.resume = opts.resumeExternalSessionId;
      if (recordApproval && opts.approvalPolicy) seen.approvalPolicy = opts.approvalPolicy;
      rt.seen.push(seen);
      return {
        externalSessionId: `ext_${rt.seen.length}`,
        async *sendTurn() {
          yield { type: "turn_complete", stopReason: "end_turn", finalText: "done" };
        },
        async cancelTurn() {},
        async close() {},
      } as Awaited<ReturnType<typeof daemon.runtimeManager.createSession>>;
    });
  }

  function listProjectDmChannels(botId: string): string[] {
    const db = new DatabaseSync(path.join(temp, "haoagent.db"), { readOnly: true });
    try {
      const rows = db.prepare("SELECT id FROM channels WHERE type = 'dm' AND source_group_id IS NOT NULL").all() as Array<{ id: string }>;
      return rows.map((r) => r.id).filter((id) => daemon.collabEngine.getChannel(id)?.memberBotIds[0] === botId);
    } finally {
      db.close();
    }
  }

  function activeWorkspaceLockCount(): number {
    const engine = daemon.collabEngine as unknown as {
      activeWorkspaceDispatches: Map<string, Set<unknown>>;
    };
    return [...engine.activeWorkspaceDispatches.values()].reduce((sum, set) => sum + set.size, 0);
  }

  it("creates a project session with overridden runtime/model/effort without mutating Bot defaults", async () => {
    const { master, coder } = seedProjectAndBots();
    const group = await createProjectGroup(master.id, coder.id);
    const botConfigBefore = JSON.stringify(daemon.botRegistry.getBot(coder.id));
    const runtime = { seen: [] as Array<{ type: string; model?: string; effort?: string }> };
    mockRuntimeSession(runtime);

    const res = await daemon.collabEngine.sendToBot(
      { botId: master.id, channelId: group.id, traceId: "tr_ov_1", hopDepth: 0, issuedAt: Date.now() },
      {
        targetBotId: coder.id,
        message: "用 Claude 实现功能",
        runtimeType: "claude-sdk",
        model: "claude-sonnet-4-6",
        reasoningEffort: "high",
        waitReply: true,
        notifyOnComplete: false,
        timeoutSec: 30,
      }
    );

    expect(res.session_mode).toBe("new_project_session");
    expect(res).toMatchObject({
      runtime_type: "claude-sdk",
      model: "claude-sonnet-4-6",
      reasoning_effort: "high",
      session_config_updated: true,
    });
    expect(JSON.stringify(daemon.botRegistry.getBot(coder.id))).toBe(botConfigBefore);
    expect(daemon.botRegistry.getBot(coder.id)!.runtimeType).toBe("codex-app");
    expect(daemon.botRegistry.getBot(coder.id)!.runtimeConfig).toEqual({ model: "gpt-6.2-astra", reasoningEffort: "medium" });

    const targetCh = daemon.collabEngine.getChannel(String(res.target_channel_id));
    expect(targetCh?.session?.runtimeType).toBe("claude-sdk");
    expect(targetCh?.session?.model).toBe("claude-sonnet-4-6");
    expect(targetCh?.session?.reasoningEffort).toBe("high");

    expect(runtime.seen).toEqual([
      { type: "claude-sdk", model: "claude-sonnet-4-6", effort: "high" },
    ]);

    const groupReceipts = daemon.collabEngine.listMessages(group.id).filter((m) => m.senderBotId === coder.id);
    expect(groupReceipts.some((m) => m.content.includes("claude-sdk") && m.content.includes("claude-sonnet-4-6"))).toBe(true);
  }, 30_000);

  it("persists overrides on reused project sessions and reports a reuse note", async () => {
    const { master, coder } = seedProjectAndBots();
    const group = await createProjectGroup(master.id, coder.id);
    const botConfigBefore = JSON.stringify(daemon.botRegistry.getBot(coder.id));
    const runtime = { seen: [] as Array<{ type: string; model?: string; effort?: string }> };
    mockRuntimeSession(runtime);

    const ctx = { botId: master.id, channelId: group.id, traceId: "tr_ov_first", hopDepth: 0, issuedAt: Date.now() };
    const first = await daemon.collabEngine.sendToBot(ctx, {
      targetBotId: coder.id,
      message: "第一轮",
      model: "gpt-6.2-astra",
      reasoningEffort: "medium",
      itemId: "item-ov-reuse",
      waitReply: true,
      notifyOnComplete: false,
      timeoutSec: 30,
    });
    expect(first.session_mode).toBe("new_project_session");
    expect(runtime.seen[0]).toMatchObject({ type: "codex-app", model: "gpt-6.2-astra" });

    const second = await daemon.collabEngine.sendToBot(ctx, {
      targetBotId: coder.id,
      message: "第二轮改用 claude",
      itemId: "item-ov-reuse",
      sessionMode: "reuse",
      runtimeType: "claude-sdk",
      model: "claude-opus-4-6",
      reasoningEffort: "high",
      waitReply: true,
      notifyOnComplete: false,
      timeoutSec: 30,
    });
    expect(second.session_mode).toBe("reused_project_session");
    expect(second.target_channel_id).toBe(first.target_channel_id);
    expect(second).toMatchObject({
      runtime_type: "claude-sdk",
      model: "claude-opus-4-6",
      reasoning_effort: "high",
      session_config_updated: true,
    });
    expect(String(second.note)).toMatch(/reuse|复用/i);

    const ch = daemon.collabEngine.getChannel(String(first.target_channel_id));
    expect(ch?.session).toMatchObject({ runtimeType: "claude-sdk", model: "claude-opus-4-6", reasoningEffort: "high" });
    expect(runtime.seen[1]).toEqual({ type: "claude-sdk", model: "claude-opus-4-6", effort: "high" });
    expect(JSON.stringify(daemon.botRegistry.getBot(coder.id))).toBe(botConfigBefore);
  }, 30_000);

  it("rejects a nonexistent model ID and cleans up newly created session and workspace lock", async () => {
    const { master, coder } = seedProjectAndBots();
    const group = await createProjectGroup(master.id, coder.id);
    const runtime = { seen: [] as Array<{ type: string; model?: string; effort?: string }> };
    mockRuntimeSession(runtime);

    await expect(
      daemon.collabEngine.sendToBot(
        { botId: master.id, channelId: group.id, traceId: "tr_ov_bad_model", hopDepth: 0, issuedAt: Date.now() },
        {
          targetBotId: coder.id,
          message: "用不存在的模型",
          model: "definitely-missing-model-xyz",
          waitReply: false,
          notifyOnComplete: false,
          timeoutSec: 30,
        }
      )
    ).rejects.toThrow(/definitely-missing-model-xyz/);

    expect(listProjectDmChannels(coder.id)).toEqual([]);
    expect(activeWorkspaceLockCount()).toBe(0);
    expect(runtime.seen).toEqual([]);

    // Wrong-runtime model also fails cleanly before creating any session.
    await expect(
      daemon.collabEngine.sendToBot(
        { botId: master.id, channelId: group.id, traceId: "tr_ov_wrong_rt", hopDepth: 0, issuedAt: Date.now() },
        {
          targetBotId: coder.id,
          message: "跨引擎模型",
          model: "claude-opus-4-6",
          runtimeType: "codex-app",
          waitReply: false,
          notifyOnComplete: false,
          timeoutSec: 30,
        }
      )
    ).rejects.toThrow(/claude-opus-4-6/);
    expect(listProjectDmChannels(coder.id)).toEqual([]);
    expect(activeWorkspaceLockCount()).toBe(0);
  }, 30_000);

  it("warns and dispatches when model catalog is unavailable instead of hard-blocking", async () => {
    const { master, coder } = seedProjectAndBots();
    const group = await createProjectGroup(master.id, coder.id);
    vi.spyOn(daemon.runtimeManager, "getCachedHealth").mockReturnValue([]);
    const createSession = vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (type, opts) => ({
      externalSessionId: "ext_catalog_warn",
      async *sendTurn() {
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "ok" };
      },
      async cancelTurn() {},
      async close() {},
    }) as unknown as Awaited<ReturnType<typeof daemon.runtimeManager.createSession>>);

    const res = await daemon.collabEngine.sendToBot(
      { botId: master.id, channelId: group.id, traceId: "tr_ov_catalog", hopDepth: 0, issuedAt: Date.now() },
      {
        targetBotId: coder.id,
        message: "目录未知也要派发",
        model: "uncatalogued-custom-model",
        waitReply: true,
        notifyOnComplete: false,
        timeoutSec: 30,
      }
    );
    expect(res.status).toBe("completed");
    expect(res.model).toBe("uncatalogued-custom-model");
    expect(String(res.note)).toContain("uncatalogued-custom-model");
    expect(createSession).toHaveBeenCalledTimes(1);
  }, 30_000);

  it("keeps inline override sessions transient and resumes the original runtime next turn", async () => {
    const { master, coder } = seedProjectAndBots();
    const group = await createProjectGroup(master.id, coder.id, false);
    const db = new DatabaseSync(path.join(temp, "haoagent.db"));
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO runtime_sessions
      (id, bot_id, channel_id, runtime_type, external_session_id, cwd, status, last_active_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`
    ).run("rs_original", coder.id, group.id, "codex-app", "ext_codex_original", repoRoot, now, now);
    const canonicalRepoRoot = process.platform === "win32" ? repoRoot.toLowerCase() : repoRoot;
    db.prepare(`INSERT INTO external_agent_session_links
      (external_session_id, channel_id, provider_session_id, runtime_type, storage_home, canonical_cwd, linked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run("link_original", group.id, "ext_codex_original", "codex-app", path.join(temp, "codex-home"), canonicalRepoRoot, now);
    db.close();

    const runtime = { seen: [] as Array<{ type: string; model?: string; effort?: string; resume?: string; approvalPolicy?: string }> };
    mockRuntimeSession(runtime);

    await daemon.collabEngine.sendToBot(
      { botId: master.id, channelId: group.id, traceId: "tr_ov_inline_transient", hopDepth: 0, issuedAt: Date.now() },
      {
        targetBotId: coder.id,
        message: "inline temporary runtime",
        runtimeType: "claude-sdk",
        model: "claude-sonnet-4-6",
        reasoningEffort: "high",
        waitReply: true,
        notifyOnComplete: false,
        timeoutSec: 30,
      }
    );

    const afterOverride = new DatabaseSync(path.join(temp, "haoagent.db"));
    expect(afterOverride.prepare("SELECT runtime_type, external_session_id FROM runtime_sessions WHERE bot_id = ? AND channel_id = ?")
      .get(coder.id, group.id)).toMatchObject({ runtime_type: "codex-app", external_session_id: "ext_codex_original" });
    afterOverride.close();

    const followup = await daemon.collabEngine.sendToBot(
      { botId: master.id, channelId: group.id, traceId: "tr_ov_inline_followup", hopDepth: 0, issuedAt: Date.now() },
      {
        targetBotId: coder.id,
        message: "resume normally",
        waitReply: true,
        notifyOnComplete: false,
        timeoutSec: 30,
      }
    );

    expect(followup.status).toBe("completed");
    expect(runtime.seen).toEqual([
      { type: "claude-sdk", model: "claude-sonnet-4-6", effort: "high" },
      { type: "codex-app", model: "gpt-6.2-astra", effort: "medium", resume: "ext_codex_original" },
    ]);
  }, 30_000);

  it("clamps approval_policy overrides to the caller session ceiling", async () => {
    const { master, coder } = seedProjectAndBots("ask-all");
    const group = await createProjectGroup(master.id, coder.id);
    const runtime = { seen: [] as Array<{ type: string; model?: string; effort?: string; resume?: string; approvalPolicy?: string }> };
    mockRuntimeSession(runtime, true);

    const res = await daemon.collabEngine.sendToBot(
      { botId: master.id, channelId: group.id, traceId: "tr_ov_policy_clamp", hopDepth: 0, issuedAt: Date.now() },
      {
        targetBotId: coder.id,
        message: "policy clamp",
        model: "gpt-6.2-astra",
        approvalPolicy: "full-auto",
        waitReply: true,
        notifyOnComplete: false,
        timeoutSec: 30,
      }
    );

    expect(res).toMatchObject({ approval_policy: "ask-all", session_config_updated: true });
    expect(daemon.collabEngine.getChannel(String(res.target_channel_id))?.session?.approvalPolicy).toBe("ask-all");
    expect(runtime.seen[0]?.approvalPolicy).toBe("ask-all");
  }, 30_000);

  it("applies inline (non-project) overrides for the single turn only without persisting session config", async () => {
    const { master, coder } = seedProjectAndBots();
    const group = await createProjectGroup(master.id, coder.id, false);
    const botConfigBefore = JSON.stringify(daemon.botRegistry.getBot(coder.id));
    const runtime = { seen: [] as Array<{ type: string; model?: string; effort?: string }> };
    mockRuntimeSession(runtime);

    const res = await daemon.collabEngine.sendToBot(
      { botId: master.id, channelId: group.id, traceId: "tr_ov_inline", hopDepth: 0, issuedAt: Date.now() },
      {
        targetBotId: coder.id,
        message: "inline 单轮覆盖",
        runtimeType: "claude-sdk",
        model: "claude-sonnet-4-6",
        reasoningEffort: "high",
        waitReply: true,
        notifyOnComplete: false,
        timeoutSec: 30,
      }
    );

    expect(res).toMatchObject({
      runtime_type: "claude-sdk",
      model: "claude-sonnet-4-6",
      session_config_updated: false,
      override_scope: "this_turn",
    });
    expect(runtime.seen[0]).toEqual({ type: "claude-sdk", model: "claude-sonnet-4-6", effort: "high" });
    expect(JSON.stringify(daemon.botRegistry.getBot(coder.id))).toBe(botConfigBefore);
  }, 30_000);
});
