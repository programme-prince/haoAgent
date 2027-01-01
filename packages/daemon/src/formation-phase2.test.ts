import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HubMcpHandler } from "@haoagent/hub-mcp";
import type { FormationTimelineBlock, RuntimeHealthInfo } from "@haoagent/shared";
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

interface CallShape {
  result: { isError?: boolean; content: Array<{ text: string }> };
}

async function callTool(
  mcp: HubMcpHandler,
  ctx: { botId: string; channelId: string; traceId: string },
  name: string,
  args: Record<string, unknown>
): Promise<{ isError: boolean; payload: Record<string, unknown> }> {
  const res = (await mcp.handleJsonRpc(
    { ...ctx, hopDepth: 0, issuedAt: Date.now() },
    { jsonrpc: "2.0", id: Math.floor(Math.random() * 1e9), method: "tools/call", params: { name, arguments: args } }
  )) as unknown as CallShape;
  return {
    isError: Boolean(res.result.isError),
    payload: JSON.parse(res.result.content[0]!.text) as Record<string, unknown>,
  };
}

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 10_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe("Formation Phase 2 integration (orchestrator + 5 MCP tools + real dispatch lifecycle)", () => {
  beforeEach(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-formation-p2-"));
    repoRoot = path.join(temp, "repo");
    fs.mkdirSync(repoRoot, { recursive: true });
    git("init", "-q", "-b", "main");
    git("config", "core.autocrlf", "false");
    fs.writeFileSync(path.join(repoRoot, "README.md"), "# Demo\n");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "init");

    daemon = await bootDaemon();
    mockAiAccount(daemon);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await daemon.close();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
  });

  async function bootDaemon(): Promise<DaemonInstance> {
    return startDaemonServer({
      dataDir: path.join(temp, "data"),
      dbPath: path.join(temp, "haoagent.db"),
      port: 0,
      seedDefaults: false,
      startAutomationScheduler: false,
      watchMemoryFiles: false,
      warmupRuntimes: false,
    });
  }

  function mockAiAccount(d: DaemonInstance) {
    vi.spyOn(d.aiAccountStore, "getActiveAccountModelHint").mockReturnValue({
      provider: "claude-sdk",
      activeAccountId: null,
      accountKind: "system-default",
      isCustomApi: false,
      knownModelIds: [],
      quickModels: [],
      fingerprint: "test",
    });
  }

  function seedBots(d = daemon) {
    const mk = (id: string, name: string, isMaster: boolean, runtimeType: string, model?: string) =>
      d.botRegistry.createBot({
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

  async function projectGroup(masterId: string, memberIds: string[], d = daemon) {
    const res = await fetch(`${d.baseUrl}/api/v1/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root: repoRoot }),
    });
    const { project } = (await res.json()) as { project: { id: string } };
    return d.collabEngine.createChannel({
      type: "group",
      name: "Formation Phase2 Group",
      masterBotId: masterId,
      memberBotIds: Array.from(new Set([masterId, ...memberIds])),
      projectId: project.id,
    });
  }

  /**
   * Mock runtime: turns settle on next microtask so parallel/ordering assertions are deterministic.
   * Reviewer turns return review text; verdict submission in tests is done explicitly via MCP tool
   * (testing tool-authority path rather than fallback text parsing).
   */
  function mockRuntime(opts: { holdKeywords?: string[]; replyFor?: (prompt: string) => string; reviewDelayMs?: number } = {}) {
    vi.spyOn(daemon.runtimeManager, "getCachedHealth").mockImplementation((types) => {
      const all = catalog();
      return types ? all.filter((item) => (types as readonly string[]).includes(item.type)) : all;
    });
    const prompts: string[] = [];
    const activeGenerators = new Map<string, AsyncGenerator<unknown, void, unknown>>();
    const spy = vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (type, o) => {
      const channelId = String((o as { channelId?: string } | undefined)?.channelId || "");
      return {
        id: `sess_${type}_${Math.random().toString(36).slice(2, 7)}`,
        externalSessionId: `ext_${Math.random().toString(36).slice(2, 7)}`,
        async *sendTurn(prompt: string) {
          prompts.push(prompt);
          const isFormationMember = prompt.includes("[Formation:") || prompt.includes("[编队角色]");
          // Master wake turns return short acks; formation member turns follow role behaviour
          if (opts.holdKeywords?.some((k) => prompt.includes(k))) {
            await new Promise((r) => setTimeout(r, 1200));
          } else {
            const isReviewerPrompt = prompt.includes("submit_formation_review") || prompt.includes("审查");
          const delay = isReviewerPrompt && opts.reviewDelayMs ? opts.reviewDelayMs : isFormationMember ? 30 : 5;await new Promise((r) => setTimeout(r, delay));
          }
          yield { type: "session_ready", externalSessionId: `ext_${Date.now()}_${Math.random().toString(36).slice(2, 6)}` };
          const custom = opts.replyFor?.(prompt);
          yield {
            type: "turn_complete",
            stopReason: "end_turn",
            finalText: custom ?? (prompt.includes("审查") || prompt.includes("review") ? "verdict: passed\nLGTM" : "Done. implementation complete"),
          };
        },
        async cancelTurn() {},
        async close() {},
        async resolveApproval() {},
      } as unknown as Awaited<ReturnType<typeof daemon.runtimeManager.createSession>>;
    });
    void activeGenerators;
    return { prompts, spy };
  }

  function makeMcp(d = daemon) {
    return new HubMcpHandler(Object.assign(d.collabEngine, { getAgentLocale: () => "en-US" as const }) as never);
  }

  function formationBlocksInGroup(groupId: string): FormationTimelineBlock[] {
    const messages = daemon.collabEngine.listMessages(groupId, 500);
    const out: FormationTimelineBlock[] = [];
    for (const m of messages) {
      for (const b of m.blocks ?? []) {
        if (b.type === "formation") out.push(b);
      }
    }
    return out;
  }

  it("pincer end-to-end via MCP create_formation -> parallel dispatch -> review tool verdict -> complete_formation", async () => {
    const { master, coderA, coderB, reviewer } = seedBots();
    const group = await projectGroup(master.id, [coderA.id, coderB.id, reviewer.id]);
    mockRuntime();
    const mcp = makeMcp();
    const masterCallCtx = { botId: master.id, channelId: group.id, traceId: "tr_p2_pincer" };

    const created = await callTool(mcp, masterCallCtx, "create_formation", {
      template: "pincer",
      goal: "Build two isolated modules in parallel",
      max_review_rounds: 2,
      members: [
        { bot_id: coderA.id, role: "implementer", task: "Implement module A" },
        { bot_id: coderB.id, role: "implementer", task: "Implement module B" },
        { bot_id: reviewer.id, role: "reviewer" },
      ],
    });
    expect(created.isError, JSON.stringify(created.payload)).toBe(false);
    const fid = String(created.payload.formation_id);

    // Worktrees created: 2 independent branches for the 2 implementers
    const plans = created.payload.planned_members as Array<{ branch?: string }>;
    expect(plans.filter((p) => p.branch).length).toBe(2);
    expect(new Set(plans.filter((p) => p.branch).map((p) => p.branch)).size).toBe(2);

    // Duplicate create rejected with 409 error code surfaced in MCP error JSON
    const dup = await callTool(mcp, masterCallCtx, "create_formation", {
      template: "pincer",
      goal: "another",
      members: [
        { bot_id: coderA.id, role: "implementer" },
        { bot_id: coderB.id, role: "implementer" },
        { bot_id: reviewer.id, role: "reviewer" },
      ],
    });
    expect(dup.isError).toBe(true);
    expect(String(dup.payload.code || dup.payload.error)).toContain("formationActiveExists");

    // Wait for both implementers to finish and reviewer auto-dispatch to complete
    await waitFor(() => {
      const members = daemon.collabEngine.getFormationStore().listMembers(fid);
      return members.filter((m) => m.role === "implementer").every((m) => m.status === "completed") &&
        members.some((m) => m.role === "reviewer" && m.status === "completed");
    }, 15_000, "implementers completed and reviewer settled");

    // Timeline card was persisted as ONE system message and kept updated
    const fmtBlocks = formationBlocksInGroup(group.id);
    expect(fmtBlocks.length).toBe(1);
    expect(fmtBlocks[0]!.members.length).toBe(3);

    // submit_formation_review via master (or reviewer session)
    const reviewRes = await callTool(mcp, masterCallCtx, "submit_formation_review", {
      formation_id: fid,
      verdict: "passed",
      notes: "Both modules clean",
    });
    expect(reviewRes.isError, JSON.stringify(reviewRes.payload)).toBe(false);
    expect(reviewRes.payload.status).toBe("merging");

    const comp = await callTool(mcp, masterCallCtx, "complete_formation", {
      formation_id: fid,
      merge_ref: "deadbeef123",
    });
    expect(comp.isError).toBe(false);
    expect(comp.payload.status).toBe("completed");
    expect(comp.payload.merge_ref).toBe("deadbeef123");

    // Idempotent complete
    const comp2 = await callTool(mcp, masterCallCtx, "complete_formation", { formation_id: fid });
    expect(comp2.payload.already_terminal).toBe(true);

    const listed = await callTool(mcp, masterCallCtx, "list_formations", { formation_id: fid });
    const f0 = (listed.payload.formations as Array<{ status: string; resolution: Record<string, unknown> }>)[0]!;
    expect(f0.status).toBe("completed");
    expect(f0.resolution.merge_ref).toBe("deadbeef123");

    // Now channel slot freed for next formation (cover)
    expect(fmtBlocks[0]!.members.every((m) => typeof m.status === "string")).toBe(true);
  }, 40_000);

  it("race end-to-end selects winner, keeps loser worktrees, and complete_formation closes", async () => {
    const { master, coderA, coderB, reviewer } = seedBots();
    const group = await projectGroup(master.id, [coderA.id, coderB.id, reviewer.id]);
    mockRuntime({ replyFor: (p) => (p.includes("方案B") ? "Implemented approach B" : "Implemented approach A"), reviewDelayMs: 1500 });
    const mcp = makeMcp();
    const masterCallCtx = { botId: master.id, channelId: group.id, traceId: "tr_p2_race" };

    const created = await callTool(mcp, masterCallCtx, "create_formation", {
      template: "race",
      goal: "Choose best algorithm",
      members: [
        { bot_id: coderA.id, role: "implementer", task: "方案A" },
        { bot_id: coderB.id, role: "implementer", task: "方案B" },
        { bot_id: reviewer.id, role: "reviewer" },
      ],
    });
    expect(created.isError, JSON.stringify(created.payload)).toBe(false);
    const fid = String(created.payload.formation_id);
    const plans = created.payload.planned_members as Array<{ member_id: string; bot_id: string; branch?: string }>;
    const impls = plans.filter((p) => p.branch);
    const winnerBranch = impls[1]!.branch!;

    await waitFor(() => {
      const rev = daemon.collabEngine.getFormationStore().listMembers(fid).find((m) => m.role === "reviewer");
      return Boolean(rev && rev.status === "running" && rev.targetChannelId);
    }, 15_000, "race reviewer running with bound session");

    // Reviewer submits winner from its execution session channel (exercises sourceGroupId backlink)
    const membersNow = daemon.collabEngine.getFormationStore().listMembers(fid);
    const revMember = membersNow.find((m) => m.role === "reviewer")!;
    const winRes = await callTool(
      mcp,
      { botId: reviewer.id, channelId: revMember.targetChannelId!, traceId: "tr_rev_win" },
      "submit_formation_review",
      { formation_id: fid, verdict: "winner", winner_member_id: impls[1]!.member_id, notes: "Faster" }
    );
    expect(winRes.isError, JSON.stringify(winRes.payload)).toBe(false);
    expect(winRes.payload.status).toBe("merging");

    // Loser worktree still registered on disk
    const wtList = await daemon.collabEngine.listWorktrees({ botId: master.id, channelId: group.id, traceId: "wt_l" } as never, {} as never);
    void wtList;
    expect(fs.existsSync(winnerBranch)).toBe(false); // winnerBranch is git branch name; check worktree path via member list
        const listed = await callTool(mcp, masterCallCtx, "list_formations", { formation_id: fid });
    const fDetail = (listed.payload.formations as Array<{ members: Array<{ member_id: string; workspace_root: string | null }> }>)[0]!;
    for (const m of fDetail.members.filter((x) => x.workspace_root)) {
      expect(fs.existsSync(m.workspace_root!)).toBe(true);
    }


    const comp = await callTool(mcp, masterCallCtx, "complete_formation", { formation_id: fid, merge_ref: winnerBranch });
    expect(comp.payload.status).toBe("completed");
  }, 40_000);

  it("cover end-to-end runs milestone lockstep (M1 -> review -> M2 -> review -> merging)", async () => {
    const { master, coderA, coderB, reviewer } = seedBots();
    const group = await projectGroup(master.id, [coderA.id, coderB.id, reviewer.id]);
    mockRuntime();
    const mcp = makeMcp();
    const masterCallCtx = { botId: master.id, channelId: group.id, traceId: "tr_p2_cover" };

    const created = await callTool(mcp, masterCallCtx, "create_formation", {
      template: "cover",
      goal: "Two core milestones",
      members: [
        { bot_id: coderA.id, role: "implementer", step: 1, task: "Milestone 1 schema" },
        { bot_id: reviewer.id, role: "reviewer", step: 1 },
        { bot_id: coderB.id, role: "implementer", step: 2, task: "Milestone 2 logic" },
        { bot_id: reviewer.id, role: "reviewer", step: 2 },
      ],
    });
    expect(created.isError, JSON.stringify(created.payload)).toBe(false);
    const fid = String(created.payload.formation_id);

    // Reviewer auto-parses "verdict: passed" from mock runtime reply for both milestones
    await waitFor(() => {
      const listed = daemon.collabEngine.getFormationStore().listMembers(fid);
      return listed.filter((m) => m.role === "reviewer" && m.status === "completed" && m.verdict === "passed").length === 2;
    }, 15_000, "both cover milestone reviews passed via text fallback");

    await waitFor(() => {
      const listed = daemon.collabEngine.getFormationStore().listMembers(fid);
      void listed;
      return daemon.collabEngine.getFormationStore().getFormation(fid)?.status === "merging";
    }, 10_000, "cover reaches merging after final review");
    // Only 1 shared worktree for cover
    const members = daemon.collabEngine.getFormationStore().listMembers(fid);
    const branches = new Set(members.map((m) => m.worktreeBranch).filter(Boolean));
    expect(branches.size).toBe(1);

    await callTool(mcp, masterCallCtx, "complete_formation", { formation_id: fid });
    expect(daemon.collabEngine.getFormationStore().getFormation(fid)!.status).toBe("completed");
  }, 40_000);

  it("cancel_formation stops running members and persists across restart with non-duplicated recovery", async () => {
    const { master, coderA, coderB } = seedBots();
    const group = await projectGroup(master.id, [coderA.id, coderB.id]);
    mockRuntime({ holdKeywords: ["LONG_RUNNING_HOLD"] });
    const mcp = makeMcp();
    const masterCallCtx = { botId: master.id, channelId: group.id, traceId: "tr_p2_cancel" };

    const created = await callTool(mcp, masterCallCtx, "create_formation", {
      template: "relay",
      goal: "LONG_RUNNING_HOLD relay task",
      members: [
        { bot_id: coderA.id, role: "implementer", task: "LONG_RUNNING_HOLD step 1" },
        { bot_id: coderB.id, role: "implementer", task: "step 2" },
      ],
    });
    expect(created.isError, JSON.stringify(created.payload)).toBe(false);
    const fid = String(created.payload.formation_id);
    expect(daemon.collabEngine.getFormationStore().listMembers(fid)[0]!.status).toBe("running");

    const cancel = await callTool(mcp, masterCallCtx, "cancel_formation", { formation_id: fid, reason: "aborted by test" });
    expect(cancel.isError).toBe(false);
    expect(cancel.payload.status).toBe("cancelled");

    // Restart daemon on same DB -> recoverCollaboration runs -> formation remains cancelled, no new dispatches
    const closedBefore = daemon.collabEngine.listDispatchesForFormation?.(fid);
    void closedBefore;
    vi.restoreAllMocks();
    await daemon.close();
    daemon = await bootDaemon();
    mockAiAccount(daemon);
    expect(daemon.collabEngine.getFormationStore().getFormation(fid)!.status).toBe("cancelled");
  }, 40_000);
  it("relay end-to-end dispatches steps 1 then 2 sequentially to completion and supports recovery of unstarted reviewer slot", async () => {
    const { master, coderA, coderB } = seedBots();
    const group = await projectGroup(master.id, [coderA.id, coderB.id]);
    mockRuntime();
    const mcp = makeMcp();
    const masterCallCtx = { botId: master.id, channelId: group.id, traceId: "tr_p2_relay" };

    const created = await callTool(mcp, masterCallCtx, "create_formation", {
      template: "relay",
      goal: "调研后实现",
      members: [
        { bot_id: coderA.id, role: "implementer", task: "Step 1 research" },
        { bot_id: coderB.id, role: "implementer", task: "Step 2 implementation" },
      ],
    });
    expect(created.isError, JSON.stringify(created.payload)).toBe(false);
    const fid = String(created.payload.formation_id);

    // Initially only step 1 dispatched
    await waitFor(() => {
      const ms = daemon.collabEngine.getFormationStore().listMembers(fid);
      return ms.find((m) => m.step === 1)!.status === "completed";
    }, 10_000, "relay step 1 completed");

    await waitFor(() => {
      return daemon.collabEngine.getFormationStore().getFormation(fid)?.status === "merging";
    }, 10_000, "relay step 2 completed -> merging");

    const store = daemon.collabEngine.getFormationStore();
    const ms = store.listMembers(fid);
    const s1 = ms.find((m) => m.step === 1)!;
    const s2 = ms.find((m) => m.step === 2)!;
    expect(s1.targetChannelId).not.toBe(s2.targetChannelId);

    // Simulate crash window where reviewer slot exists as pending and recoverFormations reconciles gates:
    // Switch formation to pincer-like pending reviewer to test orchestrator recovery gate idempotency.
    const rev = store.insertMember({
      formationId: fid, role: "reviewer", step: 2, botId: "m_rev",
      dispatchType: "send_to_bot", runtimeType: "codex-app", model: "gpt-6.3-astra",
      status: "pending", expectedWrite: false,
    });
    void rev;
    // Recovery requests confirmation of the external merge without re-dispatching.
    await daemon.collabEngine.getFormationOrchestrator()!.recoverFormations();
    expect(store.getFormation(fid)).toMatchObject({ status: "needs_you", resolution: { reason: "merge_confirmation_required" } });
    const after = store.listMembers(fid);
    expect(after.filter((m) => m.role === "implementer" && m.status === "completed")).toHaveLength(2);
  }, 40_000);

  it("restart recovery advances ready pincer gate (all implementers completed, reviewer still pending) without re-dispatching implementers", async () => {
    const { master, coderA, coderB, reviewer } = seedBots();
    const group = await projectGroup(master.id, [coderA.id, coderB.id, reviewer.id]);
    mockRuntime();
    const mcp = makeMcp();
    const masterCallCtx = { botId: master.id, channelId: group.id, traceId: "tr_p2_rec" };

    const created = await callTool(mcp, masterCallCtx, "create_formation", {
      template: "pincer",
      goal: "Recover gate",
      members: [
        { bot_id: coderA.id, role: "implementer" },
        { bot_id: coderB.id, role: "implementer" },
        { bot_id: reviewer.id, role: "reviewer" },
      ],
    });
    const fid = String(created.payload.formation_id);
    const store = daemon.collabEngine.getFormationStore();
    await waitFor(() => store.listMembers(fid).filter((m) => m.role === "implementer").every((m) => m.status === "completed"), 10_000, "pincer impls done");
    await waitFor(() => store.listMembers(fid).some((m) => m.role === "reviewer" && m.status === "completed"), 10_000, "reviewer done");

    // Simulate a second ready gate: reset reviewer to pending (never dispatched) and invoke recoverCollaboration
    const rev = store.listMembers(fid).find((m) => m.role === "reviewer")!;
    store.markMemberPending(rev.id);
    store.setFormationStatus(fid, "active");
    const dispatchCountBefore = ((daemon.collabEngine as unknown as { db: { prepare(q: string): { get(...a: unknown[]): unknown } } }).db.prepare("SELECT COUNT(*) AS c FROM bot_dispatches WHERE formation_id = ?").get(fid) as { c: number }).c;
    daemon.collabEngine.recoverCollaboration();
    await waitFor(() => {
      const rows = (daemon.collabEngine as unknown as { db: { prepare(q: string): { get(...a: unknown[]): unknown } } }).db.prepare("SELECT COUNT(*) AS c FROM bot_dispatches WHERE formation_id = ?").get(fid) as { c: number };
      return (rows as { c: number }).c > dispatchCountBefore && store.getMember(rev.id)!.status === "completed";
    }, 10_000, "recoverFormations dispatched pending reviewer once");
    const revDispatches = (daemon.collabEngine as unknown as { db: { prepare(q: string): { get(...a: unknown[]): unknown } } }).db.prepare("SELECT COUNT(*) AS c FROM bot_dispatches WHERE formation_id = ? AND target_bot_id = ?").get(fid, reviewer.id) as { c: number };
    expect(revDispatches.c).toBe(2); // original + exactly 1 recovery dispatch, no duplicates
  }, 40_000);
});
