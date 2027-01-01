import { execFileSync } from "node:child_process";

import fs from "node:fs";

import os from "node:os";

import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HubMcpHandler } from "@haoagent/hub-mcp";

import type { RuntimeHealthInfo } from "@haoagent/shared";

import { startDaemonServer, type DaemonInstance } from "./server.js";



let temp: string;

let repoRoot: string;

let daemon: DaemonInstance;



const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, windowsHide: true });



function catalog(): RuntimeHealthInfo[] {

  return [

    {

      type: "claude-sdk",

      available: true,

      models: [

        { id: "group/wb-deepseek-v4.1-flash", label: "DS", reasoningEfforts: ["high"] },

        { id: "group/wb-glm-5.3-flash", label: "GLM", reasoningEfforts: ["high"] },

      ],

    },

    {

      type: "codex-app",

      available: true,

      models: [{ id: "gpt-6.3-astra", label: "GPT", reasoningEfforts: ["high"] }],

    },

  ] as unknown as RuntimeHealthInfo[];

}



describe("Formation MVP integration (sendToBot / dispatchSubsession / lifecycle / recover)", () => {

  beforeEach(async () => {

    temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-formation-it-"));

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

      warmupRuntimes: false,

    });

    vi.spyOn(daemon.aiAccountStore, "getActiveAccountModelHint").mockReturnValue({

      provider: "claude-sdk",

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

    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });

  });



  function seedBots() {

    const mk = (id: string, name: string, isMaster: boolean, runtimeType: string, model?: string) =>

      daemon.botRegistry.createBot({

        id,

        name,

        avatar: "",

        role: isMaster ? "主控" : "开发",

        persona: "",

        runtimeType: runtimeType as never,

        runtimeConfig: model ? { model } : {},

        workspaceRoot: repoRoot,

        approvalPolicy: "full-auto",

        extraMcpServers: [],

        isMaster,

      });

    return {

      master: mk("m_master", "Master", true, "claude-sdk", "group/wb-deepseek-v4.1-flash"),

      coderA: mk("m_coder_a", "CoderA", false, "claude-sdk", "group/wb-deepseek-v4.1-flash"),

      coderB: mk("m_coder_b", "CoderB", false, "claude-sdk", "group/wb-deepseek-v4.1-flash"),

      reviewer: mk("m_rev", "Reviewer", false, "codex-app", "gpt-6.3-astra"),

    };

  }



  async function projectGroup(masterId: string, memberIds: string[]) {

    const res = await fetch(`${daemon.baseUrl}/api/v1/projects`, {

      method: "POST",

      headers: { "Content-Type": "application/json" },

      body: JSON.stringify({ root: repoRoot }),

    });

    const { project } = (await res.json()) as { project: { id: string } };

    return daemon.collabEngine.createChannel({

      type: "group",

      name: "Formation Group",

      masterBotId: masterId,

      memberBotIds: Array.from(new Set([masterId, ...memberIds])),

      projectId: project.id,

    });

  }



  function mockRuntime(replies?: Map<string, string>, capturedPrompts?: string[]) {

    vi.spyOn(daemon.runtimeManager, "getCachedHealth").mockImplementation((types) => {

      const all = catalog();

      return types ? all.filter((item) => (types as readonly string[]).includes(item.type)) : all;

    });

    const prompts = capturedPrompts ?? [];
    const spy = vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (type, opts) => {

      return {

        id: `sess_${type}_${Math.random().toString(36).slice(2, 7)}`,

        externalSessionId: `ext_${Math.random().toString(36).slice(2, 7)}`,

        async *sendTurn(prompt: string) {

          prompts.push(prompt);

          const isReview = prompt.includes("审查") || prompt.includes("review") || prompt.includes("[Formation role]");

          const custom = replies ? [...replies.entries()].find(([k]) => prompt.includes(k))?.[1] : undefined;

          yield { type: "session_ready", externalSessionId: `ext_${Date.now()}_${Math.random().toString(36).slice(2, 6)}` };

          yield {

            type: "turn_complete",

            stopReason: "end_turn",

            finalText: custom ?? (isReview ? "verdict: passed\nLGTM" : "Implementation finished. Done."),

          };

        },

        async cancelTurn() {},

        async close() {},

        async resolveApproval() {},

      } as unknown as Awaited<ReturnType<typeof daemon.runtimeManager.createSession>>;

    });

    return { prompts, spy };

  }



  async function addWorktree(branch: string): Promise<string> {

    const res = await daemon.collabEngine.createWorktree(

      { botId: "m_master", channelId: `ch_dm_m_master`, traceId: `wt_${branch}`, hopDepth: 0, issuedAt: Date.now() },

      { branch, baseDirectory: repoRoot }

    );

    return String(res.path);

  }



  it("pincer enforces worktree, duplicate workspace, reviewer gate and hetero rules via real sendToBot + settlement", async () => {

    const { master, coderA, coderB, reviewer } = seedBots();

    const group = await projectGroup(master.id, [coderA.id, coderB.id, reviewer.id]);

    const { prompts } = mockRuntime();

    const masterCtx = { botId: master.id, channelId: group.id, traceId: "tr_fmt_pincer", hopDepth: 0, issuedAt: Date.now() };



    // 1. pincer write without worktree -> 400 collab.formationWorktreeRequired

    await expect(

      daemon.collabEngine.sendToBot(masterCtx, {

        targetBotId: coderA.id,

        message: "实现模块A",

        formation: "pincer",

        waitReply: false,

        notifyOnComplete: false,

        timeoutSec: 20,

      })

    ).rejects.toMatchObject({ code: "collab.formationWorktreeRequired", statusCode: 400 });



    // 2. non-master bot caller -> 403 collab.formationMasterOnly

    await expect(

      daemon.collabEngine.sendToBot(

        { botId: coderA.id, channelId: group.id, traceId: "tr_non_master", hopDepth: 0, issuedAt: Date.now() },

        { targetBotId: coderB.id, message: "x", formation: "relay", waitReply: false, notifyOnComplete: false, timeoutSec: 20 }

      )

    ).rejects.toMatchObject({ code: "collab.formationMasterOnly", statusCode: 403 });



    // 3. create two managed worktrees and dispatch two implementers

    const wt1 = await addWorktree("fmt-pincer-a");

    const wt2 = await addWorktree("fmt-pincer-b");



    const r1 = await daemon.collabEngine.sendToBot(masterCtx, {

      targetBotId: coderA.id,

      message: "实现模块A",

      formation: "pincer",

      workspaceRoot: wt1,

      expectedWrite: true,

      waitReply: true,

      notifyOnComplete: false,

      timeoutSec: 30,

    });

    expect(r1.formation_created).toBe(true);

    expect(r1.formation_template).toBe("pincer");

    const fmtId = String(r1.formation_id);

    expect(fmtId.startsWith("fmt_")).toBe(true);



    // prompt injection present in English

    const hitPrompt = prompts.find((p) => p.includes("实现模块A")) || "";
    const idxF = hitPrompt.indexOf("[Formation: pincer]");
    expect(idxF).toBeGreaterThanOrEqual(0);
    const segment = hitPrompt.slice(idxF, idxF + 1200);
    expect(segment.includes("[Formation role]") || segment.includes("[编队角色]")).toBe(true);

    const store = daemon.collabEngine.getFormationStore();

    const member1 = store.getMember(String(r1.formation_member_id))!;

    expect(member1.status).toBe("completed");

    expect(store.getFormation(fmtId)?.status).toBe("active");



    // 4. second implementer sharing worktree -> 409 collab.formationWorktreeDuplicate

    await expect(

      daemon.collabEngine.sendToBot(masterCtx, {

        targetBotId: coderB.id,

        message: "实现模块B",

        formation: "pincer",

        formationId: fmtId,

        workspaceRoot: wt1,

        expectedWrite: true,

        waitReply: false,

        notifyOnComplete: false,

        timeoutSec: 20,

      })

    ).rejects.toMatchObject({ code: "collab.formationWorktreeDuplicate", statusCode: 409 });



    // 5. early reviewer before impl2 completed -> 409 collab.formationReviewGateNotReady

    await expect(

      daemon.collabEngine.sendToBot(masterCtx, {

        targetBotId: reviewer.id,

        message: "审查两个分支",

        formationId: fmtId,

        formationRole: "reviewer",

        expectedWrite: false,

        waitReply: false,

        notifyOnComplete: false,

        timeoutSec: 20,

      })

    ).rejects.toMatchObject({ code: "collab.formationReviewGateNotReady", statusCode: 409 });



    const r2 = await daemon.collabEngine.sendToBot(masterCtx, {

      targetBotId: coderB.id,

      message: "实现模块B",

      formation: "pincer",

      formationId: fmtId,

      workspaceRoot: wt2,

      expectedWrite: true,

      waitReply: true,

      notifyOnComplete: false,

      timeoutSec: 30,

    });

    expect(r2.formation_id).toBe(fmtId);



    // 6. same model family reviewer (coderC on deepseek) -> 400 collab.formationHeteroRequired

    const coderC = daemon.botRegistry.createBot({

      id: "m_coder_c",

      name: "CoderC",

      avatar: "",

      role: "开发",

      persona: "",

      runtimeType: "claude-sdk",

      runtimeConfig: { model: "group/wb-deepseek-v4.1-flash" },

      workspaceRoot: repoRoot,

      approvalPolicy: "full-auto",

      extraMcpServers: [],

      isMaster: false,

    });

    await expect(

      daemon.collabEngine.sendToBot(masterCtx, {

        targetBotId: coderC.id,

        message: "同族审查",

        formationId: fmtId,

        formationRole: "reviewer",

        expectedWrite: false,

        waitReply: false,

        notifyOnComplete: false,

        timeoutSec: 20,

      })

    ).rejects.toMatchObject({ code: "collab.formationHeteroRequired", statusCode: 400 });



    // 7. heterogeneous reviewer on codex-app -> ok; member & formation status become completed / merging

    const rr = await daemon.collabEngine.sendToBot(masterCtx, {

      targetBotId: reviewer.id,

      message: "请做最终异构审查",

      formationId: fmtId,

      formationRole: "reviewer",

      expectedWrite: false,

      waitReply: true,

      notifyOnComplete: false,

      timeoutSec: 30,

    });

    expect(rr.formation_id).toBe(fmtId);

    expect(rr.formation_role).toBe("reviewer");

    expect(store.getMember(String(rr.formation_member_id))?.verdict).toBe("passed");

    expect(store.getFormation(fmtId)?.status).toBe("merging");



    const dispRow = daemon.collabEngine.listChannelDispatches(group.id).find((d) => d.id === String(rr.dispatch_id));

    expect(dispRow).toBeTruthy();

  }, 60_000);



  it("relay enforces sequential steps and cover gates via sendToBot; relay completion moves to merging", async () => {

    const { master, coderA, coderB } = seedBots();

    const group = await projectGroup(master.id, [coderA.id, coderB.id]);

    mockRuntime();

    const ctx = { botId: master.id, channelId: group.id, traceId: "tr_fmt_relay", hopDepth: 0, issuedAt: Date.now() };



    // hopDepth > 0 rejected for formation creation

    await expect(

      daemon.collabEngine.sendToBot(

        { botId: master.id, channelId: group.id, traceId: "tr_nested", hopDepth: 1, issuedAt: Date.now() },

        { targetBotId: coderA.id, message: "step1", formation: "relay", formationStep: 1, waitReply: false, notifyOnComplete: false, timeoutSec: 10 }

      )

    ).rejects.toMatchObject({ code: "collab.formationNestedNotAllowed" });



    const s1 = await daemon.collabEngine.sendToBot(ctx, {

      targetBotId: coderA.id,

      message: "第1步：基础模块",

      formation: "relay",

      formationStep: 1,

      waitReply: true,

      notifyOnComplete: false,

      timeoutSec: 30,

    });

    expect(s1.formation_template).toBe("relay");

    const fid = String(s1.formation_id);



    // skip to step 3 -> StepOutOfOrder

    await expect(

      daemon.collabEngine.sendToBot(ctx, {

        targetBotId: coderB.id,

        message: "第3步",

        formationId: fid,

        formationStep: 3,

        waitReply: false,

        notifyOnComplete: false,

        timeoutSec: 20,

      })

    ).rejects.toMatchObject({ code: "collab.formationStepOutOfOrder" });



    const s2 = await daemon.collabEngine.sendToBot(ctx, {

      targetBotId: coderB.id,

      message: "第2步：基于第1步继续",

      formationId: fid,

      formationStep: 2,

      waitReply: true,

      notifyOnComplete: false,

      timeoutSec: 30,

    });

    expect(s2.formation_status).toBe("merging");

  }, 60_000);



  it("dispatchSubsession supports relay and injects prompt for worker subsession", async () => {
    const settingsResponse = await fetch(`${daemon.baseUrl}/api/v1/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentLanguage: "zh-CN" }),
    });
    expect(settingsResponse.ok).toBe(true);
    const { master } = seedBots();
    const prompts: string[] = [];
    mockRuntime(undefined, prompts);
    const ctx = { botId: master.id, channelId: `ch_dm_${master.id}`, traceId: "tr_sub_fmt", hopDepth: 0, issuedAt: Date.now() };

    const r = await daemon.collabEngine.dispatchSubsession(ctx, {
      title: "子会话接力1",
      task: "完成子步骤1",
      runtimeType: "claude-sdk",
      model: "group/wb-deepseek-v4.1-flash",
      formation: "relay",
      formationStep: 1,
      waitResult: true,
      notifyOnComplete: false,
      timeoutSec: 30,
    });
    expect(r.formation_template).toBe("relay");
    expect(r.formation_member_id).toBeTruthy();
    const store = daemon.collabEngine.getFormationStore();
    expect(store.getMember(String(r.formation_member_id))?.status, store.getMember(String(r.formation_member_id))?.summary).toBe("completed");
    expect(prompts.some((p) => p.includes("[Formation: relay]"))).toBe(true);
    expect(prompts.some((p) => p.includes("[编队角色]"))).toBe(true);
  }, 60_000);

  it("cancelDispatch marks formation member cancelled and recoverFormations converges interrupted members", async () => {

    const { master, coderA } = seedBots();

    const group = await projectGroup(master.id, [coderA.id]);

    mockRuntime();

    const ctx = { botId: master.id, channelId: group.id, traceId: "tr_fmt_cancel", hopDepth: 0, issuedAt: Date.now() };



    const r = await daemon.collabEngine.sendToBot(ctx, {

      targetBotId: coderA.id,

      message: "[SLOW_TURN] 较慢的编队任务",

      formation: "relay",

      formationStep: 1,

      waitReply: false,

      notifyOnComplete: false,

      timeoutSec: 30,

    });

    const fid = String(r.formation_id);

    const memberId = String(r.formation_member_id);

    const store = daemon.collabEngine.getFormationStore();

    expect(store.getMember(memberId)?.status).toBe("running");



    const c = await daemon.collabEngine.cancelDispatch(ctx, { dispatchId: String(r.dispatch_id) });

    expect(c.cancelled).toBe(true);

    await vi.waitFor(() => {

      expect(store.getMember(memberId)?.status).toBe("cancelled");

    });



    // Simulate an interrupted running member whose dispatch already terminated (restart recovery)

    const m2 = store.insertMember({

      formationId: fid, role: "implementer", step: 2, botId: coderA.id,

      dispatchType: "send_to_bot", dispatchId: "dsp_orphan_fmt", runtimeType: "claude-sdk",

      model: "group/wb-deepseek-v4.1-flash", expectedWrite: true, status: "running",

    });

    void m2;

    daemon.collabEngine.recoverFormations();

    expect(store.getMember(m2.id)?.status).toBe("cancelled");

  }, 60_000);



  it("exposes formation params through HubMcpHandler MCP calls and returns localized EN descriptions", async () => {

    const { master, coderA } = seedBots();

    const group = await projectGroup(master.id, [coderA.id]);

    mockRuntime();

    const mcp = new HubMcpHandler(Object.assign(daemon.collabEngine, { getAgentLocale: () => "en-US" as const }) as never);



    interface ToolListShape {
      result: {
        tools: Array<{
          name: string;
          inputSchema: { properties: Record<string, { description?: string }> };
        }>;
      };
    }
    interface CallShape {
      result: { isError?: boolean; content: Array<{ text: string }> };
    }
    const toolsRes = (await mcp.handleJsonRpc(
      { botId: master.id, channelId: group.id, traceId: "t_tools", hopDepth: 0, issuedAt: Date.now() },
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }
    )) as ToolListShape;
    const sendTool = toolsRes.result.tools.find((t) => t.name === "send_to_bot")!;
    expect(sendTool.inputSchema.properties.formation?.description).toContain("relay");

    const callRes = (await mcp.handleJsonRpc(
      { botId: master.id, channelId: group.id, traceId: "tr_mcp_fmt", hopDepth: 0, issuedAt: Date.now() },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "send_to_bot",
          arguments: {
            target_bot_id: coderA.id,
            message: "用 relay 完成一步",
            formation: "relay",
            formation_step: 1,
            wait_reply: true,
          },
        },
      }
    )) as unknown as CallShape;
    expect(callRes.result.isError).toBeFalsy();
    const payload = JSON.parse(callRes.result.content[0]!.text) as Record<string, unknown>;
    expect(payload.formation_template).toBe("relay");

    // invalid enum rejected at handler layer
    const bad = (await mcp.handleJsonRpc(
      { botId: master.id, channelId: group.id, traceId: "tr_mcp_bad", hopDepth: 0, issuedAt: Date.now() },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "send_to_bot", arguments: { target_bot_id: coderA.id, message: "x", formation: "not-a-template" } },
      }
    )) as unknown as CallShape;
    expect(bad.result.isError).toBe(true);
  }, 60_000);

  it("cover enforces milestone review gates end-to-end and injects English instructions when agentLanguage=en-US", async () => {
    const { master, coderA, reviewer } = seedBots();
    const group = await projectGroup(master.id, [coderA.id, reviewer.id]);
    const replies = new Map<string, string>([["审查里程碑1", "verdict: passed\nOK"]]);
    const { prompts } = mockRuntime(replies);

    // Switch agentLanguage to en-US via settings API
    await fetch(`${daemon.baseUrl}/api/v1/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentLanguage: "en-US" }),
    });
    expect(daemon.collabEngine.currentAgentLanguage()).toBe("en-US");

    const ctx = { botId: master.id, channelId: group.id, traceId: "tr_fmt_cover", hopDepth: 0, issuedAt: Date.now() };
    const m1 = await daemon.collabEngine.sendToBot(ctx, {
      targetBotId: coderA.id,
      message: "里程碑1 实现",
      formation: "cover",
      formationStep: 1,
      waitReply: true,
      notifyOnComplete: false,
      timeoutSec: 30,
    });
    expect(m1.formation_status).toBe("reviewing");
    const fid = String(m1.formation_id);
    expect(prompts.some((p) => p.includes("[Formation: cover]") && p.includes("[Formation role]"))).toBe(true);

    // milestone 2 before milestone 1 passed -> 409 collab.formationMilestonePending
    await expect(
      daemon.collabEngine.sendToBot(ctx, {
        targetBotId: coderA.id,
        message: "里程碑2 实现",
        formationId: fid,
        formationStep: 2,
        waitReply: false,
        notifyOnComplete: false,
        timeoutSec: 20,
      })
    ).rejects.toMatchObject({ code: "collab.formationMilestonePending", statusCode: 409 });

    const rev1 = await daemon.collabEngine.sendToBot(ctx, {
      targetBotId: reviewer.id,
      message: "审查里程碑1",
      formationId: fid,
      formationRole: "reviewer",
      formationStep: 1,
      expectedWrite: false,
      waitReply: true,
      notifyOnComplete: false,
      timeoutSec: 30,
    });
    expect(["active", "merging"]).toContain(String(rev1.formation_status));

    const m2 = await daemon.collabEngine.sendToBot(ctx, {
      targetBotId: coderA.id,
      message: "里程碑2 实现",
      formationId: fid,
      formationStep: 2,
      waitReply: true,
      notifyOnComplete: false,
      timeoutSec: 30,
    });
    expect(m2.formation_id).toBe(fid);
  }, 60_000);
});
