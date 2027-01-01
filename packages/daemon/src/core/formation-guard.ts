import path from "node:path";
import { realpath } from "node:fs/promises";
import {
  FormationTemplateSchema,
  MAX_FORMATION_IMPLEMENTERS,
  MAX_FORMATION_MEMBERS,
  MAX_FORMATION_REVIEWERS,
  isTerminalFormationStatus,
  type AgentIdentity,
  type FormationErrorCode,
  type FormationMemberRecord,
  type FormationRole,
  type FormationTemplate,
  type FormationValidationResult,
} from "@haoagent/shared";
import { normalizeWorkspacePath } from "./group-execution-helpers.js";
import { listRegisteredWorktrees } from "./git-workspace.js";
import type { FormationStore } from "./formation-store.js";
import { FORMATION_TEMPLATES } from "./swarm-guard.js";
import { extractModelFamilyVersion } from "./subsession-routing.js";

export interface AgentIdentityInput {
  botId: string;
  runtimeType?: string;
  model?: string | null;
  sessionChannelId?: string;
}

export function resolveModelFamily(model?: string | null): string | undefined {
  const trimmed = model?.trim();
  if (!trimmed) return undefined;
  return extractModelFamilyVersion(trimmed)?.familyKey ?? trimmed.toLowerCase();
}

export function resolveAgentIdentity(input: AgentIdentityInput): AgentIdentity {
  const model = input.model?.trim() || undefined;
  return {
    botId: input.botId,
    runtimeType: input.runtimeType?.trim() || "unknown",
    ...(model ? { model, modelFamily: resolveModelFamily(model) } : {}),
    ...(input.sessionChannelId ? { sessionChannelId: input.sessionChannelId } : {}),
  };
}

export function isHeterogeneousReviewer(
  reviewer: AgentIdentity,
  implementers: AgentIdentity[]
): { ok: true; basis: Array<"runtime" | "model_family"> } | { ok: false; reason: string; code?: "same_session" } {
  if (implementers.length === 0) return { ok: false, reason: "no_implementer" };
  if (
    reviewer.sessionChannelId &&
    implementers.some((impl) => impl.sessionChannelId && impl.sessionChannelId === reviewer.sessionChannelId)
  ) {
    return { ok: false, reason: "same_session", code: "same_session" };
  }
  const bases: Array<"runtime" | "model_family"> = [];
  for (const impl of implementers) {
    const runtimeDiffers = reviewer.runtimeType !== impl.runtimeType;
    const familyDiffers = Boolean(
      reviewer.model &&
        impl.model &&
        reviewer.modelFamily !== undefined &&
        impl.modelFamily !== undefined &&
        reviewer.modelFamily !== impl.modelFamily
    );
    if (!runtimeDiffers && !familyDiffers) {
      return {
        ok: false,
        reason: `same_identity(${impl.botId}: ${reviewer.runtimeType}/${reviewer.model ?? "-"})`,
      };
    }
    bases.push(runtimeDiffers ? "runtime" : "model_family");
  }
  return { ok: true, basis: [...new Set(bases)] };
}

export interface FormationDispatchRequest {
  template?: FormationTemplate | string;
  formationId?: string;
  role: FormationRole;
  step?: number;
  expectedWrite: boolean;
  workspaceRoot?: string;
  identity: AgentIdentity;
  channelId: string;
  remoteHostId?: string | null;
  caller: {
    botId: string;
    isMaster: boolean;
    isGroupMaster: boolean;
    hopDepth: number;
  };
  isPrimaryContext: boolean;
  goal?: string;
  title?: string;
  itemId?: string;
  projectRoot?: string;
  /** Target execution session if explicitly reused/selected (for H7 same-session check and slot rework). */
  targetSessionId?: string;
  /** Subsession reuse channel id (for H7 same-session check). */
  targetSubsessionChannelId?: string;
}

export interface ResolvedWorktreeInfo {
  path: string;
  branch: string;
  main: boolean;
  isManaged: boolean;
}

async function resolveManagedWorktreeAsync(workspaceRoot: string): Promise<ResolvedWorktreeInfo | undefined> {
  try {
    const canonical = await realpath(workspaceRoot);
    const { worktrees } = await listRegisteredWorktrees(canonical);
    const normTarget = normalizeWorkspacePath(canonical);
    const hit = worktrees.find((wt) => normalizeWorkspacePath(wt.path) === normTarget);
    if (!hit || hit.main || hit.missing || hit.detached) return undefined;
    return { path: path.normalize(hit.path), branch: hit.branch, main: false, isManaged: true };
  } catch {
    return undefined;
  }
}

export interface FormationGuardDeps {
  store: FormationStore;
  resolveWorktree?: (workspaceRoot: string) => Promise<ResolvedWorktreeInfo | undefined>;
  budgetTripped?: () => boolean;
}

export type FormationGuardResult =
  | {
      ok: true;
      formationId?: string;
      existingFormation: boolean;
      template: FormationTemplate;
      step: number;
      role: FormationRole;
      warnings: string[];
      heteroBasis: Array<"runtime" | "model_family">;
      reworkMemberId?: string;
      workspaceRoot?: string;
    }
  | { ok: false; code: FormationErrorCode; status: number; params?: Record<string, string | number> };

const err = (
  code: FormationErrorCode,
  status: number,
  params?: Record<string, string | number>
): FormationGuardResult => ({ ok: false, code, status, ...(params ? { params } : {}) });

/**
 * Validates a formation dispatch against rules H1–H12 (H13 budget is warning-only in MVP per Q5).
 * Pure with respect to the database: caller persists formation/member after validation passes.
 */
export async function validateFormationDispatch(
  deps: FormationGuardDeps | FormationStore,
  req: FormationDispatchRequest
): Promise<FormationGuardResult> {
  const store = "getFormation" in deps ? deps : deps.store;
  const resolveWt =
    "store" in deps && deps.resolveWorktree ? deps.resolveWorktree : resolveManagedWorktreeAsync;
  const budgetTripped = "store" in deps && deps.budgetTripped ? deps.budgetTripped : undefined;

  const warnings: string[] = [];
  if (budgetTripped?.()) warnings.push("budget_tripped");

  // H4: no nested formations (hopDepth > 0 or inside subsession/dispatched context)
  if (req.caller.hopDepth > 0 || !req.isPrimaryContext) {
    return err("collab.formationNestedNotAllowed", 403);
  }
  // H2: master only
  if (!req.caller.isMaster && !req.caller.isGroupMaster) {
    return err("collab.formationMasterOnly", 403);
  }

  let template: FormationTemplate;
  if (req.formationId) {
    const existing = store.getFormation(req.formationId);
    if (!existing) return err("collab.formationNotFound", 404, { id: req.formationId });
    if (existing.channelId !== req.channelId) return err("collab.formationChannelMismatch", 400);
    if (isTerminalFormationStatus(existing.status)) {
      return err("collab.formationClosed", 409, { id: existing.id, status: existing.status });
    }
    if (req.template !== undefined && req.template !== "") {
      const parsed = FormationTemplateSchema.safeParse(req.template);
      if (!parsed.success) return err("collab.formationUnknownTemplate", 400, { template: String(req.template) });
      if (parsed.data !== existing.template) {
        return err("collab.formationTemplateMismatch", 400, {
          id: existing.id,
          expected: existing.template,
          actual: parsed.data,
        });
      }
    }
    template = existing.template;
  } else {
    const parsed = FormationTemplateSchema.safeParse(req.template);
    if (!parsed.success) return err("collab.formationUnknownTemplate", 400, { template: String(req.template ?? "") });
    template = parsed.data;
    const active = store.findActiveForChannel(req.channelId);
    if (active) {
      // Q4 = 1 active formation per channel. Same template attaches to it; a different template is rejected.
      if (active.template !== template) {
        return err("collab.formationActiveExists", 409, { id: active.id, template: active.template });
      }
      return validateAgainstFormation(store, resolveWt, template, req, active.id, true, warnings);
    }
  }

  return validateAgainstFormation(
    store,
    resolveWt,
    template,
    req,
    req.formationId,
    Boolean(req.formationId),
    warnings
  );
}

async function validateAgainstFormation(
  store: FormationStore,
  resolveWt: (workspaceRoot: string) => Promise<ResolvedWorktreeInfo | undefined>,
  template: FormationTemplate,
  req: FormationDispatchRequest,
  formationId: string | undefined,
  existingFormation: boolean,
  initialWarnings: string[]
): Promise<FormationGuardResult> {
  const warnings = [...initialWarnings];
  const spec = FORMATION_TEMPLATES[template];
  const role: FormationRole = req.role || "implementer";
  const members = formationId ? store.listMembers(formationId) : [];
  const implMembers = members.filter((m) => m.role === "implementer");
  const revMembers = members.filter((m) => m.role === "reviewer");
  let canonicalWorkspace: string | undefined;

  if (formationId && store.getFormation(formationId)?.orchestratorMode === "auto") {
    return err("collab.formationActiveExists", 409, { id: formationId, template });
  }

  // H12: remote-host channels do not support worktree templates
  if (req.remoteHostId && spec.usesMultipleWorktrees) {
    return err("collab.formationRemoteUnsupported", 400);
  }

  // Rework / retry of an existing slot (same reviewer re-review, or implementer re-run after needs_changes / failure)
  const reworkMember = findReworkSlot(members, role, req, template);

  // Step resolution
  let step: number;
  if (Number.isInteger(req.step) && (req.step ?? 0) >= 1) {
    step = req.step!;
  } else if (role === "implementer" && template === "relay") {
    step = implMembers.length + 1;
  } else {
    step = 1;
  }

  // H11: member count caps (slot rework does not add a new row)
  if (!reworkMember && members.length >= MAX_FORMATION_MEMBERS) {
    return err("collab.formationMemberLimit", 400, { max: MAX_FORMATION_MEMBERS });
  }
  const roleMax = role === "implementer" ? MAX_FORMATION_IMPLEMENTERS : MAX_FORMATION_REVIEWERS;
  const roleCount = role === "implementer" ? implMembers.length : revMembers.length;
  if (!reworkMember && roleCount >= roleMax) {
    return err("collab.formationRoleLimit", 400, { max: roleMax, role: role === "implementer" ? "implementer" : "reviewer" });
  }

  // H5 + H6: worktree isolation for multi-worktree templates
  if (spec.usesMultipleWorktrees && role === "implementer" && req.expectedWrite) {
    if (!req.workspaceRoot?.trim()) {
      return err("collab.formationWorktreeRequired", 400, { template });
    }
    const wt = await resolveWt(req.workspaceRoot);
    if (!wt?.isManaged || wt.main) return err("collab.formationWorktreeRequired", 400, { template });
    canonicalWorkspace = wt.path;
    const dup = members.find(
      (m) =>
        m.role === "implementer" &&
        m.workspaceRoot &&
        normalizeWorkspacePath(m.workspaceRoot) === normalizeWorkspacePath(wt.path) &&
        m.id !== reworkMember?.id
    );
    if (dup) return err("collab.formationWorktreeDuplicate", 409);
  }

  // H9: relay sequence (steps contiguous from 1; step k requires step k-1 completed)
  if (template === "relay" && role === "implementer" && !reworkMember) {
    const expected = implMembers.length + 1;
    if (step !== expected) return err("collab.formationStepOutOfOrder", 409, { expected });
    if (expected > 1) {
      const prev = implMembers.filter((m) => m.step === expected - 1).at(-1);
      if (!prev || prev.status !== "completed") {
        return err("collab.formationStepOutOfOrder", 409, { expected });
      }
    }
  }

  // H8: reviewer gates
  if (role === "reviewer") {
    if (template === "cover") {
      const implsAtStep = implMembers.filter((m) => m.step === step);
      if (implsAtStep.length === 0 || implsAtStep.some((m) => m.status !== "completed")) {
        return err("collab.formationReviewGateNotReady", 409);
      }
      const blockingRev = revMembers.find(
        (m) =>
          m.step === step &&
          m.id !== reworkMember?.id &&
          m.status !== "failed" &&
          m.status !== "cancelled"
      );
      if (blockingRev) return err("collab.formationReviewGateNotReady", 409);
    } else {
      if (spec.usesMultipleWorktrees && implMembers.length < 2) {
        return err("collab.formationReviewGateNotReady", 409, { reason: "min_implementers" });
      }
      if (implMembers.length === 0 || implMembers.some((m) => m.status !== "completed")) {
        return err("collab.formationReviewGateNotReady", 409);
      }
      if (template === "race" && implMembers.filter((m) => m.status === "completed").length < 2) {
        return err("collab.formationReviewGateNotReady", 409, { reason: "min_completed_implementers" });
      }
      // Another reviewer still running or already passed/won for this round → block duplicate dispatch.
      const latestRev = revMembers.at(-1);
      if (latestRev && latestRev.id !== reworkMember?.id && latestRev.status !== "failed" && latestRev.status !== "cancelled") {
        return err("collab.formationReviewGateNotReady", 409);
      }
    }
  }

  // H10: cover milestone lockstep (milestone m+1 implementer requires milestone m reviewer passed)
  if (template === "cover" && role === "implementer" && !reworkMember) {
    const expectedStep = computeNextCoverStep(implMembers, revMembers);
    if (step !== expectedStep) {
      return err("collab.formationMilestonePending", 409, { step: Math.max(1, step - 1) });
    }
    if (step > 1) {
      const prevReview = revMembers.filter((r) => r.step === step - 1).at(-1);
      if (!prevReview || prevReview.status !== "completed" || prevReview.verdict !== "passed") {
        return err("collab.formationMilestonePending", 409, { step: step - 1 });
      }
    }
  }

  // H7: heterogeneous review + never reuse implementer's execution session
  let heteroBasis: Array<"runtime" | "model_family"> = [];
  if (role === "reviewer") {
    const reusedSession = req.identity.sessionChannelId || req.targetSessionId || req.targetSubsessionChannelId;
    if (reusedSession && implMembers.some((m) => m.targetChannelId && m.targetChannelId === reusedSession)) {
      return err("collab.formationSameSessionReview", 400);
    }
    if (spec.requiresHeterogeneousReview) {
      const implScope = template === "cover" ? implMembers.filter((m) => m.step === step) : implMembers;
      const hetero = isHeterogeneousReviewer(
        req.identity,
        implScope.map((m) => ({
          botId: m.botId,
          runtimeType: m.runtimeType,
          ...(m.model ? { model: m.model } : {}),
          ...(m.modelFamily ? { modelFamily: m.modelFamily } : {}),
          ...(m.targetChannelId ? { sessionChannelId: m.targetChannelId } : {}),
        }))
      );
      if (!hetero.ok) {
        if (hetero.code === "same_session") return err("collab.formationSameSessionReview", 400);
        return err("collab.formationHeteroRequired", 400, { template, reason: hetero.reason });
      }
      heteroBasis = hetero.basis;
    }
  }

  if (role === "reviewer" && req.expectedWrite) warnings.push("reviewer_expected_write_true");
  if (role === "reviewer" && spec.requiresHeterogeneousReview && implMembers.some((m) => !m.model)) {
    warnings.push("model_unknown");
  }

  return {
    ok: true,
    ...(formationId ? { formationId } : {}),
    existingFormation,
    template,
    step,
    role,
    warnings,
    heteroBasis,
    ...(canonicalWorkspace ? { workspaceRoot: canonicalWorkspace } : {}),
    ...(reworkMember ? { reworkMemberId: reworkMember.id } : {}),
  };
}

function findReworkSlot(
  members: FormationMemberRecord[],
  role: FormationRole,
  req: FormationDispatchRequest,
  template: FormationTemplate
): FormationMemberRecord | undefined {
  const sessionIds = [req.targetSessionId, req.targetSubsessionChannelId].filter((v): v is string => Boolean(v));
  if (sessionIds.length > 0) {
    const bySession = [...members]
      .reverse()
      .find((m) => m.role === role && m.targetChannelId && sessionIds.includes(m.targetChannelId));
    if (bySession) {
      if (bySession.status !== "completed" || isReworkJustified(members, bySession, template)) return bySession;
    }
  }

  if (role === "implementer") {
    if (template !== "cover" && template !== "relay") {
      // pincer/race implementers have distinct worktrees; same worktree re-dispatch after failure is handled via session match.
      return undefined;
    }
    const targetStep = Number.isInteger(req.step) && (req.step ?? 0) >= 1 ? req.step! : members.filter((m) => m.role === "implementer").length;
    const latestAtStep = members.filter((m) => m.role === "implementer" && m.step === targetStep).at(-1);
    if (latestAtStep && isReworkJustified(members, latestAtStep, template)) return latestAtStep;
    return undefined;
  }

  // Reviewer slot rework: previous reviewer at this scope failed/cancelled or returned needs_changes.
  const scoped = template === "cover" ? members.filter((m) => m.role === "reviewer" && m.step === (req.step ?? 1)) : members.filter((m) => m.role === "reviewer");
  const latestRev = scoped.at(-1);
  if (!latestRev) return undefined;
  if (latestRev.status === "failed" || latestRev.status === "cancelled" || latestRev.verdict === "needs_changes") {
    return latestRev;
  }
  return undefined;
}

function isReworkJustified(
  members: FormationMemberRecord[],
  impl: FormationMemberRecord,
  _template: FormationTemplate
): boolean {
  if (impl.status === "failed" || impl.status === "cancelled") return true;
  const rev = members.filter((m) => m.role === "reviewer" && m.step === impl.step).at(-1);
  return rev?.verdict === "needs_changes";
}

function computeNextCoverStep(
  implMembers: Array<{ step: number }>,
  revMembers: Array<{ step: number; status: string; verdict: string }>
): number {
  const maxImplStep = implMembers.reduce((acc, m) => Math.max(acc, m.step), 0);
  if (maxImplStep === 0) return 1;
  const passedRev = revMembers.find(
    (r) => r.step === maxImplStep && r.status === "completed" && r.verdict === "passed"
  );
  return passedRev ? maxImplStep + 1 : maxImplStep;
}

export function isFormationError(code: string): code is FormationErrorCode {
  return code.startsWith("collab.formation");
}

export type { FormationValidationResult, FormationErrorCode };
