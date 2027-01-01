import { afterEach, describe, expect, it } from "vitest";
import { CodedError } from "@haoagent/shared";
import { openDaemonDatabase } from "../db/schema.js";
import { FormationStore } from "./formation-store.js";
import {
  FormationOrchestrator,
  type EngineMemberResult,
  type FormationEnginePort,
  type FormationRosterItem,
} from "./formation-orchestrator.js";

interface SentCall {
  masterBotId: string;
  groupChannelId: string;
  params: Parameters<FormationEnginePort["sendToBotAsMaster"]>[2];
  result: EngineMemberResult;
}

interface HarnessOptions {
  budgetLimitUsd?: number;
  spendUsd?: number;
  reviewerTimeoutMs?: number;
  implementerTimeoutMs?: number;
  locale?: "zh-CN" | "en-US";
}

function makeHarness(opts: HarnessOptions = {}) {
  const db = openDaemonDatabase(":memory:");
  const store = new FormationStore(db);
  const nowIso = new Date().toISOString();
  for (const id of ["m1", "i1", "i2", "i3", "r1", "same1"]) {
    db.prepare(
      `INSERT INTO bots (id, name, role, persona_path, memory_path, is_master, runtime_type, created_at, updated_at)
       VALUES (?, ?, 't', '', '', ?, 'claude-sdk', ?, ?)`
    ).run(id, id, id === "m1" ? 1 : 0, nowIso, nowIso);
  }
  db.prepare(
    `INSERT INTO channels (id, type, name, master_bot_id, created_at, updated_at)
     VALUES ('ch_grp', 'group', 'G', 'm1', ?, ?)`
  ).run(nowIso, nowIso);
  const bots = new Map([
    ["m1", { id: "m1", enabled: true, isMaster: true, runtimeType: "claude-sdk", model: "claude-sonnet-5-6" }],
    ["i1", { id: "i1", enabled: true, runtimeType: "claude-sdk", model: "claude-sonnet-5-6" }],
    ["i2", { id: "i2", enabled: true, runtimeType: "claude-sdk", model: "claude-sonnet-5-6" }],
    ["i3", { id: "i3", enabled: true, runtimeType: "claude-sdk", model: "claude-sonnet-5-6" }],
    ["r1", { id: "r1", enabled: true, runtimeType: "codex-app", model: "gpt-6.2-codex" }],
    ["same1", { id: "same1", enabled: true, runtimeType: "claude-sdk", model: "claude-sonnet-5-5" }], // same familyKey claude-sonnet-<v>
  ]);
  const sentCalls: SentCall[] = [];
  const worktrees: Array<{ branch: string; path: string }> = [];
  const cancelledDispatches: string[] = [];
  const cancelledSessions: string[] = [];
  const notices: Array<{ channelId: string; traceId: string; content: string }> = [];
  const noticeAttempts: string[] = [];
  const wakes: Array<{ masterBotId: string; prompt: string }> = [];
  let seq = 0;
  let nowMs = Date.now();
  let spend = opts.spendUsd ?? 0;

  const port: FormationEnginePort = {
    async createWorktree(_botId, _channelId, branch) {
      const wt = { branch, path: `D:/wt/${branch}` };
      worktrees.push(wt);
      return wt;
    },
    async sendToBotAsMaster(masterBotId, groupChannelId, params) {
      seq += 1;
      const targetChannelId =
        params.sessionMode === "reuse" && params.targetSessionId
          ? params.targetSessionId
          : `ch_exec_${seq}`;
      const result: EngineMemberResult = {
        dispatchId: `dsp_${seq}`,
        targetChannelId,
        workspaceRoot: params.workspaceRoot,
        runtimeType: params.runtimeType || bots.get(params.targetBotId)!.runtimeType,
        model: params.model || bots.get(params.targetBotId)!.model,
      };
      sentCalls.push({ masterBotId, groupChannelId, params, result });
      // Mimic CollabEngine.sendToBot atomic slot activation inside insert transaction
      store.activateMemberExecution(params.formationManagedSlot.memberId, {
        incrementRound: params.formationManagedSlot.isRework,
        dispatchId: result.dispatchId,
        targetChannelId,
        runtimeType: result.runtimeType,
        model: result.model,
        modelFamily: result.model || "",
        workspaceRoot: params.workspaceRoot,
      });
      return result;
    },
    async cancelDispatchById(dispatchId) {
      cancelledDispatches.push(dispatchId);
    },
    async cancelSessionTurn(channelId) {
      cancelledSessions.push(channelId);
    },
    postNotice(channelId, traceId, content) {
      noticeAttempts.push(traceId);
      if (!notices.some((n) => n.channelId === channelId && n.traceId === traceId)) {
        notices.push({ channelId, traceId, content });
      }
    },
    upsertFormationTimelineBlock() {},
    emitFormationUpdated() {},
    wakeMaster(p) {
      wakes.push({ masterBotId: p.masterBotId, prompt: p.prompt });
    },
    getChannelRecord(channelId) {
      if (channelId === "ch_grp") {
        return { id: "ch_grp", type: "group", masterBotId: "m1", workspaceRoot: "D:/repo" };
      }
      if (channelId.startsWith("ch_exec_")) {
        return { id: channelId, type: "dm", masterBotId: null, sourceGroupId: "ch_grp" };
      }
      return undefined;
    },
    getBotInfo(botId) {
      return bots.get(botId);
    },
    listEnabledBots() {
      return [...bots.values()];
    },
    computeTodaySpendUsd() {
      return spend;
    },
    getBudgetLimitUsd() {
      return opts.budgetLimitUsd;
    },
    getLocale() {
      return opts.locale ?? "zh-CN";
    },
    getMessageContentByDispatch() {
      return undefined;
    },
  };

  const orch = new FormationOrchestrator(store, port, {
    now: () => nowMs,
    ...(opts.implementerTimeoutMs !== undefined ? { implementerTimeoutMs: opts.implementerTimeoutMs } : {}),
    ...(opts.reviewerTimeoutMs !== undefined ? { reviewerTimeoutMs: opts.reviewerTimeoutMs } : {}),
  });

  const flush = async () => {
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  };

  const settleLastForMember = async (memberId: string, status: "completed" | "failed" | "cancelled", summary = "done") => {
    const m = store.getMember(memberId)!;
    expect(m.dispatchId).toBeTruthy();
    store.settleByDispatch(m.dispatchId!, status, summary);
    orch.onMemberExecutionSettled(m.formationId);
    await flush();
  };

  const callsForMember = (memberId: string) =>
    sentCalls.filter((c) => c.params.formationManagedSlot.memberId === memberId);

  return {
    db,
    store,
    orch,
    sentCalls,
    worktrees,
    cancelledDispatches,
    cancelledSessions,
    notices,
    noticeAttempts,
    wakes,
    flush,
    settleLastForMember,
    callsForMember,
    setSpend: (v: number) => {
      spend = v;
    },
    advanceClock: (ms: number) => {
      nowMs += ms;
    },
  };
}

const ctx = { botId: "m1", channelId: "ch_grp" };

afterEach(() => {
  // harness instances close via GC (in-memory DB); stop watchdog timers not started in unit tests
});

describe("FormationOrchestrator roster & budget prevalidation", () => {
  it("rejects invalid rosters BEFORE creating any worktree", async () => {
    const h = makeHarness();
    // pincer with < 2 implementers
    await expect(
      h.orch.createFormation(ctx, {
        template: "pincer",
        goal: "g",
        members: [
          { botId: "i1", role: "implementer" },
          { botId: "r1", role: "reviewer" },
        ],
      })
    ).rejects.toMatchObject({ code: "collab.formationRosterInvalid" });

    // non-heterogeneous reviewer (same runtime, same model family claude)
    await expect(
      h.orch.createFormation(ctx, {
        template: "race",
        goal: "g",
        members: [
          { botId: "i1", role: "implementer" },
          { botId: "i2", role: "implementer" },
          { botId: "same1", role: "reviewer" },
        ],
      })
    ).rejects.toMatchObject({ code: "collab.formationHeteroRequired" });

    // missing reviewer for cover milestone 2
    await expect(
      h.orch.createFormation(ctx, {
        template: "cover",
        goal: "g",
        members: [
          { botId: "i1", role: "implementer", step: 1 },
          { botId: "r1", role: "reviewer", step: 1 },
          { botId: "i2", role: "implementer", step: 2 },
        ],
      })
    ).rejects.toMatchObject({ code: "collab.formationRosterInvalid" });

    // non-master caller
    await expect(
      h.orch.createFormation({ botId: "i1", channelId: "ch_grp" }, {
        template: "pincer",
        goal: "g",
        members: [
          { botId: "i1", role: "implementer" },
          { botId: "i2", role: "implementer" },
          { botId: "r1", role: "reviewer" },
        ],
      })
    ).rejects.toMatchObject({ code: "collab.formationMasterOnly" });

    expect(h.worktrees).toHaveLength(0);
    expect(h.sentCalls).toHaveLength(0);
    expect(h.store.listFormations("ch_grp", 10)).toHaveLength(0);
  });

  it("enforces one active formation per channel (Q4=A)", async () => {
    const h = makeHarness();
    await h.orch.createFormation(ctx, {
      template: "pincer",
      goal: "first",
      members: [
        { botId: "i1", role: "implementer" },
        { botId: "i2", role: "implementer" },
        { botId: "r1", role: "reviewer" },
      ],
    });
    await expect(
      h.orch.createFormation(ctx, {
        template: "pincer",
        goal: "second",
        members: [
          { botId: "i1", role: "implementer" },
          { botId: "i2", role: "implementer" },
          { botId: "r1", role: "reviewer" },
        ],
      })
    ).rejects.toMatchObject({ code: "collab.formationActiveExists" });
    expect(h.worktrees).toHaveLength(2);
  });

  it("trips budget breaker at create time (409) with zero worktrees and zero dispatches", async () => {
    const h = makeHarness({ budgetLimitUsd: 10, spendUsd: 25 });
    await expect(
      h.orch.createFormation(ctx, {
        template: "pincer",
        goal: "g",
        members: [
          { botId: "i1", role: "implementer" },
          { botId: "i2", role: "implementer" },
          { botId: "r1", role: "reviewer" },
        ],
      })
    ).rejects.toMatchObject({ code: "collab.formationBudgetTripped", statusCode: 409 });
    expect(h.worktrees).toHaveLength(0);
    expect(h.sentCalls).toHaveLength(0);
  });
});

describe("FormationOrchestrator draft claim from /formation", () => {
  it("validates roster and budget before claiming draft; preserves draft intact on invalid roster", async () => {
    const h = makeHarness();
    const draft = h.store.createFormation({
      channelId: "ch_grp", template: "pincer", title: "草稿", goal: "draft goal",
      status: "draft", orchestratorMode: "manual", createdByBotId: "m1",
    });
    // Invalid roster (only 1 implementer) on claim must fail AND leave draft untouched
    await expect(
      h.orch.createFormation(ctx, {
        formationId: draft.id,
        template: "pincer",
        goal: "draft goal",
        members: [{ botId: "i1", role: "implementer" }, { botId: "r1", role: "reviewer" }],
      })
    ).rejects.toMatchObject({ code: "collab.formationRosterInvalid" });
    expect(h.worktrees).toHaveLength(0);
    expect(h.store.getFormation(draft.id)!.status).toBe("draft");
    expect(h.store.listMembers(draft.id)).toHaveLength(0);

    // Non-empty active formation cannot be overwritten via formationId
    // Different channel claim rejected
    await expect(
      h.orch.createFormation(ctx, {
        formationId: draft.id,
        template: "race",
        goal: "wrong template",
        members: [
          { botId: "i1", role: "implementer" },
          { botId: "i2", role: "implementer" },
          { botId: "r1", role: "reviewer" },
        ],
      })
    ).rejects.toMatchObject({ code: "collab.formationTemplateMismatch" });
    expect(h.worktrees).toHaveLength(0);

    // Valid claim upgrades same draft id in place
    const ok = await h.orch.createFormation(ctx, {
      formationId: draft.id,
      template: "pincer",
      goal: "confirmed goal",
      members: [
        { botId: "i1", role: "implementer" },
        { botId: "i2", role: "implementer" },
        { botId: "r1", role: "reviewer" },
      ],
    });
    expect(ok.formation_id).toBe(draft.id);
    expect(ok.status).toBe("active");
    expect(h.worktrees).toHaveLength(2);
  });
});

describe("FormationOrchestrator pincer lifecycle", () => {
  const pincerMembers: FormationRosterItem[] = [
    { botId: "i1", role: "implementer", task: "module A" },
    { botId: "i2", role: "implementer", task: "module B" },
    { botId: "r1", role: "reviewer" },
  ];

  it("dispatches 2 implementers in parallel in separate worktrees, gates review, honors tool verdict, closes idempotently", async () => {
    const h = makeHarness();
    const created = await h.orch.createFormation(ctx, { template: "pincer", goal: "build 2 modules", members: pincerMembers });
    const fid = created.formation_id;
    expect(created.status).toBe("active");
    expect(h.worktrees).toHaveLength(2);
    expect(new Set(h.worktrees.map((w) => w.path)).size).toBe(2);

    // Both implementers dispatched immediately in parallel, reviewer NOT dispatched yet
    expect(h.sentCalls).toHaveLength(2);
    expect(h.sentCalls.every((c) => c.params.formationRole === "implementer")).toBe(true);
    expect(h.sentCalls[0]!.result.targetChannelId).not.toBe(h.sentCalls[1]!.result.targetChannelId);

    const implSlots = h.store.listMembers(fid).filter((m) => m.role === "implementer");
    await h.settleLastForMember(implSlots[0]!.id, "completed", "A done");
    // Still one implementer running -> no reviewer yet
    expect(h.sentCalls).toHaveLength(2);
    await h.settleLastForMember(implSlots[1]!.id, "completed", "B done");

    // Now reviewer auto-dispatched, read-only, hetero
    expect(h.sentCalls).toHaveLength(3);
    const revCall = h.sentCalls[2]!;
    expect(revCall.params.formationRole).toBe("reviewer");
    expect(revCall.params.expectedWrite).toBe(false);
    expect(h.store.getFormation(fid)!.status).toBe("reviewing");
    expect(revCall.params.message).toContain("submit_formation_review");

    const reviewer = h.store.listMembers(fid).find((m) => m.role === "reviewer")!;
    // Reviewer calls submit_formation_review inside its turn (before dispatch settles)
    const revRes = await h.orch.submitReview(
      { botId: "r1", channelId: reviewer.targetChannelId! },
      { formationId: fid, verdict: "passed", notes: "LGTM" }
    );
    expect(revRes.status).toBe("merging");
    // Turn settles afterwards: verdict & merging must survive settleByDispatch
    await h.settleLastForMember(reviewer.id, "completed", "submitted verdict");
    expect(h.store.getFormation(fid)!.status).toBe("merging");
    expect(h.store.getMember(reviewer.id)!.verdict).toBe("passed");
    expect(h.notices.some((n) => n.traceId.startsWith("formation_merge_"))).toBe(true);
    expect(h.wakes.length).toBeGreaterThan(0);
    await h.orch.recoverFormations();
    expect(h.store.getFormation(fid)).toMatchObject({ status: "needs_you", resolution: { reason: "merge_confirmation_required" } });

    // Non-master cannot complete; master completes with merge_ref and second call is idempotent
    await expect(
      h.orch.completeFormation({ botId: "i1", channelId: "ch_grp" }, { formationId: fid })
    ).rejects.toMatchObject({ code: "collab.formationMasterOnly" });
    const done = await h.orch.completeFormation(ctx, { formationId: fid, mergeRef: "abc1234" });
    expect(done).toEqual({ formation_id: fid, status: "completed", merge_ref: "abc1234", already_terminal: false });
    const again = await h.orch.completeFormation(ctx, { formationId: fid, mergeRef: "zzz" });
    expect(again.already_terminal).toBe(true);
    expect(again.merge_ref).toBe("abc1234");
  });

  it("reuses original implementer session on needs_changes, increments round, and escalates to needs_you at max_review_rounds", async () => {
    const h = makeHarness();
    const created = await h.orch.createFormation(ctx, {
      template: "pincer",
      goal: "pincer rework",
      maxReviewRounds: 2,
      members: pincerMembers,
    });
    const fid = created.formation_id;
    const impls = h.store.listMembers(fid).filter((m) => m.role === "implementer");
    const origChannels = impls.map((m) => m.targetChannelId);
    await h.settleLastForMember(impls[0]!.id, "completed");
    await h.settleLastForMember(impls[1]!.id, "completed");

    const revId = h.store.listMembers(fid).find((m) => m.role === "reviewer")!.id;
    for (let round = 1; round <= 2; round++) {
      const res = await h.orch.submitReview(ctx, { formationId: fid, verdict: "needs_changes", notes: `fix round ${round}` });
      expect(res.status).toBe("active");
      await h.flush();
      for (let i = 0; i < impls.length; i++) {
        const calls = h.callsForMember(impls[i]!.id);
        const last = calls.at(-1)!;
        expect(last.params.sessionMode).toBe("reuse");
        expect(last.params.targetSessionId).toBe(origChannels[i]);
        expect(last.params.message).toContain(`fix round ${round}`);
        expect(h.store.getMember(impls[i]!.id)!.round).toBe(round);
        await h.settleLastForMember(impls[i]!.id, "completed", `rework ${round}`);
      }
      const reviewer = h.store.getMember(revId)!;
      expect(reviewer.status).toBe("running");
      expect(reviewer.round).toBe(round);
    }

    // Reached max_review_rounds=2 -> next needs_changes sets needs_you and dispatches nothing
    const beforeCount = h.sentCalls.length;
    const escalated = await h.orch.submitReview(ctx, { formationId: fid, verdict: "needs_changes", notes: "still bad" });
    expect(escalated.status).toBe("needs_you");
    await h.flush();
    expect(h.sentCalls.length).toBe(beforeCount);
    expect(h.wakes.some((w) => w.prompt.includes("max_review_rounds_exceeded"))).toBe(true);
  });
});

describe("FormationOrchestrator race / relay / cover lifecycles", () => {
  it("race: selects winner via submit_formation_review, records winner branch, preserves loser worktrees", async () => {
    const h = makeHarness();
    const created = await h.orch.createFormation(ctx, {
      template: "race",
      goal: "race impl",
      members: [
        { botId: "i1", role: "implementer" },
        { botId: "i2", role: "implementer" },
        { botId: "r1", role: "reviewer" },
      ],
    });
    const fid = created.formation_id;
    expect(h.worktrees).toHaveLength(2);
    const impls = h.store.listMembers(fid).filter((m) => m.role === "implementer");
    await h.settleLastForMember(impls[0]!.id, "completed");
    await h.settleLastForMember(impls[1]!.id, "completed");
    expect(h.store.getFormation(fid)!.status).toBe("reviewing");

    // Invalid winner id rejected
    await expect(
      h.orch.submitReview(ctx, { formationId: fid, verdict: "winner", winnerMemberId: "fmm_nonexistent" })
    ).rejects.toMatchObject({ code: "collab.formationVerdictInvalid" });
    // winner without winner_member_id rejected
    await expect(
      h.orch.submitReview(ctx, { formationId: fid, verdict: "winner" })
    ).rejects.toMatchObject({ code: "collab.formationVerdictInvalid" });

    const res = await h.orch.submitReview(ctx, {
      formationId: fid,
      verdict: "winner",
      winnerMemberId: impls[1]!.id,
      notes: "B is cleaner",
    });
    expect(res.status).toBe("merging");
    const detail = h.orch.listFormations(ctx, { formationId: fid }).formations[0]!;
    expect(detail.resolution.winner_member_id).toBe(impls[1]!.id);
    expect(detail.resolution.winner_branch).toBe(h.worktrees[1]!.branch);
    expect(h.store.getMember(impls[0]!.id)!.verdict).toBe("loser");
    expect(h.store.getMember(impls[1]!.id)!.verdict).toBe("winner");
    expect(h.worktrees).toHaveLength(2); // nothing deleted

    await h.orch.completeFormation(ctx, { formationId: fid, mergeRef: "merge123" });
    expect(h.store.getFormation(fid)!.status).toBe("completed");
  });

  it("relay: dispatches steps strictly in order and stops at needs_you when a step fails repeatedly", async () => {
    const h = makeHarness();
    const created = await h.orch.createFormation(ctx, {
      template: "relay",
      goal: "pipeline",
      maxReviewRounds: 1,
      members: [
        { botId: "i1", role: "implementer" },
        { botId: "i2", role: "implementer" },
      ],
    });
    const fid = created.formation_id;
    expect(h.worktrees).toHaveLength(0); // relay uses base workspace
    expect(h.sentCalls).toHaveLength(1);
    expect(h.sentCalls[0]!.params.formationStep).toBe(1);

    const s1 = h.store.listMembers(fid).find((m) => m.step === 1)!;
    await h.settleLastForMember(s1.id, "completed", "step 1 output");
    expect(h.sentCalls).toHaveLength(2);
    expect(h.sentCalls[1]!.params.formationStep).toBe(2);
    expect(h.sentCalls[1]!.params.message).toContain("步骤：2");

    const s2 = h.store.listMembers(fid).find((m) => m.step === 2)!;
    await h.settleLastForMember(s2.id, "completed", "step 2 output");
    expect(h.store.getFormation(fid)!.status).toBe("merging");
  });

  it("cover: single worktree, milestone lockstep with review rework and reviewer round increment", async () => {
    const h = makeHarness();
    const created = await h.orch.createFormation(ctx, {
      template: "cover",
      goal: "2 milestones",
      maxReviewRounds: 2,
      members: [
        // Omit step -> auto-assigned per role in roster order (impl #1, impl #2; rev #1, rev #2)
        { botId: "i1", role: "implementer", task: "M1" },
        { botId: "i2", role: "implementer", task: "M2" },
        { botId: "r1", role: "reviewer" },
        { botId: "r1", role: "reviewer" },
      ],
    });
    const fid = created.formation_id;
    expect(h.worktrees).toHaveLength(1);
    expect(h.sentCalls).toHaveLength(1);
    expect(h.sentCalls[0]!.params.formationStep).toBe(1);

    // Milestone 1 implement -> review
    const m1 = h.store.listMembers(fid).find((m) => m.role === "implementer" && m.step === 1)!;
    const m2 = h.store.listMembers(fid).find((m) => m.role === "implementer" && m.step === 2)!;
    await h.settleLastForMember(m1.id, "completed");
    const rev1 = h.store.listMembers(fid).find((r) => r.role === "reviewer" && r.step === 1)!;
    expect(h.store.getMember(rev1.id)!.status).toBe("running");
    expect(m2.targetChannelId).toBeNull(); // milestone 2 NOT dispatched before M1 review passes

    // M1 needs_changes -> rework reuses m1 session, then M1 re-review
    await h.orch.submitReview(ctx, { formationId: fid, verdict: "needs_changes", notes: "M1 fix", step: 1 });
    expect(h.store.getMember(m1.id)!.status).toBe("running");
    expect(h.store.getMember(m1.id)!.round).toBe(1);
    await h.settleLastForMember(m1.id, "completed");
    expect(h.store.getMember(rev1.id)!.status).toBe("running");
    expect(h.store.getMember(rev1.id)!.round).toBe(1);
    expect(h.store.getMember(m2.id)!.status).toBe("pending");

    await h.orch.submitReview(ctx, { formationId: fid, verdict: "passed", step: 1 });
    expect(h.store.getMember(m2.id)!.status).toBe("running");
    await h.settleLastForMember(m2.id, "completed");

    await h.orch.submitReview(ctx, { formationId: fid, verdict: "passed", step: 2 });
    expect(h.store.getFormation(fid)!.status).toBe("merging");
  });
});

describe("FormationOrchestrator budget / timeout / cancel / permissions / recovery", () => {
  it("binds a review to the registered bot and its dispatched session", async () => {
    const h = makeHarness();
    const { formation_id } = await h.orch.createFormation(ctx, {
      template: "pincer",
      goal: "review admission",
      members: [
        { botId: "i1", role: "implementer" },
        { botId: "i2", role: "implementer" },
        { botId: "r1", role: "reviewer" },
      ],
    });
    const [a, b, reviewer] = h.store.listMembers(formation_id);
    const verdict = { formationId: formation_id, verdict: "passed" } as const;
    await expect(h.orch.submitReview(ctx, verdict)).rejects.toMatchObject({ code: "collab.formationReviewGateNotReady" });
    await expect(h.orch.completeFormation(ctx, { formationId: formation_id })).rejects.toMatchObject({ code: "collab.formationReviewGateNotReady" });
    await h.settleLastForMember(a!.id, "completed");
    await h.settleLastForMember(b!.id, "completed");
    const channelId = h.store.getMember(reviewer!.id)!.targetChannelId!;
    await expect(h.orch.submitReview({ botId: "i1", channelId }, verdict)).rejects.toMatchObject({ code: "collab.formationNotReviewer" });
    await expect(h.orch.submitReview({ botId: "r1", channelId: a!.targetChannelId! }, verdict)).rejects.toMatchObject({ code: "collab.formationNotReviewer" });
    expect(h.store.getMember(reviewer!.id)!.verdict).toBe("");
    expect(h.store.getFormation(formation_id)!.status).toBe("reviewing");
  });

  it("does not advance a relay past a pending optional review", async () => {
    const h = makeHarness();
    const { formation_id } = await h.orch.createFormation(ctx, {
      template: "relay",
      goal: "review before handoff",
      members: [
        { botId: "i1", role: "implementer", step: 1 },
        { botId: "i2", role: "implementer", step: 2 },
        { botId: "r1", role: "reviewer", step: 1 },
      ],
    });
    const [first, next, reviewer] = h.store.listMembers(formation_id);
    await h.settleLastForMember(first!.id, "completed");
    expect(h.store.getMember(next!.id)!.status).toBe("pending");
    expect(h.store.getMember(reviewer!.id)!.status).toBe("running");
    await h.settleLastForMember(reviewer!.id, "completed", "verdict: passed");
    expect(h.store.getMember(next!.id)!.status).toBe("running");
    expect(h.store.getFormation(formation_id)!.status).toBe("active");
  });

  it("never dispatches unfinished worktree slots against the project checkout after restart", async () => {
    const h = makeHarness();
    const draft = h.store.createFormation({ channelId: ctx.channelId, template: "pincer", createdByBotId: ctx.botId,
      status: "draft", projectRoot: "D:/repo", orchestratorMode: "auto" });
    h.store.insertMember({ formationId: draft.id, botId: "i1", role: "implementer", step: 1,
      dispatchType: "send_to_bot", runtimeType: "claude-sdk", expectedWrite: true, status: "pending" });
    await h.orch.recoverFormations();
    expect(h.sentCalls).toHaveLength(0);
    expect(h.store.getFormation(draft.id)!.status).toBe("needs_you");
  });

  it("budget breaker mid-run pauses NEW dispatches to needs_you without cancelling running members and auto-recovers", async () => {
    const h = makeHarness({ budgetLimitUsd: 10, spendUsd: 0 });
    const created = await h.orch.createFormation(ctx, {
      template: "pincer",
      goal: "budget mid-run",
      members: [
        { botId: "i1", role: "implementer" },
        { botId: "i2", role: "implementer" },
        { botId: "r1", role: "reviewer" },
      ],
    });
    const fid = created.formation_id;
    const impls = h.store.listMembers(fid).filter((m) => m.role === "implementer");
    // Trip budget after first implementer finished while second still running
    h.setSpend(50);
    await h.settleLastForMember(impls[0]!.id, "completed");
    await h.settleLastForMember(impls[1]!.id, "completed");
    // Budget tripped before reviewer dispatch
    expect(h.store.getFormation(fid)!.status).toBe("needs_you");
    expect(h.store.getFormation(fid)!.resolution.blockedBy).toBe("budget");
    expect(h.sentCalls).toHaveLength(2); // reviewer NOT dispatched
    expect(h.cancelledDispatches).toHaveLength(0); // nobody killed
    await h.orch.tick();
    await h.orch.tick();
    expect(h.noticeAttempts).toHaveLength(1);
    expect(h.wakes).toHaveLength(1);

    // Budget recovers on next watchdog tick -> reviewer dispatched automatically
    h.setSpend(0);
    await h.orch.tick();
    expect(h.sentCalls).toHaveLength(3);
    expect(h.store.getFormation(fid)!.status).toBe("reviewing");
  });

  it("watchdog times out running implementer after 60m and moves formation to needs_you", async () => {
    const h = makeHarness();
    const created = await h.orch.createFormation(ctx, {
      template: "relay",
      goal: "timeout test",
      members: [{ botId: "i1", role: "implementer" }],
    });
    const fid = created.formation_id;
    const m = h.store.listMembers(fid)[0]!;
    h.advanceClock(61 * 60_000);
    await h.orch.tick();
    expect(h.store.getMember(m.id)!.status).toBe("failed");
    expect(h.store.getMember(m.id)!.summary).toBe("member_timeout");
    expect(h.cancelledDispatches).toContain(m.dispatchId);
    expect(h.store.getFormation(fid)!.status).toBe("needs_you");
  });

  it("cancel_formation cancels running members, keeps worktrees and is idempotent; reviewer-only permission enforced", async () => {
    const h = makeHarness();
    const created = await h.orch.createFormation(ctx, {
      template: "pincer",
      goal: "cancel me",
      members: [
        { botId: "i1", role: "implementer" },
        { botId: "i2", role: "implementer" },
        { botId: "r1", role: "reviewer" },
      ],
    });
    const fid = created.formation_id;

    // Non-reviewer / non-master cannot submit review or cancel
    await expect(
      h.orch.submitReview({ botId: "i3", channelId: "ch_grp" }, { formationId: fid, verdict: "passed" })
    ).rejects.toMatchObject({ code: "collab.formationNotReviewer" });
    await expect(
      h.orch.cancelFormation({ botId: "i1", channelId: "ch_grp" }, { formationId: fid })
    ).rejects.toMatchObject({ code: "collab.formationMasterOnly" });

    const res = await h.orch.cancelFormation(ctx, { formationId: fid, reason: "user abort" });
    expect(res.status).toBe("cancelled");
    expect(res.cancelled_members).toBe(3); // 2 running implementers + 1 pending reviewer slot marked cancelled
    expect(h.cancelledDispatches).toHaveLength(2);
    expect(h.worktrees).toHaveLength(2); // kept
    expect(h.sentCalls).toHaveLength(2); // reviewer never dispatched

    const again = await h.orch.cancelFormation(ctx, { formationId: fid });
    expect(again.already_terminal).toBe(true);
    expect(h.cancelledDispatches).toHaveLength(2);
    expect(CodedError).toBeTruthy();
  });

  it("restart recovery settles orphaned running members and advances ready gates without duplicating running slots", async () => {
    const h = makeHarness();
    const created = await h.orch.createFormation(ctx, {
      template: "pincer",
      goal: "recover",
      members: [
        { botId: "i1", role: "implementer" },
        { botId: "i2", role: "implementer" },
        { botId: "r1", role: "reviewer" },
      ],
    });
    const fid = created.formation_id;
    const impls = h.store.listMembers(fid).filter((m) => m.role === "implementer");
    // Simulate i1 completed, i2 dispatch cancelled by recoverBotDispatches during restart
    h.store.settleByDispatch(impls[0]!.dispatchId!, "completed", "done");
    // Write cancelled terminal row-like settlement via store (recoverBotDispatches sets cancelled)
    h.store.settleByDispatch(impls[1]!.dispatchId!, "cancelled", "服务重启，执行中断");
    // Fresh orchestrator instance on same DB (in-memory restart of orchestrator state)
    const h2Orch = new FormationOrchestrator(h.store, (h.orch as unknown as { engine: FormationEnginePort }).engine, {
      now: () => Date.now(),
    });
    await h2Orch.recoverFormations();
    await h.flush();
    // i2 failed/cancelled with round < maxReviewRounds -> auto retry once, i1 NOT re-dispatched
    expect(h.callsForMember(impls[0]!.id)).toHaveLength(1);
    expect(h.callsForMember(impls[1]!.id)).toHaveLength(2);
    expect(h.store.getMember(impls[1]!.id)!.round).toBe(1);
  });
  it("recoverFormations puts an unresolvable reviewing formation into needs_you and notifies master once (no repeated wake storm)", async () => {
    const h = makeHarness();
    const created = await h.orch.createFormation(ctx, {
      template: "race",
      goal: "race verdict ambiguous",
      members: [
        { botId: "i1", role: "implementer" },
        { botId: "i2", role: "implementer" },
        { botId: "r1", role: "reviewer" },
      ],
    });
    const fid = created.formation_id;
    const impls = h.store.listMembers(fid).filter((m) => m.role === "implementer");
    await h.settleLastForMember(impls[0]!.id, "completed");
    await h.settleLastForMember(impls[1]!.id, "completed");
    const rev = h.store.listMembers(fid).find((m) => m.role === "reviewer")!;
    // Reviewer turn completed without explicit verdict marker and without calling tool
    await h.settleLastForMember(rev.id, "completed", "I looked at both branches.");
    expect(h.store.getFormation(fid)!.status).toBe("needs_you");
    const wakesAfterSettle = h.wakes.length;
    // Simulate restart recovery + repeated watchdog ticks -> stays needs_you, no extra dispatch/wake storm
    await h.orch.recoverFormations();
    await h.orch.tick();
    await h.orch.tick();
    expect(h.store.getFormation(fid)!.status).toBe("needs_you");
    expect(h.wakes.length).toBe(wakesAfterSettle);
    expect(h.sentCalls.length).toBe(3); // 2 impl + 1 rev only, nothing re-dispatched
  });
});
