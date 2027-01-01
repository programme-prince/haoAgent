import { z } from "zod";
import { FormationTemplateSchema, type FormationTemplate } from "./swarm-settings.js";

export const FormationStatusSchema = z.enum([
  "draft",
  "active",
  "reviewing",
  "merging",
  "needs_you",
  "completed",
  "failed",
  "cancelled",
]);
export type FormationStatus = z.infer<typeof FormationStatusSchema>;

export const FormationRoleSchema = z.enum(["implementer", "reviewer"]);
export type FormationRole = z.infer<typeof FormationRoleSchema>;

export const FormationMemberStatusSchema = z.enum([
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
  "rework",
]);
export type FormationMemberStatus = z.infer<typeof FormationMemberStatusSchema>;

export const FormationVerdictSchema = z.enum(["", "passed", "needs_changes", "winner", "loser"]);
export type FormationVerdict = z.infer<typeof FormationVerdictSchema>;

export const FormationDispatchTypeSchema = z.enum(["send_to_bot", "dispatch_subsession"]);
export type FormationDispatchType = z.infer<typeof FormationDispatchTypeSchema>;

export const TERMINAL_FORMATION_STATUSES: readonly FormationStatus[] = ["completed", "failed", "cancelled"];
export const ACTIVE_FORMATION_STATUSES: readonly FormationStatus[] = [
  "draft",
  "active",
  "reviewing",
  "merging",
  "needs_you",
];

export function isTerminalFormationStatus(status: FormationStatus): boolean {
  return TERMINAL_FORMATION_STATUSES.includes(status);
}

export const FormationDraftRecordSchema = z.object({
  id: z.string().min(1),
  channelId: z.string().min(1),
  template: FormationTemplateSchema,
  title: z.string(),
  goal: z.string(),
  status: FormationStatusSchema,
  orchestratorMode: z.enum(["manual", "auto"]),
  createdByBotId: z.string(),
  itemId: z.string().nullable(),
  projectRoot: z.string(),
  baseBranch: z.string(),
  maxReviewRounds: z.number().int().min(1).max(5),
  spec: z.record(z.string(), z.unknown()),
  resolution: z.record(z.string(), z.unknown()),
  version: z.number().int().min(1),
  createdAt: z.string(),
  updatedAt: z.string(),
  closedAt: z.string(),
});
export type FormationDraftRecord = z.infer<typeof FormationDraftRecordSchema>;

export const FormationMemberRecordSchema = z.object({
  id: z.string().min(1),
  formationId: z.string().min(1),
  role: FormationRoleSchema,
  step: z.number().int().min(1),
  botId: z.string().min(1),
  dispatchType: FormationDispatchTypeSchema,
  dispatchId: z.string().nullable(),
  subsessionTaskId: z.string().nullable(),
  targetChannelId: z.string().nullable(),
  runtimeType: z.string(),
  model: z.string(),
  modelFamily: z.string(),
  heteroBasis: z.array(z.enum(["runtime", "model_family"])),
  workspaceRoot: z.string(),
  worktreeBranch: z.string().nullable(),
  expectedWrite: z.boolean(),
  status: FormationMemberStatusSchema,
  round: z.number().int().min(0),
  verdict: FormationVerdictSchema,
  summary: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type FormationMemberRecord = z.infer<typeof FormationMemberRecordSchema>;

export interface AgentIdentity {
  botId: string;
  runtimeType: string;
  model?: string;
  modelFamily?: string;
  sessionChannelId?: string;
}

export type FormationErrorCode =
  | "collab.formationUnknownTemplate"
  | "collab.formationMasterOnly"
  | "collab.formationNestedNotAllowed"
  | "collab.formationNotFound"
  | "collab.formationChannelMismatch"
  | "collab.formationTemplateMismatch"
  | "collab.formationClosed"
  | "collab.formationActiveExists"
  | "collab.formationMemberLimit"
  | "collab.formationRoleLimit"
  | "collab.formationWorktreeRequired"
  | "collab.formationWorktreeDuplicate"
  | "collab.formationHeteroRequired"
  | "collab.formationSameSessionReview"
  | "collab.formationReviewGateNotReady"
  | "collab.formationStepOutOfOrder"
  | "collab.formationMilestonePending"
  | "collab.formationRemoteUnsupported"
  | "collab.formationBudgetTripped"
  | "collab.formationVerdictInvalid"
  | "collab.formationNotReviewer"
  | "collab.formationRosterInvalid";

export type FormationValidationResult =
  | { ok: true; warnings: string[] }
  | {
      ok: false;
      code: FormationErrorCode;
      status: number;
      params?: Record<string, string | number>;
    };

export interface FormationDispatchOutcome {
  formationId: string;
  formationTemplate: FormationTemplate;
  formationRole: FormationRole;
  formationMemberId: string;
  formationStatus: FormationStatus;
  formationWarnings: string[];
  formationCreated: boolean;
}

export const DEFAULT_FORMATION_MAX_REVIEW_ROUNDS = 2;
export const DEFAULT_FORMATION_IMPLEMENTER_TIMEOUT_MINUTES = 60;
export const DEFAULT_FORMATION_REVIEWER_TIMEOUT_MINUTES = 20;
export const MAX_FORMATION_MEMBERS = 8;
export const MAX_FORMATION_IMPLEMENTERS = 5;
export const MAX_FORMATION_REVIEWERS = 2;
