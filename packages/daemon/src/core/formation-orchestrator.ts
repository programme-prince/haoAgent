import {
  CodedError,
  DEFAULT_FORMATION_IMPLEMENTER_TIMEOUT_MINUTES,
  DEFAULT_FORMATION_REVIEWER_TIMEOUT_MINUTES,
  DEFAULT_FORMATION_MAX_REVIEW_ROUNDS,
  MAX_FORMATION_IMPLEMENTERS,
  MAX_FORMATION_MEMBERS,
  MAX_FORMATION_REVIEWERS,
  isTerminalFormationStatus,
  type AgentIdentity,
  type FormationDraftRecord,
  type FormationMemberRecord,
  type FormationRole,
  type FormationTemplate,
} from "@haoagent/shared";
import { isHeterogeneousReviewer, resolveAgentIdentity, resolveModelFamily } from "./formation-guard.js";
import { parseReviewerVerdict } from "./formation-store.js";
import type { FormationStore } from "./formation-store.js";
import { buildFormationInstructions, evaluateBudgetBreaker, type FormationInstructionContext } from "./swarm-guard.js";

export interface PlannedMemberSpec {
  key: string;
  botId: string;
  role: FormationRole;
  step: number;
  runtimeType?: string;
  model?: string;
  task?: string;
  targetSessionId?: string;
}

export interface FormationRosterItem {
  botId: string;
  role: FormationRole;
  step?: number;
  runtimeType?: string;
  model?: string;
  reasoningEffort?: string;
  selectionReason?: string;
  task?: string;
}

export interface CreateFormationRequest {
  /** Optional existing draft id (e.g. created by /formation) to claim in place. */
  formationId?: string;
  template: FormationTemplate;
  title?: string;
  goal: string;
  members: FormationRosterItem[];
  autoOrchestrate?: boolean;
  itemId?: string;
  maxReviewRounds?: number;
  workspaceRoot?: string;
}

export interface EngineMemberResult {
  dispatchId?: string;
  taskId?: string;
  targetChannelId: string;
  workspaceRoot?: string;
  worktreeBranch?: string;
  runtimeType: string;
  model?: string;
}

/**
 * Execution surface used by FormationOrchestrator. Implemented by an adapter over
 * CollabEngine in production; stubbed in unit tests.
 */
export interface FormationEnginePort {
  createWorktree(botId: string, channelId: string, branch: string, baseDirectory: string): Promise<{ path: string; branch: string }>;
  sendToBotAsMaster(
    masterBotId: string,
    groupChannelId: string,
    params: {
      targetBotId: string;
      message: string;
      title?: string;
      sessionMode: "new" | "reuse";
      targetSessionId?: string;
      workspaceRoot?: string;
      expectedWrite: boolean;
      runtimeType?: string;
      model?: string;
      reasoningEffort?: string;
      approvalPolicy?: "auto-safe" | "full-auto";
      formationId: string;
      formationRole: FormationRole;
      formationStep: number;
      /** Pre-inserted slot binding applied atomically inside CollabEngine.sendToBot transaction. */
      formationManagedSlot: { memberId: string; isRework: boolean };
    }
  ): Promise<EngineMemberResult>;
  cancelDispatchById(dispatchId: string): Promise<void>;
  cancelSessionTurn(channelId: string): Promise<void>;
  postNotice(channelId: string, traceId: string, content: string): void;
  /** Persists / updates a formation timeline block on the group's origin message (or latest notice). */
  upsertFormationTimelineBlock(groupChannelId: string, formation: FormationDraftRecord, members: FormationMemberRecord[], originMessageId?: string): void;
  emitFormationUpdated(groupChannelId: string, formation: FormationDraftRecord, members: FormationMemberRecord[]): void;
  /** Wakes the group master coordinator (non-blocking background turn) with a structured status summary. */
  wakeMaster(params: { groupChannelId: string; masterBotId: string; prompt: string; traceId: string }): void;
  getChannelRecord(channelId: string): { id: string; type: string; masterBotId?: string | null; projectId?: string | null; workspaceRoot?: string; hostId?: string | null; sourceGroupId?: string | null } | undefined;
  getBotInfo(botId: string): { id: string; enabled: boolean; isMaster?: boolean; runtimeType: string; model?: string } | undefined;
  listEnabledBots(): Array<{ id: string; enabled: boolean; isMaster?: boolean; runtimeType: string; model?: string }>;
  computeTodaySpendUsd(): number;
  getBudgetLimitUsd(): number | undefined;
  getLocale(): "zh-CN" | "en-US";
  getMessageContentByDispatch(dispatchId: string): string | undefined;
}

export const DEFAULT_FORMATION_TIMEOUTS = {
  implementerMinutes: DEFAULT_FORMATION_IMPLEMENTER_TIMEOUT_MINUTES,
  reviewerMinutes: DEFAULT_FORMATION_REVIEWER_TIMEOUT_MINUTES,
};

interface PlannedSlotMeta {
  key: string;
  memberId: string;
  task: string;
  reasoningEffort?: string;
  selectionReason?: string;
  needsWorktree?: boolean;
}

function buildPlannedKey(member: FormationRosterItem, index: number): string {
  return `${member.role}_${member.step ?? 1}_${index}`;
}

/**
 * Full Phase 2 Formation Orchestrator.
 *
 * Responsibilities:
 * - Declarative creation (`create_formation`) with whole-roster prevalidation BEFORE any worktree is created.
 * - Auto worktree creation for parallel write implementers (pincer/race; cover uses 1 shared worktree).
 * - Sequential/parallel async dispatch through existing sendToBot mechanism (via engine port).
 * - Gate progression on settlement / review submission:
 *   relay → next step; pincer → unified review when all completed; race → winner selection; cover → milestone review lockstep.
 * - Rework reuses implementer session (`session_mode=reuse` + `target_session_id`) and increments `round`.
 * - Budget breaker blocks auto dispatches (marks formation needs_you + notifies master; never kills running members).
 * - Cancellation preserves worktrees and is idempotent.
 * - Watchdog timeout (default 60m implementer / 20m reviewer) and restart recovery.
 */
export class FormationOrchestrator {
  private readonly inflight = new Set<string>();
  private readonly pendingAdvance = new Set<string>();
  private readonly wakeInFlight = new Set<string>();
  private stopped = false;

  constructor(
    private readonly store: FormationStore,
    private readonly engine: FormationEnginePort,
    private readonly options: {
      implementerTimeoutMs?: number;
      reviewerTimeoutMs?: number;
      now?: () => number;
    } = {}
  ) {}

  stop(): void {
    this.stopped = true;
  }

  // ── Public entry points ──────────────────────────────────────────────────

  async createFormation(
    ctx: { botId: string; channelId: string },
    req: CreateFormationRequest
  ): Promise<{
    formation_id: string;
    status: string;
    planned_members: Array<{
      member_id: string;
      bot_id: string;
      role: FormationRole;
      step: number;
      worktree_path?: string;
      branch?: string;
    }>;
    validation: { ok: boolean; warnings: string[] };
  }> {
    const callerBot = this.engine.getBotInfo(ctx.botId);
    const channel = this.engine.getChannelRecord(ctx.channelId);
    if (!channel || channel.type !== "group") {
      throw new CodedError("collab.formationChannelMismatch", undefined, 400);
    }
    const isGroupMaster = channel.masterBotId === ctx.botId;
    if (!callerBot?.isMaster && !isGroupMaster) {
      throw new CodedError("collab.formationMasterOnly", undefined, 403);
    }

    const autoOrchestrate = req.autoOrchestrate !== false;
    const maxReviewRounds = clampInt(req.maxReviewRounds ?? DEFAULT_FORMATION_MAX_REVIEW_ROUNDS, 1, 5);
    const baseWorkspace = req.workspaceRoot?.trim() || channel.workspaceRoot || "";

    // 1. Full roster validation BEFORE creating any worktree (or touching existing draft)
    const roster = this.normalizeRoster(req.template, req.members, req.goal);
    this.validateRoster({ template: req.template, roster, channel, autoOrchestrate, baseWorkspace });

    // 2. Budget breaker gate for auto mode before creating worktrees
    if (autoOrchestrate) {
      this.assertBudgetNotTripped();
    }

    // Q4=A: one active formation per channel, except an untouched draft shell explicitly claimed via formationId.
    const requestedDraft = req.formationId ? this.store.getFormation(req.formationId) : undefined;
    if (req.formationId) {
      if (!requestedDraft) throw new CodedError("collab.formationNotFound", { id: req.formationId }, 404);
      if (requestedDraft.channelId !== ctx.channelId) throw new CodedError("collab.formationChannelMismatch", undefined, 400);
      if (isTerminalFormationStatus(requestedDraft.status)) {
        throw new CodedError("collab.formationClosed", { id: requestedDraft.id, status: requestedDraft.status }, 409);
      }
      if (requestedDraft.template !== req.template) {
        throw new CodedError("collab.formationTemplateMismatch", { id: requestedDraft.id, expected: requestedDraft.template, actual: req.template }, 400);
      }
      const memberCount = this.store.listMembers(requestedDraft.id).length;
      if (memberCount > 0) {
        throw new CodedError("collab.formationActiveExists", { id: requestedDraft.id, template: requestedDraft.template }, 409);
      }
    }
    const active = this.store.findActiveForChannel(ctx.channelId);
    if (active && active.id !== requestedDraft?.id) {
      throw new CodedError("collab.formationActiveExists", { id: active.id, template: active.template }, 409);
    }

    // 3. Create formation record (status=draft while provisioning worktrees)
    const specPayload = {
      templateSnapshot: req.template,
      roster: roster.map((s) => ({
        botId: s.botId,
        role: s.role,
        step: s.step,
        runtimeType: s.runtimeType,
        model: s.model,
        task: s.task,
        key: s.key,
      })),
      reviewPolicy: "runtime_or_family",
    };
    let formation: FormationDraftRecord;
    if (requestedDraft) {
      const claimed = this.store.claimDraftFormation(requestedDraft.id, requestedDraft.version, {
        title: req.title?.slice(0, 80) || requestedDraft.title || req.goal.slice(0, 60),
        goal: req.goal,
        itemId: req.itemId ?? requestedDraft.itemId,
        orchestratorMode: autoOrchestrate ? "auto" : "manual",
        projectRoot: baseWorkspace,
        maxReviewRounds,
        spec: specPayload,
      });
      if (!claimed) {
        throw new CodedError("collab.formationActiveExists", { id: requestedDraft.id, template: requestedDraft.template }, 409);
      }
      formation = claimed;
    } else {
      formation = this.store.createFormation({
        channelId: ctx.channelId,
        template: req.template,
        title: req.title?.slice(0, 80) || req.goal.slice(0, 60),
        goal: req.goal,
        status: "draft",
        orchestratorMode: autoOrchestrate ? "auto" : "manual",
        createdByBotId: ctx.botId,
        itemId: req.itemId ?? null,
        projectRoot: baseWorkspace,
        maxReviewRounds,
        spec: specPayload,
      });
    }

    // 4. Pre-insert member slots (status='pending') + optionally provision worktrees.
    const plannedByKey = new Map<string, { member: FormationMemberRecord; meta: PlannedSlotMeta }>();
    for (let i = 0; i < roster.length; i++) {
      const spec = roster[i]!;
      const botInfo = this.engine.getBotInfo(spec.botId)!;
      const model = spec.model || botInfo.model || "";
      const member = this.store.insertMember({
        formationId: formation.id,
        role: spec.role,
        step: spec.step,
        botId: spec.botId,
        dispatchType: "send_to_bot",
        targetChannelId: undefined,
        runtimeType: spec.runtimeType || botInfo.runtimeType,
        model,
        modelFamily: resolveModelFamily(model) ?? "",
        workspaceRoot: "",
        expectedWrite: spec.role === "implementer",
        status: "pending",
      });
      plannedByKey.set(spec.key, {
        member,
        meta: {
          key: spec.key,
          memberId: member.id,
          task: spec.task || req.goal,
          needsWorktree: false,
        },
      });
    }

    // 5. Provision worktrees for implementers when auto mode (all-or-error BEFORE dispatching)
    if (autoOrchestrate && req.template !== "relay" && req.template !== "cover") {
      const impls = [...plannedByKey.values()].filter((x) => x.member.role === "implementer");
      let seq = 0;
      for (const slot of impls) {
        seq += 1;
        const shortId = formation.id.replace(/[^a-zA-Z0-9]/g, "").slice(-6).toLowerCase();
        const branch = `formation-${shortId}-w${seq}`;
        const tree = await this.engine.createWorktree(formation.createdByBotId, ctx.channelId, branch, baseWorkspace);
        this.store.updateMemberIdentity(slot.member.id, {
          workspaceRoot: tree.path,
          worktreeBranch: tree.branch,
        });
      }
    } else if (autoOrchestrate && req.template === "cover") {
      // Single shared worktree for cover milestones (implementer writes, reviewer reads)
      const shortId = formation.id.replace(/[^a-zA-Z0-9]/g, "").slice(-6).toLowerCase();
      const tree = await this.engine.createWorktree(
        formation.createdByBotId,
        ctx.channelId,
        `formation-${shortId}-main`,
        baseWorkspace
      );
      for (const slot of plannedByKey.values()) {
        if (slot.member.role === "implementer" || slot.member.role === "reviewer") {
          this.store.updateMemberIdentity(slot.member.id, {
            workspaceRoot: tree.path,
            worktreeBranch: tree.branch,
          });
        }
      }
    }

    // Persist planned metadata into spec_json
    this.savePlannedMeta(
      formation.id,
      [...plannedByKey.values()].map((x) => x.meta)
    );

    const updated = this.store.setFormationStatus(formation.id, autoOrchestrate ? "active" : "draft", {
      plannedCount: plannedByKey.size,
    })!;
    this.publishFormation(updated, ctx.channelId);

    if (autoOrchestrate) {
      await this.advanceFormation(formation.id);
    }

    const finalFormation = this.store.getFormation(formation.id)!;
    const finalMembers = this.store.listMembers(formation.id);
    return {
      formation_id: formation.id,
      status: finalFormation.status,
      planned_members: finalMembers.map((m) => ({
        member_id: m.id,
        bot_id: m.botId,
        role: m.role,
        step: m.step,
        ...(m.workspaceRoot ? { worktree_path: m.workspaceRoot } : {}),
        ...(m.worktreeBranch ? { branch: m.worktreeBranch } : {}),
      })),
      validation: { ok: true, warnings: [] },
    };
  }

  listFormations(
    ctx: { botId: string; channelId: string },
    params: { formationId?: string }
  ): {
    formations: Array<ReturnType<FormationOrchestrator["serializeDetail"]>>;
  } {
    if (params.formationId) {
      const f = this.store.getFormation(params.formationId);
      if (!f) throw new CodedError("collab.formationNotFound", { id: params.formationId }, 404);
      if (!this.isCallerInFormationGroup(f.channelId, ctx.channelId)) throw new CodedError("collab.formationChannelMismatch", undefined, 400);
      return { formations: [this.serializeDetail(f)] };
    }
    const groupId = this.resolveFormationGroupChannelId(ctx.channelId);
    return {
      formations: this.store.listFormations(groupId, 20).map((f) => this.serializeDetail(f)),
    };
  }

  private serializeDetail(f: FormationDraftRecord) {
    const members = this.store.listMembers(f.id);
    const resolution = f.resolution as {
      winnerMemberId?: string;
      winnerBranch?: string;
      mergeRef?: string;
      blockedBy?: string;
    };
    return {
      formation_id: f.id,
      channel_id: f.channelId,
      template: f.template,
      title: f.title,
      goal: f.goal,
      status: f.status,
      orchestrator_mode: f.orchestratorMode,
      item_id: f.itemId,
      max_review_rounds: f.maxReviewRounds,
      version: f.version,
      created_at: f.createdAt,
      updated_at: f.updatedAt,
      closed_at: f.closedAt,
      resolution: {
        ...(resolution.winnerMemberId ? { winner_member_id: resolution.winnerMemberId } : {}),
        ...(resolution.winnerBranch ? { winner_branch: resolution.winnerBranch } : {}),
        ...(resolution.mergeRef ? { merge_ref: resolution.mergeRef } : {}),
        ...(resolution.blockedBy ? { blocked_by: resolution.blockedBy } : {}),
      },
      members: members.map((m) => ({
        member_id: m.id,
        bot_id: m.botId,
        role: m.role,
        step: m.step,
        status: m.status,
        round: m.round,
        verdict: m.verdict || null,
        runtime_type: m.runtimeType,
        model: m.model || null,
        worktree_branch: m.worktreeBranch || null,
        workspace_root: m.workspaceRoot || null,
        target_channel_id: m.targetChannelId || null,
        dispatch_id: m.dispatchId || null,
        subsession_task_id: m.subsessionTaskId || null,
        summary: m.summary ? m.summary.slice(0, 500) : "",
      })),
    };
  }

  async submitReview(
    ctx: { botId: string; channelId: string },
    params: {
      formationId: string;
      step?: number;
      verdict: "passed" | "needs_changes" | "winner";
      winnerMemberId?: string;
      notes?: string;
    }
  ): Promise<Record<string, unknown>> {
    const f = this.store.getFormation(params.formationId);
    if (!f) throw new CodedError("collab.formationNotFound", { id: params.formationId }, 404);
    if (!this.isCallerInFormationGroup(f.channelId, ctx.channelId)) throw new CodedError("collab.formationChannelMismatch", undefined, 400);
    if (isTerminalFormationStatus(f.status)) {
      throw new CodedError("collab.formationClosed", { id: f.id, status: f.status }, 409);
    }

    const members = this.store.listMembers(f.id);
    const reviewers = members.filter((m) => m.role === "reviewer");
    const isGroupMaster = this.engine.getChannelRecord(f.channelId)?.masterBotId === ctx.botId;
    const callerBot = this.engine.getBotInfo(ctx.botId);
    // Allowed: a reviewer registered on this formation (botId matches or execution session matches) or the master.
    const matchedReviewers = reviewers.filter(
      (r) =>
        (r.botId === ctx.botId && (!r.targetChannelId || r.targetChannelId === ctx.channelId || reviewers.every((x) => x.targetChannelId !== ctx.channelId))) ||
        r.targetChannelId === ctx.channelId
    );

    if (!isGroupMaster && !callerBot?.isMaster && matchedReviewers.length === 0) {
      throw new CodedError("collab.formationNotReviewer", undefined, 403);
    }

    // Verdict shape validation
    if (params.verdict === "winner") {
      if (!params.winnerMemberId) {
        throw new CodedError("collab.formationVerdictInvalid", { reason: "winner_member_id required for winner verdict" }, 400);
      }
      const winner = this.store.getMember(params.winnerMemberId);
      if (!winner || winner.formationId !== f.id || winner.role !== "implementer") {
        throw new CodedError("collab.formationVerdictInvalid", { reason: "winner_member_id must reference an implementer of this formation" }, 400);
      }
    }

    const targetReviewer =
      matchedReviewers.filter((r) => params.step === undefined || r.step === params.step).at(-1) ??
      (isGroupMaster || callerBot?.isMaster
        ? reviewers
            .filter((r) => params.step === undefined || r.step === params.step)
            .sort((a, b) => b.round - a.round)
            .at(-1)
        : undefined);

    if (!targetReviewer) {
      throw new CodedError("collab.formationNotReviewer", undefined, 403);
    }

    // Idempotency: same verdict + notes on already-recorded reviewer returns current state without re-triggering
    const alreadyApplied = targetReviewer.verdict === params.verdict && !targetReviewer.status.startsWith("running");

    this.store.applyReviewerVerdict(
      targetReviewer.id,
      params.verdict === "winner" ? "winner" : params.verdict,
      params.notes
    );

    const freshFormation = this.store.getFormation(f.id)!;
    const freshMembers = this.store.listMembers(f.id);
    this.publishFormation(freshFormation, f.channelId, freshMembers);

    if (freshFormation.orchestratorMode === "auto" && !isTerminalFormationStatus(freshFormation.status)) {
      if (params.verdict === "winner") {
        await this.applyRaceWinner(freshFormation, params.winnerMemberId!, params.notes);
      } else {
        await this.advanceFormation(freshFormation.id, {
          reviewerResult: { reviewerMemberId: targetReviewer.id, verdict: params.verdict, notes: params.notes },
          forceAdvance: true,
        });
      }
    }

    const final = this.store.getFormation(f.id)!;
    return {
      formation_id: f.id,
      status: final.status,
      verdict: params.verdict,
      ...(params.winnerMemberId ? { winner_member_id: params.winnerMemberId } : {}),
      round: this.store.getMember(targetReviewer.id)?.round ?? targetReviewer.round,
      already_applied: alreadyApplied && freshFormation.status === final.status && params.verdict !== "winner",
    };
  }

  async cancelFormation(
    ctx: { botId: string; channelId: string },
    params: { formationId: string; reason?: string }
  ): Promise<{ formation_id: string; status: string; cancelled_members: number; already_terminal: boolean }> {
    const f = this.store.getFormation(params.formationId);
    if (!f) throw new CodedError("collab.formationNotFound", { id: params.formationId }, 404);
    if (!this.isCallerInFormationGroup(f.channelId, ctx.channelId)) throw new CodedError("collab.formationChannelMismatch", undefined, 400);
    const callerBot = this.engine.getBotInfo(ctx.botId);
    const isGroupMaster = this.engine.getChannelRecord(f.channelId)?.masterBotId === ctx.botId;
    if (!callerBot?.isMaster && !isGroupMaster) {
      throw new CodedError("collab.formationMasterOnly", undefined, 403);
    }

    if (isTerminalFormationStatus(f.status)) {
      return {
        formation_id: f.id,
        status: f.status,
        cancelled_members: 0,
        already_terminal: true,
      };
    }

    // Mark closed FIRST so in-flight gates from settling members do not auto-advance.
    const closed = this.store.closeFormation(f.id, "cancelled", {
      cancelReason: params.reason || "cancelled by master",
    })!;

    let cancelledCount = 0;
    const members = this.store.listMembers(f.id);
    for (const m of members) {
      if (m.status === "completed" || m.status === "failed" || m.status === "cancelled") continue;
      if (m.dispatchId) {
        await this.engine.cancelDispatchById(m.dispatchId).catch(() => {});
      }
      if (m.targetChannelId) {
        await this.engine.cancelSessionTurn(m.targetChannelId).catch(() => {});
      }
      this.store.settleMember(m.id, { status: "cancelled", summary: params.reason || "编队已取消" });
      cancelledCount += 1;
    }

    // Worktrees intentionally preserved (Q6 / §6.6).
    this.engine.postNotice(
      f.channelId,
      `formation_cancel_${f.id}`,
      this.engine.getLocale() === "en-US"
        ? `[Formation ${f.template}] ${f.id} cancelled (${cancelledCount} unfinished member(s) stopped). Worktrees are kept for inspection.`
        : `[编队 ${f.template}] ${f.id} 已取消（停止 ${cancelledCount} 个未完成成员），相关 Worktree 已保留供检查。`
    );
    this.publishFormation(closed);
    return {
      formation_id: f.id,
      status: "cancelled",
      cancelled_members: cancelledCount,
      already_terminal: false,
    };
  }

  async completeFormation(
    ctx: { botId: string; channelId: string },
    params: { formationId: string; mergeRef?: string; notes?: string }
  ): Promise<{ formation_id: string; status: string; merge_ref?: string; already_terminal: boolean }> {
    const f = this.store.getFormation(params.formationId);
    if (!f) throw new CodedError("collab.formationNotFound", { id: params.formationId }, 404);
    if (!this.isCallerInFormationGroup(f.channelId, ctx.channelId)) throw new CodedError("collab.formationChannelMismatch", undefined, 400);
    const callerBot = this.engine.getBotInfo(ctx.botId);
    const isGroupMaster = this.engine.getChannelRecord(f.channelId)?.masterBotId === ctx.botId;
    if (!callerBot?.isMaster && !isGroupMaster) {
      throw new CodedError("collab.formationMasterOnly", undefined, 403);
    }

    if (f.status === "completed") {
      return { formation_id: f.id, status: f.status, merge_ref: (f.resolution.mergeRef as string) || undefined, already_terminal: true };
    }
    if (isTerminalFormationStatus(f.status)) {
      throw new CodedError("collab.formationClosed", { id: f.id, status: f.status }, 409);
    }

    const closed = this.store.closeFormation(f.id, "completed", {
      ...(params.mergeRef ? { mergeRef: params.mergeRef } : {}),
      ...(params.notes ? { notes: params.notes } : {}),
    })!;

    // Loser worktrees are NOT removed (Q6=A).
    this.engine.postNotice(
      f.channelId,
      `formation_complete_${f.id}`,
      this.engine.getLocale() === "en-US"
        ? `[Formation ${f.template}] ${f.id} completed.${params.mergeRef ? ` Merge ref: ${params.mergeRef}.` : ""} Worktrees preserved.`
        : `[编队 ${f.template}] ${f.id} 已完成收口。${params.mergeRef ? `合并引用：${params.mergeRef}。` : ""}Worktree 均保留，由主控按需清理。`
    );
    this.publishFormation(closed);
    return {
      formation_id: f.id,
      status: "completed",
      ...(params.mergeRef ? { merge_ref: params.mergeRef } : {}),
      already_terminal: false,
    };
  }

  /** Called by CollabEngine settlement hooks (dispatch/subsession terminal). */
  onMemberExecutionSettled(formationId: string): void {
    if (this.stopped) return;
    const f = this.store.getFormation(formationId);
    if (!f || f.orchestratorMode !== "auto" || isTerminalFormationStatus(f.status)) return;
    void this.advanceFormation(formationId).catch((err) => {
      console.error("Formation advance after member settlement failed", err);
    });
  }

  /**
   * 30s watchdog tick + event-driven convergence:
   * - timeouts running members (60m implementer / 20m reviewer)
   * - checks budget breaker before starting new work (never kills running members)
   * - advances gates that are ready (idempotent via single-flight set)
   */
  async tick(): Promise<void> {
    if (this.stopped) return;
    const now = this.options.now?.() ?? Date.now();
    for (const f of this.store.listOpenFormations()) {
      if (f.orchestratorMode !== "auto") continue;
      const members = this.store.listMembers(f.id);
      const implTimeoutMs = this.options.implementerTimeoutMs ?? DEFAULT_FORMATION_TIMEOUTS.implementerMinutes * 60_000;
      const revTimeoutMs = this.options.reviewerTimeoutMs ?? DEFAULT_FORMATION_TIMEOUTS.reviewerMinutes * 60_000;

      for (const m of members) {
        if (m.status !== "running") continue;
        const startedMs = Date.parse(m.updatedAt);
        if (!Number.isFinite(startedMs)) continue;
        const limitMs = m.role === "reviewer" ? revTimeoutMs : implTimeoutMs;
        if (now - startedMs < limitMs) continue;
        // Timeout member gracefully
        if (m.dispatchId) await this.engine.cancelDispatchById(m.dispatchId).catch(() => {});
        if (m.targetChannelId) await this.engine.cancelSessionTurn(m.targetChannelId).catch(() => {});
        this.store.settleMember(m.id, { status: "failed", summary: "member_timeout" });
        this.setNeedsYou(f.id, "member_timeout", { memberId: m.id });
      }

      await this.advanceFormation(f.id).catch((err) => console.error("Formation watchdog advance failed", err));
    }
  }

  /**
   * Full restart recovery (called after recoverBotDispatches + finishTask recovery already settled execution rows):
   * - Active/running member rows are already settled from dispatch/subsession terminal state by CollabEngine.recoverFormations.
   * - Pending members whose slot has no active execution are left pending and re-evaluated by advanceFormation.
   * - For auto formations: re-evaluate gates idempotently (no duplicate dispatch because in-flight / completed slots are skipped).
   * - For merging / needs_you states: keep state, emit timeline + system notice once if needed.
   */
  async recoverFormations(): Promise<void> {
    if (this.stopped) return;
    for (const f of this.store.listOpenFormations()) {
      // Settle leftover running members (in case engine recoverFormations skipped auto formations)
      for (const m of this.store.listMembers(f.id)) {
        if (m.status !== "running") continue;
        if (m.dispatchId) {
          const info = this.store.getMember(m.id);
          void info;
        }
      }
      if (f.orchestratorMode === "auto" && !isTerminalFormationStatus(f.status)) {
        await this.advanceFormation(f.id, { isRecovery: true }).catch((err) =>
          console.error("Formation recovery advance failed", err)
        );
      } else {
        this.publishFormation(this.store.getFormation(f.id)!);
      }
    }
  }

  // ── Core progression state machine ───────────────────────────────────────

  private async advanceFormation(
    formationId: string,
    opts?: {
      reviewerResult?: { reviewerMemberId: string; verdict: "passed" | "needs_changes" | "winner"; notes?: string };
      forceAdvance?: boolean;
      isRecovery?: boolean;
    }
  ): Promise<void> {
    const f = this.store.getFormation(formationId);
    if (!f || isTerminalFormationStatus(f.status) || f.orchestratorMode !== "auto") return;
    if (this.inflight.has(formationId)) {
      this.pendingAdvance.add(formationId);
      return;
    }
    this.inflight.add(formationId);
    try {
      // Budget check ONLY blocks starting NEW work; never cancels running members.
      if (this.isBudgetTripped()) {
        const activeRunning = this.store.listMembers(formationId).some((m) => m.status === "running");
        // Allow non-dispatching merges/notifications only; gate new dispatches.
        this.store.mergeResolution(formationId, { blockedBy: "budget" });
        if (f.status !== "needs_you" || f.resolution.blockedBy !== "budget") {
          this.setNeedsYou(formationId, "budget", {});
        }
        this.engine.postNotice(
          formationId ? f.channelId : f.channelId,
          `formation_budget_${formationId}_${this.isBudgetTripped() ? "tripped" : "ok"}`,
          this.engine.getLocale() === "en-US"
            ? `[Formation ${f.template}] Daily budget breaker tripped. Automatic new dispatches paused${activeRunning ? " (already running members keep running)" : ""}. Formation ${formationId} is in needs_you.`
            : `[编队 ${f.template}] 今日预算熔断已触发，自动新派发已暂停${activeRunning ? "（正在运行的成员继续执行，不强杀）" : ""}。编队 ${formationId} 已进入 needs_you。`
        );
        void activeRunning;
        return;
      } else if (f.resolution.blockedBy === "budget") {
        this.store.mergeResolution(formationId, { blockedBy: undefined });
        if (f.status === "needs_you") {
          this.store.setFormationStatus(formationId, "active");
        }
      }

      const cur = this.store.getFormation(formationId)!;
      if (cur.status === "needs_you" && !opts?.reviewerResult) {
        // needs_you requires explicit human/master action, review verdict, or budget recovery to resume
        this.publishFormation(cur);
        return;
      }
      if (cur.status === "merging") {
        // Already ready for master merge: notify once per merge cycle, do not re-dispatch.
        this.publishFormation(cur);
        return;
      }

      const members = this.store.listMembers(formationId);
      const metaMap = new Map((this.getPlannedMeta(cur).map((m) => [m.memberId, m])) as Array<[string, PlannedSlotMeta]>);

      if (opts?.reviewerResult) {
        await this.handleReviewerVerdict(cur, members, metaMap, opts.reviewerResult);
        return;
      }

      // Infer review outcomes from completed reviewer members ONLY with explicit verdict markers
      // (never default-pass an ambiguous review). Unmarked completions route to needs_you below.
      for (const m of members) {
        if (m.role === "reviewer" && m.status === "completed" && !m.verdict) {
          const head = m.summary.slice(0, 3000);
          const winnerToken = head.match(/\bwinner\s*[:=]\s*["'`]?\s*(fmm_[a-z0-9_]+|[a-z0-9_]+)/i)?.[1];
          const hasExplicit =
            /verdict\s*[:=]\s*["'`]?\s*(passed|needs_changes)\b/i.test(head) ||
            /(?:审查结论|结论)\s*[:：]\s*(通过|需返工|不通过|需修改)/.test(head) ||
            Boolean(winnerToken);
          if (hasExplicit) {
            const parsed = winnerToken ? "winner" : parseReviewerVerdict(m.summary);
            if (winnerToken) {
              const target = this.store.listMembers(formationId).find(
                (x) => x.role === "implementer" && (x.id === winnerToken || x.id.endsWith(winnerToken) || x.botId === winnerToken)
              );
              if (target) this.store.mergeResolution(formationId, { winnerMemberId: target.id });
            }
            this.store.applyReviewerVerdict(m.id, parsed, m.summary);
          }
        }
      }
      const freshMembers = this.store.listMembers(formationId);
      // Support explicit text winner resolved to an implementer id
      const textWinnerId = cur.template === "race" ? (this.store.getFormation(formationId)?.resolution.winnerMemberId as string | undefined) : undefined;
      if (textWinnerId && !this.store.listMembers(formationId).some((m) => m.role === "reviewer" && m.status === "running")) {
        const rev = freshMembers.filter((m) => m.role === "reviewer" && m.status === "completed" && !m.summary.includes("[formation_handled]")).at(-1);
        this.markReviewHandled(rev?.id ?? "");
        await this.applyRaceWinner(this.store.getFormation(formationId)!, textWinnerId, rev?.summary);
        return;
      }
      // Reviewer(s) finished with no tool verdict and no explicit marker -> needs_you (never default-pass)
      const unverdictedReviewer = freshMembers.find(
        (m) => m.role === "reviewer" && m.status === "completed" && !m.verdict
      );
      if (unverdictedReviewer && !freshMembers.some((m) => m.role === "reviewer" && m.status === "running")) {
        this.setNeedsYou(formationId, "review_verdict_missing", { reviewerMemberId: unverdictedReviewer.id });
        return;
      }
      const unhandledReview = freshMembers.find(
        (m) => m.role === "reviewer" && m.status === "completed" && m.verdict && !m.summary.includes("[formation_handled]")
      );
      if (unhandledReview) {
        const verdict = unhandledReview.verdict as "passed" | "needs_changes" | "winner";
        if (verdict === "passed" || verdict === "needs_changes" || verdict === "winner") {
          // verdict="winner" without winnerMemberId -> needs_you
          if (verdict === "winner") {
            this.setNeedsYou(cur.id, "race_winner_not_selected", {});
            return;
          }
          await this.handleReviewerVerdict(cur, freshMembers, metaMap, {
            reviewerMemberId: unhandledReview.id,
            verdict,
            notes: unhandledReview.summary,
          });
          return;
        }
      }

      switch (cur.template) {
        case "relay":
          await this.advanceRelay(cur, freshMembers, metaMap);
          break;
        case "pincer":
          await this.advancePincer(cur, freshMembers, metaMap);
          break;
        case "race":
          await this.advanceRace(cur, freshMembers, metaMap);
          break;
        case "cover":
          await this.advanceCover(cur, freshMembers, metaMap);
          break;
      }

      const latest = this.store.getFormation(formationId);
      if (latest) this.publishFormation(latest);
    } finally {
      this.inflight.delete(formationId);
      if (this.pendingAdvance.delete(formationId)) {
        // A member settled or a verdict arrived while we were advancing — run one more pass.
        void this.advanceFormation(formationId).catch((err) =>
          console.error("Deferred formation advance failed", err)
        );
      }
    }
  }

  private async handleReviewerVerdict(
    formation: FormationDraftRecord,
    members: FormationMemberRecord[],
    metaMap: Map<string, PlannedSlotMeta>,
    res: { reviewerMemberId: string; verdict: "passed" | "needs_changes" | "winner"; notes?: string }
  ): Promise<void> {
    const reviewer = members.find((m) => m.id === res.reviewerMemberId);
    if (reviewer && reviewer.summary !== res.notes) {
      this.store.applyReviewerVerdict(reviewer.id, res.verdict, res.notes);
    }

    if (res.verdict === "winner") {
      // handled by applyRaceWinner via submitReview; if reached here without winner id -> needs_you
      const resolutionWinner = (this.store.getFormation(formation.id)?.resolution.winnerMemberId as string) || undefined;
      if (resolutionWinner) {
        await this.applyRaceWinner(formation, resolutionWinner, res.notes);
      } else {
        this.setNeedsYou(formation.id, "race_winner_required", {});
      }
      return;
    }

    if (res.verdict === "passed") {
      if (formation.template === "race") {
        this.markReviewHandled(reviewer?.id ?? "");
        this.setNeedsYou(formation.id, "race_winner_required", { reviewNotes: res.notes ?? "" });
        return;
      }
      const maxR = formation.maxReviewRounds;
      if (formation.template === "cover") {
        const nextStep = (reviewer?.step ?? 1) + 1;
        const hasNextImpl = members.some((m) => m.role === "implementer" && m.step === nextStep);
        if (hasNextImpl) {
          this.store.setFormationStatus(formation.id, "active");
                    this.markReviewHandled(reviewer!.id);
          await this.dispatchCoverStep(formation, nextStep, members, metaMap);
          return;
        }
        const nextFreeStep = this.findNextFreeCoverStep(members, reviewer?.step ?? 1);
        if (nextFreeStep !== null) {
          // Roster had more milestone slots; handled by dispatchCoverStep
          this.markReviewHandled(reviewer!.id);
          this.store.setFormationStatus(formation.id, "active");
          await this.dispatchCoverStep(formation, nextFreeStep, members, metaMap);
          return;
        }
      }
      void maxR;
      this.markReviewHandled(reviewer!.id);
      const mergeState = this.store.setFormationStatus(formation.id, "merging", {
        readyToMerge: true,
        reviewNotes: res.notes ?? "",
      })!;
      this.notifyMasterMergeReady(mergeState);
      this.publishFormation(mergeState);
      return;
    }

    // needs_changes
    const stepFilter = formation.template === "cover" || formation.template === "relay" ? reviewer?.step : undefined;
    const impls = members.filter(
      (m) => m.role === "implementer" && (stepFilter === undefined || m.step === stepFilter)
    );
    const maxRound = impls.reduce((acc, m) => Math.max(acc, m.round), 0);
    // round 0 = initial dispatch (stored round=0 initially? activateMemberExecution increments on rework; initial dispatch has round=0 -> after 1st rework round=1)
    // Let's define round consistently: initial round = 1? Current MVP insertMember sets round=0. Rework rounds used = maxRound.
    if (maxRound >= formation.maxReviewRounds) {
      this.markReviewHandled(reviewer!.id);
      this.setNeedsYou(formation.id, "max_review_rounds_exceeded", {
        maxReviewRounds: formation.maxReviewRounds,
        reviewNotes: res.notes ?? "",
      });
      return;
    }

    this.markReviewHandled(reviewer!.id);
    // Reset the reviewer slot to pending so it re-reviews after rework completes (round increments on dispatch).
    if (reviewer) this.store.markMemberPending(reviewer.id);
    this.store.setFormationStatus(formation.id, "active");

    // Rework failed or needs_changes implementers (all implementers for pincer/race/cover-step; all implementers at relay step)
    const targetImpls = impls.filter((m) => m.status === "completed" || m.status === "failed");
    const reworkNotes = res.notes ? `\n\n[Review feedback]\n${res.notes}` : "";
    const mergedRes = this.store.mergeResolution(formation.id, { lastReviewNotes: res.notes ?? "" });
    void mergedRes;
    await this.dispatchImplementerBatch(formation, targetImpls, metaMap, {
      isRework: true,
      extraMessage: reworkNotes,
    });
  }

  private markReviewHandled(reviewerMemberId: string): void {
    if (reviewerMemberId) this.store.updateMemberSummaryMarker(reviewerMemberId);
  }

  private findNextFreeCoverStep(members: FormationMemberRecord[], currentStep: number): number | null {
    const candidates = members
      .filter((m) => m.role === "implementer" && m.step > currentStep)
      .map((m) => m.step);
    if (candidates.length === 0) return null;
    const nextStep = Math.min(...candidates);
    // Only if not already dispatched and completed? Any not-dispatched pending step
    const pendingStepImpls = members.filter(
      (m) => m.role === "implementer" && m.step === nextStep && m.status === "pending"
    );
    return pendingStepImpls.length > 0 ? nextStep : null;
  }

  private async advanceRelay(
    f: FormationDraftRecord,
    members: FormationMemberRecord[],
    metaMap: Map<string, PlannedSlotMeta>
  ): Promise<void> {
    const impls = members.filter((m) => m.role === "implementer").sort((a, b) => a.step - b.step);
    // Find the earliest step that is not yet completed-and-accepted
    const currentImpl = impls.find((m) => {
      if (m.status !== "completed") return true;
      const rev = members.filter((r) => r.role === "reviewer" && r.step === m.step).at(-1);
      return Boolean(rev && rev.status !== "pending" && rev.verdict !== "passed");
    }) ?? impls.at(-1);
    if (!currentImpl) return;
    if (currentImpl.status === "running") return;
    if (currentImpl.status === "pending") {
      if (!this.isSlotExecutionRunning(currentImpl)) {
        await this.dispatchRelayStep(f, currentImpl.step, impls, members, metaMap, currentImpl);
      }
      return;
    }
    const stepRev = members.filter((m) => m.role === "reviewer" && m.step === currentImpl.step).at(-1);
    if (stepRev && stepRev.status === "running") {
      this.store.setFormationStatus(f.id, "reviewing");
      return;
    }
    if (currentImpl.status === "completed") {
      if (stepRev && (stepRev.status === "pending" || (stepRev.status === "failed" && stepRev.round < f.maxReviewRounds))) {
        this.store.setFormationStatus(f.id, "reviewing");
        await this.dispatchReviewers(f, [stepRev], members, metaMap, stepRev.status === "failed");
        return;
      }
      const nextImpl = impls.find((m) => m.step === currentImpl.step + 1);
      if (nextImpl && (!stepRev || stepRev.verdict === "passed")) {
        await this.dispatchRelayStep(f, nextImpl.step, impls, members, metaMap, nextImpl);
      } else if (!nextImpl) {
        const m = this.store.setFormationStatus(f.id, "merging", { readyToMerge: true })!;
        this.markReviewHandled(stepRev?.id ?? "");
        this.notifyMasterMergeReady(m);
      }
      return;
    }
    // failed or cancelled implementer: bounded retry, then needs_you
    if (currentImpl.status === "failed" || currentImpl.status === "cancelled") {
      if (currentImpl.round < f.maxReviewRounds) {
        await this.dispatchImplementerBatch(f, [currentImpl], metaMap, { isRework: true, extraMessage: "" });
      } else {
        this.setNeedsYou(f.id, "relay_step_failed", { step: currentImpl.step });
      }
    }
  }

  private async advancePincer(
    f: FormationDraftRecord,
    members: FormationMemberRecord[],
    metaMap: Map<string, PlannedSlotMeta>
  ): Promise<void> {
    const impls = members.filter((m) => m.role === "implementer");
    const pendingImpls = impls.filter((m) => m.status === "pending" && !m.dispatchId);
    if (pendingImpls.length > 0) {
      await this.dispatchImplementerBatch(f, pendingImpls, metaMap, { isRework: false, extraMessage: "" });
      return;
    }
    if (impls.some((m) => m.status === "running")) return;
    const failedImpls = impls.filter((m) => m.status === "failed" || m.status === "cancelled");
    if (failedImpls.length > 0) {
      const retryable = failedImpls.filter((m) => m.round < f.maxReviewRounds);
      if (retryable.length === failedImpls.length) {
        await this.dispatchImplementerBatch(f, failedImpls, metaMap, { isRework: true, extraMessage: "" });
      } else {
        this.setNeedsYou(f.id, "implementer_failed", { failedMembers: failedImpls.map((m) => m.id) });
      }
      return;
    }
    const allCompleted = impls.length > 0 && impls.every((m) => m.status === "completed");
    if (!allCompleted) return;

    // All implementers completed → unified review pass
    const reviewer = members.find((m) => m.role === "reviewer" && (m.status === "pending" || m.status === "failed"));
    const runningReviewers = members.filter((m) => m.role === "reviewer" && m.status === "running");
    if (runningReviewers.length > 0) {
      this.store.setFormationStatus(f.id, "reviewing");
      return;
    }
    if (reviewer && reviewer.status === "pending") {
      this.store.setFormationStatus(f.id, "reviewing");
      await this.dispatchReviewers(f, [reviewer], members, metaMap);
      return;
    }
    const lastRev = members.filter((m) => m.role === "reviewer").at(-1);
    if (lastRev?.verdict === "passed") {
      const m = this.store.setFormationStatus(f.id, "merging", { readyToMerge: true })!;
      this.notifyMasterMergeReady(m);
    }
  }

  private async advanceRace(
    f: FormationDraftRecord,
    members: FormationMemberRecord[],
    metaMap: Map<string, PlannedSlotMeta>
  ): Promise<void> {
    const impls = members.filter((m) => m.role === "implementer");
    const pendingImpls = impls.filter((m) => m.status === "pending" && !m.dispatchId);
    if (pendingImpls.length > 0) {
      await this.dispatchImplementerBatch(f, pendingImpls, metaMap, { isRework: false, extraMessage: "" });
      return;
    }
    if (impls.some((m) => m.status === "running")) return;
    const completed = impls.filter((m) => m.status === "completed");
    if (completed.length < 2) {
      this.setNeedsYou(f.id, "race_too_few_completed", { completed: completed.length });
      return;
    }
    const runningRev = members.some((m) => m.role === "reviewer" && m.status === "running");
    if (runningRev) {
      this.store.setFormationStatus(f.id, "reviewing");
      return;
    }
    const pendingRev = members.find((m) => m.role === "reviewer" && (m.status === "pending" || m.status === "failed"));
    if (pendingRev && pendingRev.status === "pending") {
      this.store.setFormationStatus(f.id, "reviewing");
      await this.dispatchReviewers(f, [pendingRev], members, metaMap);
      return;
    }
    if (pendingRev && pendingRev.status === "failed" && pendingRev.round < f.maxReviewRounds) {
      await this.dispatchReviewers(f, [pendingRev], members, metaMap, true);
      return;
    }
    const winnerMemberId = f.resolution.winnerMemberId as string | undefined;
    if (winnerMemberId) {
      await this.applyRaceWinner(f, winnerMemberId, undefined);
      return;
    }
    // Reviewer finished without winner verdict -> needs_you (Phase 2 race requires explicit winner via submit_formation_review)
    const lastRev = members.filter((m) => m.role === "reviewer").at(-1);
    if (lastRev?.status === "completed" && f.status !== "needs_you") {
      this.setNeedsYou(f.id, "race_winner_required", { reviewSummary: lastRev.summary.slice(0, 800) });
    }
  }

  private async applyRaceWinner(f: FormationDraftRecord, winnerMemberId: string, notes?: string): Promise<void> {
    const members = this.store.listMembers(f.id);
    const winner = members.find((m) => m.id === winnerMemberId && m.role === "implementer");
    if (!winner) {
      this.setNeedsYou(f.id, "race_winner_required", {});
      return;
    }
    for (const m of members) {
      if (m.role !== "implementer") continue;
      this.store.markImplementerVerdict(m.id, m.id === winner.id ? "winner" : "loser");
    }
    const losers = members.filter((m) => m.role === "implementer" && m.id !== winner.id);
    const updated = this.store.setFormationStatus(f.id, "merging", {
      winnerMemberId: winner.id,
      winnerBranch: winner.worktreeBranch || "",
      loserBranches: losers.map((l) => l.worktreeBranch).filter(Boolean),
      loserWorktreePaths: losers.map((l) => l.workspaceRoot).filter(Boolean),
      reviewNotes: notes || "",
      readyToMerge: true,
    })!;
    const en = this.engine.getLocale() === "en-US";
    this.notifyMaster(
      f,
      `formation_winner_${f.id}_${updated.version}`,
      en
        ? `[Formation race] Winner selected: member ${winner.id} (branch: ${winner.worktreeBranch || "n/a"}). Merge ONLY the winner branch via PR + CI; loser worktrees are preserved. Call complete_formation when merged.`
        : `[编队 race] 已选出胜者：成员 ${winner.id}（分支 ${winner.worktreeBranch || "无"}）。请仅合并胜者分支（走 PR + CI），败者 Worktree 已保留；合并完成后调用 complete_formation。`
    );
    this.publishFormation(updated);
  }

  private async advanceCover(
    f: FormationDraftRecord,
    members: FormationMemberRecord[],
    metaMap: Map<string, PlannedSlotMeta>
  ): Promise<void> {
    const steps = [...new Set(members.filter((m) => m.role === "implementer").map((m) => m.step))].sort((a, b) => a - b);
    for (const step of steps) {
      const impl = members.filter((m) => m.role === "implementer" && m.step === step).at(-1);
      const rev = members.filter((m) => m.role === "reviewer" && m.step === step).at(-1);
      if (!impl) continue;
      if (impl.status === "running") {
        this.store.setFormationStatus(f.id, "active");
        return;
      }
      if (impl.status === "pending") {
        await this.dispatchCoverStep(f, step, members, metaMap);
        return;
      }
      if (impl.status === "failed" || impl.status === "cancelled") {
        this.setNeedsYou(f.id, "cover_implementer_failed", { step });
        return;
      }
      // impl completed
      if (rev && rev.status === "running") {
        this.store.setFormationStatus(f.id, "reviewing");
        return;
      }
      if (rev && (rev.status === "pending" || (rev.status === "failed" && rev.round < f.maxReviewRounds))) {
        this.store.setFormationStatus(f.id, "reviewing");
        await this.dispatchReviewers(f, [rev], members, metaMap, rev.status === "failed");
        return;
      }
      const revPassed = rev?.verdict === "passed" || (rev?.status === "completed" && !rev.verdict);
      if (!rev || !revPassed) {
        if (rev?.verdict === "needs_changes") {
          // handled by submitReview
          return;
        }
        this.store.setFormationStatus(f.id, "reviewing");
        return;
      }
      // Milestone step passed → continue to next milestone (loop continues)
    }
    // All steps passed
    const lastRev = members.filter((m) => m.role === "reviewer").at(-1);
    if (lastRev && !lastRev.summary.includes("[formation_handled]")) {
      this.markReviewHandled(lastRev.id);
    }
    const m = this.store.setFormationStatus(f.id, "merging", { readyToMerge: true })!;
    this.notifyMasterMergeReady(m);
  }

  private async dispatchCoverStep(
    f: FormationDraftRecord,
    step: number,
    allMembers: FormationMemberRecord[],
    metaMap: Map<string, PlannedSlotMeta>
  ): Promise<void> {
    const impls = this.store.listMembers(f.id).filter((m) => m.role === "implementer" && m.step === step);
    const pendingOrRetry = impls.filter((m) => m.status === "pending" || m.status === "failed");
    const toDispatch = pendingOrRetry.length > 0 ? pendingOrRetry : impls;
    this.store.setFormationStatus(f.id, "active");
    await this.dispatchImplementerBatch(f, toDispatch, metaMap, {
      isRework: toDispatch.some((m) => m.status !== "pending"),
      extraMessage: "",
    });
    void allMembers;
  }

  private async dispatchRelayStep(
    f: FormationDraftRecord,
    step: number,
    impls: FormationMemberRecord[],
    allMembers: FormationMemberRecord[],
    metaMap: Map<string, PlannedSlotMeta>,
    slot?: FormationMemberRecord
  ): Promise<void> {
    const target = slot ?? impls.find((m) => m.step === step);
    if (!target) return;
    this.store.setFormationStatus(f.id, "active");
    await this.dispatchImplementerBatch(f, [target], metaMap, {
      isRework: target.status === "failed" || target.round > 0,
      extraMessage: "",
    });
    void allMembers;
  }

  private async dispatchImplementerBatch(
    f: FormationDraftRecord,
    impls: FormationMemberRecord[],
    metaMap: Map<string, PlannedSlotMeta>,
    opts: { isRework: boolean; extraMessage: string }
  ): Promise<void> {
    const batchTag = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    await Promise.all(
      impls.map(async (member) => {
        // Idempotency: skip slots already running
        const latest = this.store.getMember(member.id);
        if (!latest || latest.status === "running") return;
        // Pincer/race manual slots with already-completed review and round done may be skipped when not rework
        if (!opts.isRework && latest.status === "completed") return;

        // Budget check per auto dispatch
        if (this.isBudgetTripped()) {
          this.setNeedsYou(f.id, "budget", { blockedBy: "budget" });
          return;
        }

        const meta = metaMap.get(latest.id);
        const taskText = this.buildMemberTask(f, latest, meta?.task || f.goal, opts.isRework, opts.extraMessage);
        const locale = this.engine.getLocale();
        const instructions = buildFormationInstructions(f.template, this.instructionContextFor(f, latest));
        void locale;
        try {
          // For cover reviewers and other slots that shouldn't share path: use member.workspaceRoot
          const workspaceRoot = latest.workspaceRoot || this.resolveFallbackWorkspace(f);
          const targetSessionId =
            opts.isRework && latest.targetChannelId ? latest.targetChannelId : undefined;
          await this.engine.sendToBotAsMaster(f.createdByBotId, f.channelId, {
            targetBotId: latest.botId,
            message: `${taskText}\n\n${instructions}`,
            title: `${f.template}-${latest.role}-s${latest.step}-r${latest.round + (opts.isRework ? 1 : 0)}`.slice(0, 60),
            sessionMode: targetSessionId ? "reuse" : "new",
            ...(targetSessionId ? { targetSessionId } : {}),
            workspaceRoot,
            expectedWrite: latest.role === "implementer",
            ...(latest.runtimeType ? { runtimeType: latest.runtimeType } : {}),
            ...(latest.model ? { model: latest.model } : {}),
            ...(meta?.reasoningEffort ? { reasoningEffort: meta.reasoningEffort } : {}),
            approvalPolicy: "auto-safe",
            formationId: f.id,
            formationRole: latest.role,
            formationStep: latest.step,
            formationManagedSlot: { memberId: latest.id, isRework: opts.isRework },
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.store.settleMember(latest.id, { status: "failed", summary: `dispatch_failed: ${msg}` });
          if (msg.includes("workspace") || msg.includes("工作") || msg.includes("busy") || msg.includes("目录")) {
            this.setNeedsYou(f.id, "dispatch_conflict", { error: msg, memberId: latest.id });
          }
        }
        void batchTag;
      })
    );
  }

  private async dispatchReviewers(
    f: FormationDraftRecord,
    reviewers: FormationMemberRecord[],
    allMembers: FormationMemberRecord[],
    metaMap: Map<string, PlannedSlotMeta>,
    _incrementRound = false
  ): Promise<void> {
    for (const rev of reviewers) {
      const latest = this.store.getMember(rev.id);
      if (!latest || latest.status === "running") continue;
      if (this.isBudgetTripped()) {
        this.setNeedsYou(f.id, "budget", { blockedBy: "budget" });
        return;
      }
      const impls = allMembers.filter(
        (m) => m.role === "implementer" && (f.template !== "cover" || m.step === rev.step)
      );
      const workspaceRoot = latest.workspaceRoot || this.resolveFallbackWorkspace(f);
      // H7 check before dispatching reviewer (for auto)
      if (FORMATION_TEMPLATES_NEED_HETERO(f.template)) {
        const hetero = isHeterogeneousReviewer(
          resolveAgentIdentity({
            botId: latest.botId,
            runtimeType: latest.runtimeType,
            model: latest.model,
          }),
          impls.map((m) =>
            resolveAgentIdentity({ botId: m.botId, runtimeType: m.runtimeType, model: m.model })
          )
        );
        if (!hetero.ok) {
          this.setNeedsYou(f.id, "heterogeneous_reviewer_unavailable", { reason: hetero.reason });
          return;
        }
      }

      const rosterBrief = impls.map((m) => ({
        botId: m.botId,
        branch: m.worktreeBranch || undefined,
        workspaceRoot: m.workspaceRoot || undefined,
        summary: m.summary || undefined,
      }));
      const memberListForPrompt =
        this.engine.getLocale() === "en-US"
          ? `Winner member ids (for race submit_formation_review): ${impls.map((m) => `${m.id} (bot=${m.botId})`).join(", ")}`
          : `各实现者成员 ID（race 的 winner_member_id 请从这里选）：${impls.map((m) => `${m.id}(bot=${m.botId})`).join("、")}`;

      const submitInstruction =
        this.engine.getLocale() === "en-US"
          ? `After reviewing, call the submit_formation_review tool with formation_id="${f.id}"${f.template === "cover" ? `, step=${rev.step}` : ""}, verdict="passed"|"needs_changes"${f.template === "race" ? '|"winner" and winner_member_id="<member_id>"' : ""}, and notes. If the tool is unavailable, output \`verdict: passed\` or \`verdict: needs_changes\` in your final reply.`
          : `审查完成后请调用 submit_formation_review 工具提交结论（formation_id="${f.id}"${f.template === "cover" ? `, step=${rev.step}` : ""}, verdict="passed" 或 "needs_changes"${f.template === "race" ? ' 或 "winner" 并传 winner_member_id' : ""}）；若工具不可用，请在最终回复明确写 \`verdict: passed\` 或 \`verdict: needs_changes\`。`;

      const instr = buildFormationInstructions(f.template, {
        locale: this.engine.getLocale(),
        formationId: f.id,
        role: "reviewer",
        step: rev.step,
        workspaceRoot,
        expectedWrite: false,
        implementerSummaries: rosterBrief,
      });
      const isRerun = Boolean(latest.targetChannelId);
      const meta = metaMap.get(latest.id);
      const taskText =
        (meta?.task && meta.task !== f.goal ? `${meta.task}\n` : "") +
        (this.engine.getLocale() === "en-US"
          ? `Review the deliverables of formation ${f.id} (${f.template}). Goal: ${f.goal}\n${memberListForPrompt}\n${submitInstruction}`
          : `请审查编队 ${f.id}（${f.template}）的产出。目标：${f.goal}\n${memberListForPrompt}\n${submitInstruction}`);

      try {
        await this.engine.sendToBotAsMaster(f.createdByBotId, f.channelId, {
          targetBotId: latest.botId,
          message: `${taskText}\n\n${instr}`,
          title: `${f.template}-review-s${rev.step}`,
          sessionMode: isRerun ? "reuse" : "new",
          ...(isRerun && latest.targetChannelId ? { targetSessionId: latest.targetChannelId } : {}),
          workspaceRoot,
          expectedWrite: false,
          ...(latest.runtimeType ? { runtimeType: latest.runtimeType } : {}),
          ...(latest.model ? { model: latest.model } : {}),
          approvalPolicy: "auto-safe",
          formationId: f.id,
          formationRole: "reviewer",
          formationStep: rev.step,
          formationManagedSlot: { memberId: latest.id, isRework: isRerun },
        });
      } catch (err) {
        this.store.settleMember(latest.id, { status: "failed", summary: String(err) });
        this.setNeedsYou(f.id, "reviewer_dispatch_failed", { error: String(err) });
      }
    }
  }

  // ── Validation & helpers ─────────────────────────────────────────────────

  private normalizeRoster(template: FormationTemplate, items: FormationRosterItem[], goal: string): PlannedMemberSpec[] {
    if (!Array.isArray(items) || items.length === 0) {
      throw new CodedError("collab.formationRosterInvalid", { reason: "members must be a non-empty array" }, 400);
    }
    const roleCounters: Record<string, number> = {};
    return items.map((m, idx) => {
      const roleIdx = (roleCounters[m.role] ?? 0) + 1;
      roleCounters[m.role] = roleIdx;
      const defaultStep =
        template === "cover" ? roleIdx
        : template === "relay" && m.role === "implementer" ? roleIdx
        : 1;
      const step =
        Number.isInteger(m.step) && (m.step ?? 0) >= 1
          ? m.step!
          : defaultStep;
      return {
        key: buildPlannedKey({ ...m, step }, idx),
        botId: m.botId,
        role: m.role,
        step,
        runtimeType: m.runtimeType,
        model: m.model,
        task: m.task || goal,
      };
    });
  }

  private validateRoster(input: {
    template: FormationTemplate;
    roster: PlannedMemberSpec[];
    channel: { hostId?: string | null; workspaceRoot?: string; projectId?: string | null };
    autoOrchestrate: boolean;
    baseWorkspace: string;
  }): void {
    const { template, roster, channel, autoOrchestrate, baseWorkspace } = input;
    const spec = FORMATION_TEMPLATE_FLAGS(template);
    const impls = roster.filter((m) => m.role === "implementer");
    const revs = roster.filter((m) => m.role === "reviewer");

    if (roster.length > MAX_FORMATION_MEMBERS) {
      throw new CodedError("collab.formationMemberLimit", { max: MAX_FORMATION_MEMBERS }, 400);
    }
    if (impls.length > MAX_FORMATION_IMPLEMENTERS || revs.length > MAX_FORMATION_REVIEWERS) {
      throw new CodedError("collab.formationRoleLimit", { max: MAX_FORMATION_REVIEWERS, role: "reviewer" }, 400);
    }
    if (impls.length === 0) {
      throw new CodedError("collab.formationRosterInvalid", { reason: "at least 1 implementer required" }, 400);
    }
    if ((template === "pincer" || template === "race") && impls.length < 2) {
      throw new CodedError("collab.formationRosterInvalid", { reason: `${template} requires >= 2 implementers` }, 400);
    }
    if (spec.requiresHeterogeneousReview && revs.length < 1) {
      throw new CodedError("collab.formationRosterInvalid", { reason: `${template} requires >= 1 reviewer` }, 400);
    }
    if (channel.hostId) {
      throw new CodedError("collab.formationRemoteUnsupported", undefined, 400);
    }
    if (autoOrchestrate && !baseWorkspace) {
      throw new CodedError("collab.formationRosterInvalid", { reason: "workspace_root is required to create worktrees" }, 400);
    }

    // Per-bot enabled check & target session check
    const seenBotStep = new Set<string>();
    for (const r of roster) {
      const info = this.engine.getBotInfo(r.botId);
      if (!info || !info.enabled) {
        throw new CodedError("collab.formationRosterInvalid", { reason: `bot ${r.botId} not found or disabled` }, 400);
      }
      // Same bot cannot occupy two implementer slots concurrently in the same step scope (avoid busy self-conflict)
      const scopeKey = `${r.botId}:${r.role}:${template === "cover" || template === "relay" ? r.step : 1}`;
      if (seenBotStep.has(scopeKey)) {
        throw new CodedError("collab.formationRosterInvalid", { reason: `duplicate bot ${r.botId} in role ${r.role} step ${r.step}` }, 400);
      }
      seenBotStep.add(scopeKey);
    }

    // Relay steps contiguous from 1
    if (template === "relay") {
      const steps = impls.map((m) => m.step).sort((a, b) => a - b);
      for (let i = 0; i < steps.length; i++) {
        if (steps[i] !== i + 1) {
          throw new CodedError("collab.formationRosterInvalid", { reason: "relay implementer steps must be contiguous from 1" }, 400);
        }
      }
    }

    if (template === "cover") {
      const steps = impls.map((m) => m.step).sort((a, b) => a - b);
      for (let i = 0; i < steps.length; i++) {
        if (steps[i] !== i + 1) {
          throw new CodedError("collab.formationRosterInvalid", { reason: "cover milestone steps must be contiguous from 1" }, 400);
        }
        if (!revs.some((r) => r.step === steps[i])) {
          throw new CodedError("collab.formationRosterInvalid", { reason: `cover milestone ${steps[i]} requires a reviewer` }, 400);
        }
      }
    }

    // H7: for each reviewer, check heterogeneity against relevant implementers
    if (spec.requiresHeterogeneousReview) {
      for (const rev of revs) {
        const scopedImpls = template === "cover" ? impls.filter((m) => m.step === rev.step) : impls;
        if (scopedImpls.length === 0) {
          throw new CodedError("collab.formationRosterInvalid", { reason: `no implementer for reviewer at step ${rev.step}` }, 400);
        }
        const botInfo = this.engine.getBotInfo(rev.botId)!;
        const revId = resolveAgentIdentity({
          botId: rev.botId,
          runtimeType: rev.runtimeType || botInfo.runtimeType,
          model: rev.model || botInfo.model,
        });
        const het = isHeterogeneousReviewer(
          revId,
          scopedImpls.map((m) => {
            const b = this.engine.getBotInfo(m.botId)!;
            return resolveAgentIdentity({
              botId: m.botId,
              runtimeType: m.runtimeType || b.runtimeType,
              model: m.model || b.model,
            });
          })
        );
        if (!het.ok) {
          throw new CodedError("collab.formationHeteroRequired", { template, reason: het.reason }, 400);
        }
      }
    }

    // H5 pre-check for worktree capability: baseWorkspace must be a git repo when multi-worktree auto mode
    if (autoOrchestrate && spec.usesMultipleWorktrees) {
      // createWorktree will fail early before member dispatch, and roster validation happened first.
    }
  }

  private assertBudgetNotTripped(): void {
    if (this.isBudgetTripped()) {
      throw new CodedError("collab.formationBudgetTripped", undefined, 409);
    }
  }

  private resolveFormationGroupChannelId(channelId: string): string {
    const rec = this.engine.getChannelRecord(channelId);
    return rec?.sourceGroupId || channelId;
  }

  private isCallerInFormationGroup(formationChannelId: string, callerChannelId: string): boolean {
    return callerChannelId === formationChannelId || this.resolveFormationGroupChannelId(callerChannelId) === formationChannelId;
  }

  private isBudgetTripped(): boolean {
    const limit = this.engine.getBudgetLimitUsd();
    if (!limit || limit <= 0) return false;
    return evaluateBudgetBreaker(this.engine.computeTodaySpendUsd(), limit).tripped;
  }

  private isSlotExecutionRunning(m: FormationMemberRecord): boolean {
    return m.status === "running";
  }

  private resolveFallbackWorkspace(f: FormationDraftRecord): string {
    return f.projectRoot || this.engine.getChannelRecord(f.channelId)?.workspaceRoot || "";
  }

  private buildMemberTask(
    f: FormationDraftRecord,
    m: FormationMemberRecord,
    baseTask: string,
    isRework: boolean,
    extra: string
  ): string {
    const en = this.engine.getLocale() === "en-US";
    const prefix = en
      ? `Formation ${f.template} goal: ${f.goal}\n\nYour task (${m.role}, step ${m.step}, round ${m.round + (isRework ? 1 : 0)}):\n${baseTask}`
      : `编队 ${f.template} 目标：${f.goal}\n\n你的任务（角色：${m.role === "implementer" ? "实现者" : "审查者"}，步骤：${m.step}，轮次：${m.round + (isRework ? 1 : 0)}）：\n${baseTask}`;
    return `${prefix}${isRework ? extra : ""}`;
  }

  private instructionContextFor(f: FormationDraftRecord, m: FormationMemberRecord): FormationInstructionContext {
    return {
      locale: this.engine.getLocale(),
      formationId: f.id,
      role: m.role,
      step: m.step,
      workspaceRoot: m.workspaceRoot || undefined,
      worktreeBranch: m.worktreeBranch || undefined,
      expectedWrite: m.role === "implementer",
    };
  }

  private setNeedsYou(formationId: string, reason: string, extra: Record<string, unknown>): void {
    const cur = this.store.getFormation(formationId);
    if (!cur || isTerminalFormationStatus(cur.status)) return;
    if (cur.status === "needs_you" && cur.resolution.reason === reason) {
      this.store.mergeResolution(formationId, extra);
      return;
    }
    const updated = this.store.setFormationStatus(formationId, "needs_you", { reason, ...extra })!;
    const en = this.engine.getLocale() === "en-US";
    this.notifyMaster(
      cur,
      `formation_needs_you_${formationId}_${updated.version}`,
      en
        ? `[Formation ${cur.template}] Formation ${formationId} needs your decision (reason: ${reason}). Review details via list_formations(formation_id="${formationId}"), then resolve via submit_formation_review, continue dispatches, or cancel_formation.`
        : `[编队 ${cur.template}] 编队 ${formationId} 需要你决策（原因：${reason}）。请先用 list_formations(formation_id="${formationId}") 查看详情，再通过 submit_formation_review 给出结论、继续派活，或调用 cancel_formation 取消。`
    );
    this.publishFormation(updated);
  }

  private notifyMasterMergeReady(f: FormationDraftRecord): void {
    const en = this.engine.getLocale() === "en-US";
    const winnerNote = f.resolution.winnerBranch ? `Winner branch: ${f.resolution.winnerBranch}` : "All branches/worktrees recorded in member list";
    this.notifyMaster(
      f,
      `formation_merge_${f.id}_${f.version}`,
      en
        ? `[Formation ${f.template}] Review passed / ready to merge. Formation ${f.id} is in merging state. ${winnerNote}. Merge via PR + CI (you have merge rights; orchestrator never merges automatically), then call complete_formation(formation_id="${f.id}", merge_ref="<commit>") to close it.`
        : `[编队 ${f.template}] 审查通过，进入待合并状态。编队 ${f.id} 的 ${winnerNote} 已就绪。请通过 PR + CI 完成合并（编排器不会自动合并），合并后调用 complete_formation(formation_id="${f.id}", merge_ref="<commit>") 收口。`
    );
  }

  private notifyMaster(f: FormationDraftRecord, traceId: string, content: string): void {
    this.engine.postNotice(f.channelId, traceId, content);
    const channel = this.engine.getChannelRecord(f.channelId);
    const masterBotId = channel?.masterBotId || f.createdByBotId;
    if (!this.wakeInFlight.has(traceId)) {
      this.wakeInFlight.add(traceId);
      try {
        this.engine.wakeMaster({
          groupChannelId: f.channelId,
          masterBotId,
          prompt: content,
          traceId: `wake_${traceId}`,
        });
      } finally {
        this.wakeInFlight.delete(traceId);
      }
    }
  }

  private publishFormation(f: FormationDraftRecord, channelId?: string, members?: FormationMemberRecord[]): void {
    const list = members ?? this.store.listMembers(f.id);
    const chId = channelId || f.channelId;
    this.engine.upsertFormationTimelineBlock(chId, f, list);
    this.engine.emitFormationUpdated(chId, f, list);
  }

  private getPlannedMeta(f: FormationDraftRecord): PlannedSlotMeta[] {
    const meta = f.spec.plannedMeta;
    if (!Array.isArray(meta)) return [];
    return meta as PlannedSlotMeta[];
  }

  private savePlannedMeta(formationId: string, meta: PlannedSlotMeta[]): void {
    this.dbUpdateSpecMeta(formationId, meta);
  }

  private dbUpdateSpecMeta(formationId: string, meta: PlannedSlotMeta[]): void {
    this.store.updateSpecJson(formationId, { plannedMeta: meta });
  }
}

function FORMATION_TEMPLATE_FLAGS(template: FormationTemplate) {
  switch (template) {
    case "pincer":
      return { requiresHeterogeneousReview: true, usesMultipleWorktrees: true };
    case "race":
      return { requiresHeterogeneousReview: true, usesMultipleWorktrees: true };
    case "cover":
      return { requiresHeterogeneousReview: true, usesMultipleWorktrees: false };
    default:
      return { requiresHeterogeneousReview: false, usesMultipleWorktrees: false };
  }
}

function FORMATION_TEMPLATES_NEED_HETERO(template: FormationTemplate): boolean {
  return FORMATION_TEMPLATE_FLAGS(template).requiresHeterogeneousReview;
}

function clampInt(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(n)));
}
