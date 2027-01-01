import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  ACTIVE_FORMATION_STATUSES,
  DEFAULT_FORMATION_MAX_REVIEW_ROUNDS,
  isTerminalFormationStatus,
  type FormationDispatchType,
  type FormationDraftRecord,
  type FormationMemberRecord,
  type FormationMemberStatus,
  type FormationRole,
  type FormationStatus,
  type FormationTemplate,
  type FormationVerdict,
} from "@haoagent/shared";
import { normalizeWorkspacePath } from "./group-execution-helpers.js";

interface FormationRow {
  id: string;
  channel_id: string;
  template: FormationTemplate;
  title: string;
  goal: string;
  status: FormationStatus;
  orchestrator_mode: "manual" | "auto";
  created_by_bot_id: string;
  item_id: string | null;
  project_root: string;
  base_branch: string;
  max_review_rounds: number;
  spec_json: string;
  resolution_json: string;
  version: number;
  created_at: string;
  updated_at: string;
  closed_at: string;
}

interface MemberRow {
  id: string;
  formation_id: string;
  role: FormationRole;
  step: number;
  bot_id: string;
  dispatch_type: FormationDispatchType;
  dispatch_id: string | null;
  subsession_task_id: string | null;
  target_channel_id: string | null;
  runtime_type: string;
  model: string;
  model_family: string;
  hetero_basis_json: string;
  workspace_root: string;
  worktree_branch: string | null;
  expected_write: number;
  status: FormationMemberStatus;
  round: number;
  verdict: FormationVerdict;
  summary: string;
  created_at: string;
  updated_at: string;
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToFormation(row: FormationRow): FormationDraftRecord {
  return {
    id: row.id,
    channelId: row.channel_id,
    template: row.template,
    title: row.title,
    goal: row.goal,
    status: row.status,
    orchestratorMode: row.orchestrator_mode,
    createdByBotId: row.created_by_bot_id,
    itemId: row.item_id,
    projectRoot: row.project_root,
    baseBranch: row.base_branch,
    maxReviewRounds: row.max_review_rounds,
    spec: parseJson<Record<string, unknown>>(row.spec_json, {}),
    resolution: parseJson<Record<string, unknown>>(row.resolution_json, {}),
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at,
  };
}

function rowToMember(row: MemberRow): FormationMemberRecord {
  return {
    id: row.id,
    formationId: row.formation_id,
    role: row.role,
    step: row.step,
    botId: row.bot_id,
    dispatchType: row.dispatch_type,
    dispatchId: row.dispatch_id,
    subsessionTaskId: row.subsession_task_id,
    targetChannelId: row.target_channel_id,
    runtimeType: row.runtime_type,
    model: row.model,
    modelFamily: row.model_family,
    heteroBasis: parseJson<Array<"runtime" | "model_family">>(row.hetero_basis_json, []),
    workspaceRoot: row.workspace_root,
    worktreeBranch: row.worktree_branch,
    expectedWrite: row.expected_write === 1,
    status: row.status,
    round: row.round,
    verdict: row.verdict,
    summary: row.summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CreateFormationInput {
  id?: string;
  channelId: string;
  template: FormationTemplate;
  title?: string;
  goal?: string;
  status?: FormationStatus;
  orchestratorMode?: "manual" | "auto";
  createdByBotId: string;
  itemId?: string | null;
  projectRoot?: string;
  baseBranch?: string;
  maxReviewRounds?: number;
  spec?: Record<string, unknown>;
}

export interface CreateMemberInput {
  id?: string;
  formationId: string;
  role: FormationRole;
  step: number;
  botId: string;
  dispatchType: FormationDispatchType;
  dispatchId?: string | null;
  subsessionTaskId?: string | null;
  targetChannelId?: string | null;
  runtimeType: string;
  model?: string;
  modelFamily?: string;
  heteroBasis?: Array<"runtime" | "model_family">;
  workspaceRoot?: string;
  worktreeBranch?: string | null;
  expectedWrite: boolean;
  status?: FormationMemberStatus;
}

const ACTIVE_MEMBER_STATUSES: readonly FormationMemberStatus[] = ["pending", "running", "rework"];

export class FormationStore {
  constructor(private readonly db: DatabaseSync) {}

  createFormation(input: CreateFormationInput): FormationDraftRecord {
    const now = new Date().toISOString();
    const id = input.id ?? makeId("fmt");
    this.db
      .prepare(
        `INSERT INTO formations
          (id, channel_id, template, title, goal, status, orchestrator_mode, created_by_bot_id,
           item_id, project_root, base_branch, max_review_rounds, spec_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.channelId,
        input.template,
        input.title ?? "",
        input.goal ?? "",
        input.status ?? "active",
        input.orchestratorMode ?? "manual",
        input.createdByBotId,
        input.itemId ?? null,
        input.projectRoot ?? "",
        input.baseBranch ?? "",
        input.maxReviewRounds ?? DEFAULT_FORMATION_MAX_REVIEW_ROUNDS,
        JSON.stringify(input.spec ?? {}),
        now,
        now
      );
    return this.getFormation(id)!;
  }

  getFormation(id: string): FormationDraftRecord | undefined {
    const row = this.db.prepare("SELECT * FROM formations WHERE id = ?").get(id) as FormationRow | undefined;
    return row ? rowToFormation(row) : undefined;
  }

  /** Active (non-terminal) formation for a channel. Q4 = at most one active formation per channel. */
  findActiveForChannel(channelId: string): FormationDraftRecord | undefined {
    const placeholders = ACTIVE_FORMATION_STATUSES.map(() => "?").join(", ");
    const row = this.db
      .prepare(
        `SELECT * FROM formations WHERE channel_id = ? AND status IN (${placeholders})
         ORDER BY updated_at DESC LIMIT 1`
      )
      .get(channelId, ...ACTIVE_FORMATION_STATUSES) as FormationRow | undefined;
    return row ? rowToFormation(row) : undefined;
  }

  listFormations(channelId?: string, limit = 50): FormationDraftRecord[] {
    const rows = channelId
      ? this.db.prepare("SELECT * FROM formations WHERE channel_id = ? ORDER BY created_at DESC LIMIT ?").all(channelId, limit)
      : this.db.prepare("SELECT * FROM formations ORDER BY created_at DESC LIMIT ?").all(limit);
    return (rows as unknown as FormationRow[]).map(rowToFormation);
  }

  listOpenFormations(): FormationDraftRecord[] {
    const placeholders = ACTIVE_FORMATION_STATUSES.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT * FROM formations WHERE status IN (${placeholders}) ORDER BY updated_at ASC`)
      .all(...ACTIVE_FORMATION_STATUSES) as unknown as FormationRow[];
    return rows.map(rowToFormation);
  }

  updateFormationStatus(
    id: string,
    status: FormationStatus,
    options?: { expectedVersion?: number; resolution?: Record<string, unknown>; mergeResolution?: boolean }
  ): FormationDraftRecord | undefined {
    const current = this.getFormation(id);
    if (!current || isTerminalFormationStatus(current.status)) return current;
    if (options?.expectedVersion !== undefined && current.version !== options.expectedVersion) {
      return undefined;
    }
    const now = new Date().toISOString();
    const closedAt = isTerminalFormationStatus(status) ? current.closedAt || now : "";
    const resolution = options?.resolution
      ? options.mergeResolution
        ? { ...current.resolution, ...options.resolution }
        : options.resolution
      : current.resolution;
    const res = this.db
      .prepare(
        `UPDATE formations SET status = ?, resolution_json = ?, updated_at = ?, closed_at = ?, version = version + 1
         WHERE id = ? AND version = ?`
      )
      .run(status, JSON.stringify(resolution), now, closedAt, id, current.version);
    return Number(res.changes) > 0 ? this.getFormation(id) : undefined;
  }

  updateFormationIfVersion(
    id: string,
    expectedVersion: number,
    patch: { status?: FormationStatus; resolution?: Record<string, unknown> }
  ): FormationDraftRecord | undefined {
    const current = this.getFormation(id);
    if (!current || current.version !== expectedVersion || isTerminalFormationStatus(current.status)) return undefined;
    const nextStatus = patch.status ?? current.status;
    const now = new Date().toISOString();
    const closedAt = isTerminalFormationStatus(nextStatus) ? current.closedAt || now : "";
    const res = this.db
      .prepare(
        `UPDATE formations SET status = ?, resolution_json = ?, updated_at = ?, closed_at = ?, version = version + 1
         WHERE id = ? AND version = ?`
      )
      .run(
        nextStatus,
        JSON.stringify(patch.resolution ? { ...current.resolution, ...patch.resolution } : current.resolution),
        now,
        closedAt,
        id,
        expectedVersion
      );
    return Number(res.changes) > 0 ? this.getFormation(id) : undefined;
  }

  /** Atomically claims an untouched draft shell (e.g. from /formation) by version so concurrent creates do not race. */
  claimDraftFormation(
    id: string,
    expectedVersion: number,
    patch: {
      title: string;
      goal: string;
      itemId?: string | null;
      orchestratorMode: "auto" | "manual";
      projectRoot: string;
      maxReviewRounds: number;
      spec: Record<string, unknown>;
    }
  ): FormationDraftRecord | undefined {
    const current = this.getFormation(id);
    const mergedSpec = { ...(current?.spec ?? {}), ...patch.spec };
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE formations SET title = ?, goal = ?, item_id = ?, status = 'active', orchestrator_mode = ?,
           project_root = ?, max_review_rounds = ?, spec_json = ?, updated_at = ?, version = version + 1
         WHERE id = ? AND version = ? AND status = 'draft'`
      )
      .run(
        patch.title, patch.goal, patch.itemId ?? null, patch.orchestratorMode,
        patch.projectRoot, patch.maxReviewRounds, JSON.stringify(mergedSpec),
        now, id, expectedVersion
      );
    return Number(res.changes) > 0 ? this.getFormation(id) : undefined;
  }

  touchFormation(id: string, patch?: { title?: string; goal?: string; itemId?: string }): void {
    this.db
      .prepare(
        `UPDATE formations SET title = COALESCE(?, title), goal = COALESCE(?, goal),
         item_id = COALESCE(?, item_id), updated_at = ? WHERE id = ?`
      )
      .run(patch?.title ?? null, patch?.goal ?? null, patch?.itemId ?? null, new Date().toISOString(), id);
  }

  insertMember(input: CreateMemberInput): FormationMemberRecord {
    const now = new Date().toISOString();
    const id = input.id ?? makeId("fmm");
    this.db
      .prepare(
        `INSERT INTO formation_members
          (id, formation_id, role, step, bot_id, dispatch_type, dispatch_id, subsession_task_id,
           target_channel_id, runtime_type, model, model_family, hetero_basis_json, workspace_root,
           worktree_branch, expected_write, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.formationId,
        input.role,
        input.step,
        input.botId,
        input.dispatchType,
        input.dispatchId ?? null,
        input.subsessionTaskId ?? null,
        input.targetChannelId ?? null,
        input.runtimeType,
        input.model ?? "",
        input.modelFamily ?? "",
        JSON.stringify(input.heteroBasis ?? []),
        input.workspaceRoot ?? "",
        input.worktreeBranch ?? null,
        input.expectedWrite ? 1 : 0,
        input.status ?? "running",
        now,
        now
      );
    this.touchFormation(input.formationId);
    this.recomputeFormationStatus(input.formationId);
    return this.getMember(id)!;
  }

  getMember(id: string): FormationMemberRecord | undefined {
    const row = this.db.prepare("SELECT * FROM formation_members WHERE id = ?").get(id) as MemberRow | undefined;
    return row ? rowToMember(row) : undefined;
  }

  listMembers(formationId: string): FormationMemberRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM formation_members WHERE formation_id = ? ORDER BY rowid ASC")
      .all(formationId) as unknown as MemberRow[];
    return rows.map(rowToMember);
  }

  findMemberByDispatch(dispatchId: string): FormationMemberRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM formation_members WHERE dispatch_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(dispatchId) as MemberRow | undefined;
    return row ? rowToMember(row) : undefined;
  }

  findMemberBySubsessionTask(taskId: string): FormationMemberRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM formation_members WHERE subsession_task_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(taskId) as MemberRow | undefined;
    return row ? rowToMember(row) : undefined;
  }

  listMembersByTargetChannel(targetChannelId: string): FormationMemberRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM formation_members WHERE target_channel_id = ? ORDER BY rowid ASC")
      .all(targetChannelId) as unknown as MemberRow[];
    return rows.map(rowToMember);
  }

  listMembersByWorkspace(formationId: string, workspaceRoot: string): FormationMemberRecord[] {
    const target = normalizeWorkspacePath(workspaceRoot);
    if (!target) return [];
    return this.listMembers(formationId).filter(
      (m) => m.role === "implementer" && m.workspaceRoot && normalizeWorkspacePath(m.workspaceRoot) === target
    );
  }

  /** Starts a new round on an existing member slot (rework reuses the slot and increments round). */
  restartMemberRound(
    memberId: string,
    execution: {
      dispatchId?: string | null;
      subsessionTaskId?: string | null;
      targetChannelId?: string | null;
      runtimeType: string;
      model?: string;
      modelFamily?: string;
      workspaceRoot?: string;
      worktreeBranch?: string | null;
      heteroBasis?: Array<"runtime" | "model_family">;
    }
  ): FormationMemberRecord | undefined {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE formation_members
         SET round = round + 1, status = 'running', verdict = '',
             dispatch_id = COALESCE(?, dispatch_id), subsession_task_id = COALESCE(?, subsession_task_id),
             target_channel_id = COALESCE(?, target_channel_id),
             runtime_type = ?, model = ?, model_family = ?,
             hetero_basis_json = COALESCE(?, hetero_basis_json),
             workspace_root = COALESCE(?, workspace_root),
             worktree_branch = COALESCE(?, worktree_branch),
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        execution.dispatchId ?? null,
        execution.subsessionTaskId ?? null,
        execution.targetChannelId ?? null,
        execution.runtimeType,
        execution.model ?? "",
        execution.modelFamily ?? "",
        execution.heteroBasis ? JSON.stringify(execution.heteroBasis) : null,
        execution.workspaceRoot ?? null,
        execution.worktreeBranch ?? null,
        now,
        memberId
      );
    const memberRow = this.getMember(memberId)!;
    this.touchFormation(memberRow.formationId);
    this.recomputeFormationStatus(memberRow.formationId);
    return this.getMember(memberId);
  }

  updateMemberExecutionLink(
    memberId: string,
    patch: { dispatchId?: string; subsessionTaskId?: string; targetChannelId?: string }
  ): void {
    this.db
      .prepare(
        `UPDATE formation_members SET
           dispatch_id = COALESCE(?, dispatch_id),
           subsession_task_id = COALESCE(?, subsession_task_id),
           target_channel_id = COALESCE(?, target_channel_id),
           updated_at = ?
         WHERE id = ?`
      )
      .run(patch.dispatchId ?? null, patch.subsessionTaskId ?? null, patch.targetChannelId ?? null, new Date().toISOString(), memberId);
  }

  settleMember(
    memberId: string,
    patch: { status?: FormationMemberStatus; summary?: string; verdict?: FormationVerdict }
  ): void {
    const current = this.getMember(memberId);
    if (!current) return;
    const nextStatus = patch.status ?? current.status;
    const statusChanged = current.status !== nextStatus;
    this.db
      .prepare(
        `UPDATE formation_members SET status = ?, summary = COALESCE(?, summary),
           verdict = COALESCE(?, verdict), updated_at = ? WHERE id = ?`
      )
      .run(
        nextStatus,
        patch.summary ?? null,
        patch.verdict ?? null,
        new Date().toISOString(),
        memberId
      );
    if (statusChanged || patch.verdict !== undefined) {
      const formation = this.getFormation(current.formationId);
      if (formation?.orchestratorMode !== "auto") {
        this.recomputeFormationStatus(current.formationId);
      }
    }
  }

  /** Idempotent settlement hooks keyed by execution row id (only settles non-terminal members). */
  settleByDispatch(
    dispatchId: string,
    dispatchStatus: string,
    summary: string
  ): FormationMemberRecord | undefined {
    const member = this.findMemberByDispatch(dispatchId);
    if (!member) return undefined;
    if (!ACTIVE_MEMBER_STATUSES.includes(member.status)) return member;
    const status = mapDispatchTerminalStatus(dispatchStatus);
    const formation = this.getFormation(member.formationId);
    if (formation?.orchestratorMode === "auto") {
      // If submit_formation_review already recorded a verdict, preserve its notes/verdict/markers.
      // Otherwise record reply text so the orchestrator can inspect explicit verdict markers.
      if (member.verdict) {
        this.db
          .prepare("UPDATE formation_members SET status = ?, updated_at = ? WHERE id = ?")
          .run(status, new Date().toISOString(), member.id);
      } else {
        this.db
          .prepare("UPDATE formation_members SET status = ?, summary = ?, updated_at = ? WHERE id = ?")
          .run(status, summary.slice(0, 4000), new Date().toISOString(), member.id);
      }
      return this.getMember(member.id);
    }
    const verdict =
      member.role === "reviewer" && status === "completed" && !member.verdict
        ? parseReviewerVerdict(summary)
        : undefined;
    this.settleMember(member.id, { status, summary: summary.slice(0, 4000), ...(verdict ? { verdict } : {}) });
    return this.getMember(member.id);
  }

  settleBySubsessionTask(
    taskId: string,
    taskState: string,
    summary: string
  ): FormationMemberRecord | undefined {
    const member = this.findMemberBySubsessionTask(taskId);
    if (!member) return undefined;
    if (!ACTIVE_MEMBER_STATUSES.includes(member.status)) return member;
    const status: FormationMemberStatus =
      taskState === "done" ? "completed" : taskState === "cancelled" ? "cancelled" : "failed";
    const formation = this.getFormation(member.formationId);
    if (formation?.orchestratorMode === "auto") {
      this.db
        .prepare("UPDATE formation_members SET status = ?, updated_at = ? WHERE id = ?")
        .run(status, new Date().toISOString(), member.id);
      return this.getMember(member.id);
    }
    const verdict =
      member.role === "reviewer" && status === "completed" && !member.verdict
        ? parseReviewerVerdict(summary)
        : undefined;
    this.settleMember(member.id, { status, summary: summary.slice(0, 4000), ...(verdict ? { verdict } : {}) });
    return this.getMember(member.id);
  }

  recordVerdict(
    formationId: string,
    verdict: FormationVerdict,
    options?: { memberId?: string; notes?: string; winnerMemberId?: string }
  ): FormationDraftRecord | undefined {
    const formation = this.getFormation(formationId);
    if (!formation || isTerminalFormationStatus(formation.status)) return undefined;
    if (verdict !== "passed" && verdict !== "needs_changes" && verdict !== "winner") {
      return undefined;
    }
    let target = options?.memberId ? this.getMember(options.memberId) : undefined;
    if (!target || target.formationId !== formationId || target.role !== "reviewer") {
      const reviewers = this.listMembers(formationId).filter((m) => m.role === "reviewer");
      target = reviewers.filter((m) => m.step === (target?.step ?? reviewers.at(-1)?.step)).at(-1) ?? reviewers.at(-1);
    }
    if (!target) return undefined;
    const memberVerdict: FormationVerdict =
      verdict === "winner" && options?.winnerMemberId ? "winner" : verdict;
    this.db
      .prepare("UPDATE formation_members SET verdict = ?, summary = COALESCE(?, summary), updated_at = ? WHERE id = ?")
      .run(memberVerdict, options?.notes ?? null, new Date().toISOString(), target.id);

    let nextStatus: FormationStatus | undefined;
    const resolution: Record<string, unknown> = {};
    if (verdict === "passed") {
      const stepReviewersDone = !this.listMembers(formationId).some(
        (m) => m.role === "reviewer" && m.step === target!.step && ACTIVE_MEMBER_STATUSES.includes(m.status)
      );
      if (stepReviewersDone) nextStatus = formation.template === "cover" && hasHigherMilestone(this.listMembers(formationId), target.step) ? "active" : "merging";
    } else if (verdict === "needs_changes") {
      const implRounds = this.listMembers(formationId)
        .filter((m) => m.role === "implementer" && (formation.template !== "cover" || m.step === target!.step))
        .map((m) => m.round);
      const maxRound = implRounds.length ? Math.max(...implRounds) : 0;
      nextStatus = maxRound >= formation.maxReviewRounds ? "needs_you" : "active";
    } else if (verdict === "winner") {
      if (options?.winnerMemberId) {
        const winner = this.getMember(options.winnerMemberId);
        if (winner && winner.formationId === formationId) {
          resolution.winnerMemberId = winner.id;
          resolution.winnerBranch = winner.worktreeBranch ?? "";
        }
        for (const m of this.listMembers(formationId)) {
          if (m.role === "implementer" && m.id !== options.winnerMemberId && m.status === "completed") {
            this.db.prepare("UPDATE formation_members SET verdict = 'loser', updated_at = ? WHERE id = ?").run(new Date().toISOString(), m.id);
          }
        }
      }
      nextStatus = "merging";
    }
    if (nextStatus) {
      this.db
        .prepare("UPDATE formations SET status = ?, resolution_json = ?, updated_at = ?, version = version + 1 WHERE id = ?")
        .run(nextStatus, JSON.stringify({ ...formation.resolution, ...resolution }), new Date().toISOString(), formationId);
      return this.getFormation(formationId);
    }
    return this.getFormation(formationId);
  }

  /**
   * Recomputes non-terminal formation status from member states. Never auto-completes (master merges & closes).
   */
  recomputeFormationStatus(formationId: string): FormationStatus | undefined {
    const formation = this.getFormation(formationId);
    if (!formation || isTerminalFormationStatus(formation.status)) return undefined;
    const members = this.listMembers(formationId);
    if (members.length === 0) return formation.status;

    const impls = members.filter((m) => m.role === "implementer");
    const revs = members.filter((m) => m.role === "reviewer");
    const isActiveMember = (m: FormationMemberRecord) => ACTIVE_MEMBER_STATUSES.includes(m.status);
    const failedOrCancelled = (m: FormationMemberRecord) => m.status === "failed" || m.status === "cancelled";

    let next: FormationStatus = formation.status === "draft" ? "active" : formation.status;
    const lastReviewer = revs.at(-1);
    const latestReviewerByStep = (step?: number) =>
      revs.filter((r) => step === undefined || r.step === step).at(-1);

    if (formation.template === "relay") {
      const sorted = [...impls].sort((a, b) => a.step - b.step || a.round - b.round);
      const lastStep = sorted.at(-1);
      if (revs.some(isActiveMember)) next = "reviewing";
      else if (lastStep?.status === "completed" && revs.some((r) => r.step === lastStep.step && r.status === "completed" && r.verdict === "needs_changes")) {
        next = lastStep.round >= formation.maxReviewRounds ? "needs_you" : "active";
      } else if (lastStep?.status === "completed" && revs.filter((r) => r.step === lastStep.step).at(-1)?.verdict !== "needs_changes") {
        next = "merging";
      } else if (lastStep && failedOrCancelled(lastStep)) {
        next = "needs_you";
      } else {
        next = "active";
      }
    } else if (formation.template === "pincer" || formation.template === "race") {
      if (revs.some(isActiveMember)) {
        next = "reviewing";
      } else if (lastReviewer?.verdict === "needs_changes") {
        const maxRound = Math.max(0, ...impls.map((m) => m.round));
        next = maxRound >= formation.maxReviewRounds ? "needs_you" : "active";
      } else if (lastReviewer?.verdict === "winner") {
        next = "merging";
      } else if (impls.length > 0 && impls.every((m) => m.status === "completed")) {
        next = revs.some((r) => r.status === "completed") ? "merging" : "active";
      } else if (impls.some(failedOrCancelled) && impls.every((m) => !isActiveMember(m))) {
        next = "needs_you";
      } else {
        next = "active";
      }
    } else {
      // cover
      const maxStep = Math.max(0, ...members.map((m) => m.step));
      const stepImpls = impls.filter((m) => m.step === maxStep);
      const stepRev = latestReviewerByStep(maxStep);
      if (stepImpls.some((m) => isActiveMember(m))) next = "active";
      else if (stepImpls.some(failedOrCancelled)) next = "needs_you";
      else if (stepRev && isActiveMember(stepRev)) next = "reviewing";
      else if (stepRev?.verdict === "needs_changes") {
        const implRound = Math.max(0, ...stepImpls.map((m) => m.round));
        next = implRound >= formation.maxReviewRounds ? "needs_you" : "active";
      } else if (stepRev?.status === "completed" && (stepRev.verdict === "passed" || stepRev.verdict === "")) {
        next = hasHigherMilestone(members, maxStep) || impls.some((m) => m.step > maxStep) ? "active" : "merging";
      } else if (stepImpls.some((m) => m.status === "completed")) {
        next = "reviewing";
      } else {
        next = "active";
      }
    }

    if (next !== formation.status) {
      this.db
        .prepare("UPDATE formations SET status = ?, updated_at = ?, version = version + 1 WHERE id = ? AND status NOT IN ('completed','failed','cancelled')")
        .run(next, new Date().toISOString(), formationId);
    }
    return next;
  }

  closeFormation(id: string, status: "completed" | "failed" | "cancelled", resolution?: Record<string, unknown>): FormationDraftRecord | undefined {
    const current = this.getFormation(id);
    if (!current) return undefined;
    if (isTerminalFormationStatus(current.status)) return current;
    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE formations SET status = ?, resolution_json = ?, updated_at = ?, closed_at = ?, version = version + 1 WHERE id = ?"
      )
      .run(status, JSON.stringify({ ...current.resolution, ...(resolution ?? {}) }), now, now, id);
    return this.getFormation(id);
  }

  setFormationStatus(
    id: string,
    status: FormationStatus,
    resolutionPatch?: Record<string, unknown>,
    expectedVersion?: number
  ): FormationDraftRecord | undefined {
    const current = this.getFormation(id);
    if (!current) return undefined;
    if (isTerminalFormationStatus(current.status)) return current;
    if (expectedVersion !== undefined && current.version !== expectedVersion) return undefined;
    const now = new Date().toISOString();
    const closedAt = isTerminalFormationStatus(status) ? current.closedAt || now : "";
    const nextResolution = resolutionPatch ? { ...current.resolution, ...resolutionPatch } : current.resolution;
    const res = this.db
      .prepare(
        `UPDATE formations SET status = ?, resolution_json = ?, updated_at = ?, closed_at = ?, version = version + 1
         WHERE id = ? AND version = ?`
      )
      .run(status, JSON.stringify(nextResolution), now, closedAt, id, current.version);
    return Number(res.changes) > 0 ? this.getFormation(id) : undefined;
  }

  mergeResolution(id: string, patch: Record<string, unknown>): FormationDraftRecord | undefined {
    const current = this.getFormation(id);
    if (!current) return undefined;
    const res = this.db
      .prepare("UPDATE formations SET resolution_json = ?, updated_at = ?, version = version + 1 WHERE id = ? AND version = ?")
      .run(JSON.stringify({ ...current.resolution, ...patch }), new Date().toISOString(), id, current.version);
    return Number(res.changes) > 0 ? this.getFormation(id) : undefined;
  }

  /** Binds a planned/rework slot to a newly started dispatch/subsession execution. */
  activateMemberExecution(
    memberId: string,
    exec: {
      incrementRound: boolean;
      dispatchId?: string | null;
      subsessionTaskId?: string | null;
      targetChannelId?: string | null;
      runtimeType: string;
      model?: string;
      modelFamily?: string;
      workspaceRoot?: string;
      worktreeBranch?: string | null;
      heteroBasis?: Array<"runtime" | "model_family">;
    }
  ): FormationMemberRecord | undefined {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE formation_members SET
           round = round + ?, status = 'running', verdict = '', summary = '',
           dispatch_id = COALESCE(?, dispatch_id), subsession_task_id = COALESCE(?, subsession_task_id),
           target_channel_id = COALESCE(?, target_channel_id),
           runtime_type = ?, model = ?, model_family = ?,
           hetero_basis_json = ?, workspace_root = COALESCE(?, workspace_root),
           worktree_branch = COALESCE(?, worktree_branch), updated_at = ?
         WHERE id = ?`
      )
      .run(
        exec.incrementRound ? 1 : 0,
        exec.dispatchId ?? null,
        exec.subsessionTaskId ?? null,
        exec.targetChannelId ?? null,
        exec.runtimeType,
        exec.model ?? "",
        exec.modelFamily ?? "",
        JSON.stringify(exec.heteroBasis ?? []),
        exec.workspaceRoot ?? null,
        exec.worktreeBranch ?? null,
        now,
        memberId
      );
    return this.getMember(memberId);
  }

  markMemberPending(memberId: string, opts?: { incrementRound?: boolean; resetRound?: boolean }): void {
    const current = this.getMember(memberId);
    if (!current) return;
    const nextRound = opts?.resetRound ? 0 : current.round + (opts?.incrementRound ? 1 : 0);
    this.db
      .prepare(
        `UPDATE formation_members SET status = 'pending', verdict = '',
           round = ?, updated_at = ? WHERE id = ?`
      )
      .run(nextRound, new Date().toISOString(), memberId);
  }

  /** Appends internal handled marker once, leaving user-visible review summary intact for orchestrator consumers. */
  updateMemberSummaryMarker(memberId: string): void {
    const m = this.getMember(memberId);
    if (!m) return;
    if (m.summary.includes("\n[formation_handled]")) return;
    const next = m.summary ? `${m.summary}\n[formation_handled]` : "[formation_handled]";
    this.db.prepare("UPDATE formation_members SET summary = ?, updated_at = ? WHERE id = ?").run(next, new Date().toISOString(), memberId);
  }

  updateSpecJson(formationId: string, patch: Record<string, unknown>): void {
    const f = this.getFormation(formationId);
    if (!f) return;
    this.db
      .prepare("UPDATE formations SET spec_json = ? WHERE id = ?")
      .run(JSON.stringify({ ...f.spec, ...patch }), formationId);
  }

  updateMemberIdentity(
    memberId: string,
    patch: { runtimeType?: string; model?: string; modelFamily?: string; workspaceRoot?: string; worktreeBranch?: string | null }
  ): void {
    this.db
      .prepare(
        `UPDATE formation_members SET
           runtime_type = COALESCE(?, runtime_type), model = COALESCE(?, model), model_family = COALESCE(?, model_family),
           workspace_root = COALESCE(?, workspace_root), worktree_branch = COALESCE(?, worktree_branch), updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.runtimeType ?? null,
        patch.model ?? null,
        patch.modelFamily ?? null,
        patch.workspaceRoot ?? null,
        patch.worktreeBranch ?? null,
        new Date().toISOString(),
        memberId
      );
  }

  /** Idempotent submit-verdict write on a specific reviewer member; returns updated formation. */
  applyReviewerVerdict(
    reviewerMemberId: string,
    verdict: FormationVerdict,
    notes?: string
  ): FormationMemberRecord | undefined {
    const m = this.getMember(reviewerMemberId);
    if (!m || m.role !== "reviewer") return undefined;
    this.db
      .prepare(
        `UPDATE formation_members SET verdict = ?, status = 'completed',
           summary = COALESCE(?, summary), updated_at = ? WHERE id = ?`
      )
      .run(verdict, notes ?? null, new Date().toISOString(), reviewerMemberId);
    return this.getMember(reviewerMemberId);
  }

  markImplementerVerdict(memberId: string, verdict: FormationVerdict): void {
    this.db
      .prepare("UPDATE formation_members SET verdict = ?, updated_at = ? WHERE id = ?")
      .run(verdict, new Date().toISOString(), memberId);
  }

  listPendingOrRunningMembers(formationId: string): FormationMemberRecord[] {
    return this.listMembers(formationId).filter(
      (m) => m.status === "pending" || m.status === "running" || m.status === "rework"
    );
  }

  backfillDispatchFormationId(dispatchId: string, formationId: string): void {
    this.db.prepare("UPDATE bot_dispatches SET formation_id = ? WHERE id = ?").run(formationId, dispatchId);
  }

  backfillSubsessionFormationId(taskId: string, formationId: string): void {
    this.db.prepare("UPDATE subsession_tasks SET formation_id = ? WHERE id = ?").run(formationId, taskId);
  }

  /** Used by recoverFormations: finds pending/running members across non-terminal formations. */
  listActiveMembers(formationId: string): FormationMemberRecord[] {
    return this.listMembers(formationId).filter((m) => ACTIVE_MEMBER_STATUSES.includes(m.status));
  }

  findActiveMemberByTargetChannel(targetChannelId: string, role?: FormationRole): FormationMemberRecord | undefined {
    return this.listMembersByTargetChannel(targetChannelId).find(
      (m) => ACTIVE_MEMBER_STATUSES.includes(m.status) && (role === undefined || m.role === role)
    );
  }

  touchMemberRoundResetForRework(memberId: string): void {
    // Kept explicit for callers that inspect member status transitions in tests.
    this.db.prepare("UPDATE formation_members SET status = 'rework', updated_at = ? WHERE id = ?").run(new Date().toISOString(), memberId);
  }
}

function hasHigherMilestone(members: FormationMemberRecord[], step: number): boolean {
  return members.some((m) => m.step > step);
}

export function mapDispatchTerminalStatus(dispatchStatus: string): FormationMemberStatus {
  if (dispatchStatus === "completed") return "completed";
  if (dispatchStatus === "cancelled") return "cancelled";
  return "failed";
}

/**
 * MVP review verdict extraction from reviewer reply text. Explicit markers win;
 * a completed review with no explicit rejection marker is treated as passed (master still merges manually).
 */
export function parseReviewerVerdict(text: string): FormationVerdict {
  if (!text) return "passed";
  const head = text.slice(0, 3000);
  const winner = head.match(/\bwinner\s*[:=]\s*["'`]?\s*(fmm_[a-z0-9_]+|[0-9]+)/i);
  if (winner) return "winner";
  const explicit = head.match(/verdict\s*[:=]\s*["'`]?\s*(passed|needs_changes|winner)\b/i);
  if (explicit) return explicit[1]!.toLowerCase() as FormationVerdict;
  const zhMatch = head.match(/(?:审查结论|结论)\s*[:：]\s*(通过|需返工|不通过|需修改)/);
  if (zhMatch) return zhMatch[1] === "通过" ? "passed" : "needs_changes";
  const enLine = head.match(/^\s*passed\b/mi);
  if (enLine && !/^\s*needs_changes\b/im.test(head)) return "passed";
  if (/^\s*needs_changes\b/im.test(head)) return "needs_changes";
  return "passed";
}
