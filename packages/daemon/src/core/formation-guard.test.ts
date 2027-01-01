import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openDaemonDatabase } from "../db/schema.js";
import { FormationStore } from "./formation-store.js";
import {
  isHeterogeneousReviewer,
  resolveAgentIdentity,
  validateFormationDispatch,
  type FormationDispatchRequest,
  type ResolvedWorktreeInfo,
} from "./formation-guard.js";
import { buildFormationInstructions, validateFormationChoice } from "./swarm-guard.js";
import { extractModelFamilyVersion } from "./subsession-routing.js";

function makeEnv() {
  const db = openDaemonDatabase(":memory:");
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO bots (id, name, role, persona_path, memory_path, is_master, runtime_type, created_at, updated_at)
     VALUES ('bot_master', 'Master', 'm', '', '', 1, 'claude-sdk', ?, ?)`
  ).run(now, now);
  db.prepare(
    `INSERT INTO channels (id, type, name, master_bot_id, created_at, updated_at)
     VALUES ('ch_grp_1', 'group', 'Group', 'bot_master', ?, ?)`
  ).run(now, now);
  const store = new FormationStore(db);
  return { db, store };
}

function baseReq(overrides: Partial<FormationDispatchRequest> = {}): FormationDispatchRequest {
  return {
    template: "pincer",
    role: "implementer",
    expectedWrite: true,
    workspaceRoot: "/tmp/wt1",
    identity: resolveAgentIdentity({ botId: "impl1", runtimeType: "claude-sdk", model: "deepseek-v4.1-flash" }),
    channelId: "ch_grp_1",
    caller: { botId: "bot_master", isMaster: true, isGroupMaster: true, hopDepth: 0 },
    isPrimaryContext: true,
    ...overrides,
  };
}

const wtMap: Record<string, ResolvedWorktreeInfo> = {
  "/tmp/wt1": { path: "/tmp/wt1", branch: "feat/a", main: false, isManaged: true },
  "/tmp/wt2": { path: "/tmp/wt2", branch: "feat/b", main: false, isManaged: true },
};

const depsFor = (store: FormationStore) => ({
  store,
  resolveWorktree: async (ws: string) => wtMap[ws],
  budgetTripped: () => false,
});

function seedMember(store: FormationStore, formationId: string, partial: Parameters<FormationStore["insertMember"]>[0] extends infer T ? Partial<T> & Pick<T, "role"> : never) {
  const m = store.insertMember({
    formationId,
    step: partial.step ?? 1,
    botId: partial.botId ?? "impl1",
    dispatchType: partial.dispatchType ?? "send_to_bot",
    dispatchId: partial.dispatchId ?? `dsp_${Math.random().toString(36).slice(2, 8)}`,
    targetChannelId: partial.targetChannelId ?? "ch_exec_1",
    runtimeType: partial.runtimeType ?? "claude-sdk",
    model: partial.model ?? "deepseek-v4.1-flash",
    modelFamily: partial.modelFamily ?? "deepseek-v<v>-flash",
    workspaceRoot: partial.workspaceRoot ?? "/tmp/wt1",
    expectedWrite: partial.expectedWrite ?? true,
    status: partial.status ?? "completed",
    ...partial,
  });
  return m;
}

describe("isHeterogeneousReviewer (Q1=A runtime OR model family, Q2=A no shared session)", () => {
  it("distinguishes runtimes, model families, versions and missing models", () => {
    const mk = (botId: string, runtimeType: string, model?: string, sessionChannelId?: string) =>
      resolveAgentIdentity({ botId, runtimeType, model, sessionChannelId });

    // runtime differs -> ok
    expect(isHeterogeneousReviewer(mk("r", "codex-app", "gpt-6.2-astra"), [mk("i", "claude-sdk", "gpt-6.2-astra")]).ok).toBe(true);
    // same runtime, different family -> ok
    expect(isHeterogeneousReviewer(mk("r", "claude-sdk", "group/wb-glm-5.3-flash"), [mk("i", "claude-sdk", "group/wb-deepseek-v4.1-flash")]).ok).toBe(true);
    // gpt-6.2 vs gpt-6.3 -> same family key "gpt-<v>-astra" -> NOT heterogeneous
    expect(extractModelFamilyVersion("gpt-6.2-astra")?.familyKey).toBe(extractModelFamilyVersion("gpt-6.3-astra")?.familyKey);
    expect(isHeterogeneousReviewer(mk("r", "claude-sdk", "gpt-6.2-astra"), [mk("i", "claude-sdk", "gpt-6.3-astra")]).ok).toBe(false);
    // group/wb-deepseek familyKey consistency with [1m] suffix (plan §10.1 item)
    expect(extractModelFamilyVersion("group/wb-deepseek-v4.1-flash")?.familyKey).toBe("group/wb-deepseek-v<v>-flash");
    expect(extractModelFamilyVersion("group/wb-deepseek-v4.2-flash[1m]")?.familyKey).toBe("group/wb-deepseek-v<v>-flash[1m]");
    // same identity -> not ok
    expect(isHeterogeneousReviewer(mk("r", "claude-sdk", "group/wb-glm-5.3-flash"), [mk("i", "claude-sdk", "group/wb-glm-5.3-flash")]).ok).toBe(false);
    // model missing -> only runtime difference counts
    expect(isHeterogeneousReviewer(mk("r", "claude-sdk", undefined), [mk("i", "claude-sdk", "group/wb-glm-5.3-flash")]).ok).toBe(false);
    expect(isHeterogeneousReviewer(mk("r", "antigravity", undefined), [mk("i", "claude-sdk", "group/wb-glm-5.3-flash")]).ok).toBe(true);
    // same session -> reject regardless of model
    const sameSess = isHeterogeneousReviewer(mk("r", "codex-app", "gpt-6.3-astra", "ch_same"), [mk("i", "claude-sdk", "glm-5.3", "ch_same")]);
    expect(sameSess.ok).toBe(false);
    if (!sameSess.ok) expect(sameSess.code).toBe("same_session");
    // must differ from EVERY implementer
    expect(
      isHeterogeneousReviewer(mk("r", "claude-sdk", "glm-5.3"), [
        mk("i1", "claude-sdk", "deepseek-v4.1-flash"),
        mk("i2", "claude-sdk", "glm-5.3"),
      ]).ok
    ).toBe(false);
  });

  it("updates legacy validateFormationChoice text per Q11 while keeping buildFormationInstructions signature compatible", () => {
    const bad = validateFormationChoice("pincer", { hasHeterogeneousReviewer: false });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain("different runtime or model family");

    const legacy = buildFormationInstructions("pincer");
    expect(legacy).toContain("[Formation: pincer]");
    expect(legacy).toContain("create_worktree");

    const zh = buildFormationInstructions("pincer", { locale: "zh-CN", formationId: "fmt_1", role: "implementer", step: 1, workspaceRoot: "/wt" });
    expect(zh).toContain("[Formation: pincer]");
    expect(zh).toContain("[编队角色]");
    expect(zh).toContain("不要合并到 main");

    const revEn = buildFormationInstructions("race", {
      locale: "en-US",
      formationId: "fmt_1",
      role: "reviewer",
      implementerSummaries: [{ botId: "b1", branch: "feat/1", summary: "done" }],
    });
    expect(revEn).toContain("read-only review");
    expect(revEn).toContain("feat/1");
  });
});

describe("validateFormationDispatch H1–H12", () => {
  it("H1 rejects unknown template", async () => {
    const { store } = makeEnv();
    const r = await validateFormationDispatch(depsFor(store), baseReq({ template: "bogus" }));
    expect(r).toMatchObject({ ok: false, code: "collab.formationUnknownTemplate", status: 400 });
  });

  it("H2 rejects non-master caller (403 collab.formationMasterOnly)", async () => {
    const { store } = makeEnv();
    const r = await validateFormationDispatch(
      depsFor(store),
      baseReq({ caller: { botId: "impl1", isMaster: false, isGroupMaster: false, hopDepth: 0 } })
    );
    expect(r).toMatchObject({ ok: false, code: "collab.formationMasterOnly", status: 403 });
  });

  it("allows group master even when not global master", async () => {
    const { store } = makeEnv();
    const r = await validateFormationDispatch(
      depsFor(store),
      baseReq({ caller: { botId: "grp_lead", isMaster: false, isGroupMaster: true, hopDepth: 0 } })
    );
    expect(r.ok).toBe(true);
  });

  it("H3 rejects cross-channel and terminal formations", async () => {
    const { store, db } = makeEnv();
    db.prepare(
      `INSERT INTO channels (id, type, name, master_bot_id, created_at, updated_at)
       VALUES ('ch_other', 'group', 'Other', 'bot_master', '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')`
    ).run();
    const f = store.createFormation({ channelId: "ch_other", template: "pincer", createdByBotId: "bot_master" });
    const r1 = await validateFormationDispatch(depsFor(store), baseReq({ formationId: f.id }));
    expect(r1).toMatchObject({ ok: false, code: "collab.formationChannelMismatch" });

    const f2 = store.createFormation({ channelId: "ch_grp_1", template: "pincer", createdByBotId: "bot_master" });
    store.closeFormation(f2.id, "cancelled");
    const r2 = await validateFormationDispatch(depsFor(store), baseReq({ formationId: f2.id }));
    expect(r2).toMatchObject({ ok: false, code: "collab.formationClosed", status: 409 });
  });

  it("H4 rejects nested formation calls (hopDepth > 0 or non-primary context)", async () => {
    const { store } = makeEnv();
    expect(await validateFormationDispatch(depsFor(store), baseReq({ caller: { botId: "bot_master", isMaster: true, isGroupMaster: true, hopDepth: 1 } }))).toMatchObject({
      ok: false,
      code: "collab.formationNestedNotAllowed",
    });
    expect(await validateFormationDispatch(depsFor(store), baseReq({ isPrimaryContext: false }))).toMatchObject({
      ok: false,
      code: "collab.formationNestedNotAllowed",
    });
  });

  it("H5/H6 enforce managed worktree and unique workspace per implementer for pincer/race", async () => {
    const { store } = makeEnv();
    const noWs = await validateFormationDispatch(depsFor(store), baseReq({ workspaceRoot: undefined }));
    expect(noWs).toMatchObject({ ok: false, code: "collab.formationWorktreeRequired", status: 400 });

    const notManaged = await validateFormationDispatch(depsFor(store), baseReq({ workspaceRoot: "/main/repo" }));
    expect(notManaged).toMatchObject({ ok: false, code: "collab.formationWorktreeRequired" });

    const ok1 = await validateFormationDispatch(depsFor(store), baseReq({ workspaceRoot: "/tmp/wt1" }));
    expect(ok1.ok).toBe(true);
    const fid = store.createFormation({ channelId: "ch_grp_1", template: "pincer", createdByBotId: "bot_master" }).id;
    seedMember(store, fid, { role: "implementer", workspaceRoot: "/tmp/wt1", status: "running" });

    const dup = await validateFormationDispatch(
      depsFor(store),
      baseReq({ formationId: fid, workspaceRoot: "/tmp/wt1", identity: resolveAgentIdentity({ botId: "impl2", runtimeType: "claude-sdk", model: "glm-5.3" }) })
    );
    expect(dup).toMatchObject({ ok: false, code: "collab.formationWorktreeDuplicate", status: 409 });

    const ok2 = await validateFormationDispatch(
      depsFor(store),
      baseReq({ formationId: fid, workspaceRoot: "/tmp/wt2", identity: resolveAgentIdentity({ botId: "impl2", runtimeType: "claude-sdk", model: "glm-5.3" }) })
    );
    expect(ok2.ok).toBe(true);
  });

  it("Q4 enforces one active formation per channel unless joining via formation_id", async () => {
    const { store } = makeEnv();
    store.createFormation({ channelId: "ch_grp_1", template: "relay", createdByBotId: "bot_master", status: "active" });
    const conflict = await validateFormationDispatch(depsFor(store), baseReq({ template: "race" }));
    expect(conflict).toMatchObject({ ok: false, code: "collab.formationActiveExists", status: 409 });
  });

  it("H7/H8 heterogeneous reviewer and review gate (not ready, min implementers, same session)", async () => {
    const { store } = makeEnv();
    const f = store.createFormation({ channelId: "ch_grp_1", template: "pincer", createdByBotId: "bot_master" }).id;
    seedMember(store, f, { role: "implementer", botId: "i1", workspaceRoot: "/tmp/wt1", status: "completed", runtimeType: "claude-sdk", model: "deepseek-v4.1-flash", modelFamily: "deepseek-v<v>-flash", targetChannelId: "ch_dm_impl1" });

    // not >=2 implementers
    const tooFew = await validateFormationDispatch(depsFor(store), baseReq({ formationId: f, role: "reviewer", expectedWrite: false }));
    expect(tooFew).toMatchObject({ ok: false, code: "collab.formationReviewGateNotReady", status: 409 });

    seedMember(store, f, { role: "implementer", botId: "i2", workspaceRoot: "/tmp/wt2", status: "running", runtimeType: "claude-sdk", model: "glm-5.3-flash", modelFamily: "glm-<v>-flash" });
    const running = await validateFormationDispatch(depsFor(store), baseReq({ formationId: f, role: "reviewer", expectedWrite: false }));
    expect(running).toMatchObject({ ok: false, code: "collab.formationReviewGateNotReady" });

    store.settleByDispatch(store.listMembers(f).at(-1)!.dispatchId!, "completed", "done");
    // same identity reviewer
    const sameIdent = await validateFormationDispatch(
      depsFor(store),
      baseReq({ formationId: f, role: "reviewer", expectedWrite: false, identity: resolveAgentIdentity({ botId: "r", runtimeType: "claude-sdk", model: "deepseek-v4.1-flash" }) })
    );
    expect(sameIdent).toMatchObject({ ok: false, code: "collab.formationHeteroRequired", status: 400 });

    // reviewer reuses implementer execution session -> collab.formationSameSessionReview
    const reuseSess = await validateFormationDispatch(
      depsFor(store),
      baseReq({ formationId: f, role: "reviewer", expectedWrite: false, targetSessionId: "ch_dm_impl1", identity: resolveAgentIdentity({ botId: "r", runtimeType: "codex-app", model: "gpt-6.3-astra" }) })
    );
    expect(reuseSess).toMatchObject({ ok: false, code: "collab.formationSameSessionReview" });

    // hetero ok
    const okRev = await validateFormationDispatch(
      depsFor(store),
      baseReq({ formationId: f, role: "reviewer", expectedWrite: false, identity: resolveAgentIdentity({ botId: "r", runtimeType: "codex-app", model: "gpt-6.3-astra" }) })
    );
    expect(okRev.ok).toBe(true);
  });

  it("H9 relay enforces contiguous step order and previous step completed", async () => {
    const { store } = makeEnv();
    const f = store.createFormation({ channelId: "ch_grp_1", template: "relay", createdByBotId: "bot_master" }).id;
    // step 2 as first step -> out of order
    expect(await validateFormationDispatch(depsFor(store), baseReq({ template: "relay", formationId: f, step: 2 }))).toMatchObject({
      ok: false,
      code: "collab.formationStepOutOfOrder",
      status: 409,
    });
    const m1 = seedMember(store, f, { role: "implementer", step: 1, status: "running" });
    expect(await validateFormationDispatch(depsFor(store), baseReq({ template: "relay", formationId: f, step: 2 }))).toMatchObject({
      ok: false,
      code: "collab.formationStepOutOfOrder",
    });
    store.settleByDispatch(m1.dispatchId!, "completed", "ok");
    expect((await validateFormationDispatch(depsFor(store), baseReq({ template: "relay", formationId: f, step: 2 }))).ok).toBe(true);
  });

  it("H10 cover enforces milestone lockstep and passed verdict before next milestone", async () => {
    const { store } = makeEnv();
    const f = store.createFormation({ channelId: "ch_grp_1", template: "cover", createdByBotId: "bot_master" }).id;
    // milestone 2 before milestone 1 -> pending
    expect(await validateFormationDispatch(depsFor(store), baseReq({ template: "cover", formationId: f, step: 2, workspaceRoot: undefined }))).toMatchObject({
      ok: false,
      code: "collab.formationMilestonePending",
      status: 409,
    });
    const impl1 = seedMember(store, f, { role: "implementer", step: 1, status: "completed", targetChannelId: "ch_imp_m1" });
    void impl1;
    // implementer done but reviewer not passed -> reviewer of step 1 is allowed
    expect((await validateFormationDispatch(depsFor(store), baseReq({ template: "cover", formationId: f, role: "reviewer", step: 1, expectedWrite: false, identity: resolveAgentIdentity({ botId: "r", runtimeType: "codex-app", model: "gpt-6.3-astra" }) }))).ok).toBe(true);
    // next milestone blocked before reviewer completed
    expect(await validateFormationDispatch(depsFor(store), baseReq({ template: "cover", formationId: f, step: 2, workspaceRoot: undefined }))).toMatchObject({
      ok: false,
      code: "collab.formationMilestonePending",
    });
    const rev1 = seedMember(store, f, { role: "reviewer", step: 1, botId: "r", status: "completed", expectedWrite: false });
    // status completed but verdict needs_changes -> still blocked
    store.settleMember(rev1.id, { status: "completed", verdict: "needs_changes" });
    expect(await validateFormationDispatch(depsFor(store), baseReq({ template: "cover", formationId: f, step: 2, workspaceRoot: undefined }))).toMatchObject({
      ok: false,
      code: "collab.formationMilestonePending",
    });
    store.settleMember(rev1.id, { verdict: "passed" });
    expect((await validateFormationDispatch(depsFor(store), baseReq({ template: "cover", formationId: f, step: 2, workspaceRoot: undefined }))).ok).toBe(true);
  });

  it("H11 enforces member count caps", async () => {
    const { store } = makeEnv();
    const f = store.createFormation({ channelId: "ch_grp_1", template: "pincer", createdByBotId: "bot_master" }).id;
    for (let i = 0; i < 5; i++) {
      seedMember(store, f, { role: "implementer", step: 1, botId: `i${i}`, workspaceRoot: `/tmp/w${i}` });
    }
    const sixthImpl = await validateFormationDispatch(
      depsFor(store),
      baseReq({ formationId: f, role: "implementer", workspaceRoot: "/tmp/w5" })
    );
    expect(sixthImpl).toMatchObject({ ok: false, code: "collab.formationRoleLimit" });
  });

  it("H12 rejects remote-host channel for worktree templates", async () => {
    const { store } = makeEnv();
    const r = await validateFormationDispatch(depsFor(store), baseReq({ template: "pincer", remoteHostId: "rh_1" }));
    expect(r).toMatchObject({ ok: false, code: "collab.formationRemoteUnsupported", status: 400 });
  });

  it("Q5 budget breaker only warns in MVP and never blocks manual dispatch", async () => {
    const { store } = makeEnv();
    const r = await validateFormationDispatch(
      { ...depsFor(store), budgetTripped: () => true },
      baseReq()
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.warnings).toContain("budget_tripped");
  });
});
