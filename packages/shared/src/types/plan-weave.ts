import { z } from "zod";

export const PlanBlockKindSchema = z.enum(["implementation", "review"]);
export type PlanBlockKind = z.infer<typeof PlanBlockKindSchema>;

export const PlanBlockStatusSchema = z.enum([
  "pending",
  "claimed",
  "submitted",
  "passed",
  "needs_changes",
  "escalated",
]);
export type PlanBlockStatus = z.infer<typeof PlanBlockStatusSchema>;

export const PlanBlockDefSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "Block id may only contain letters, numbers, '.', '_' or '-'"),
  taskId: z.string().trim().min(1).max(120),
  kind: PlanBlockKindSchema,
  title: z.string().trim().min(1).max(240),
  dependsOn: z.array(z.string().trim().min(1).max(120)).max(64),
  reviewsBlockId: z.string().trim().min(1).max(120).optional(),
});
export type PlanBlockDef = z.infer<typeof PlanBlockDefSchema>;

export const PlanDefinitionSchema = z.object({
  title: z.string().trim().min(1).max(240),
  maxReviewCycles: z.number().int().min(1).max(20),
  blocks: z.array(PlanBlockDefSchema).min(1).max(200),
});
export type PlanDefinition = z.infer<typeof PlanDefinitionSchema>;

export interface PlanBlockState {
  id: string;
  status: PlanBlockStatus;
  claimedBy?: string;
  reportPath?: string;
  reviewCycles: number;
  reworkNote?: string;
}

export interface PlanStateFile {
  activeBlockId?: string;
  blocks: Record<string, PlanBlockState>;
  updatedAt: string;
}

export interface PlanReportPreview {
  path?: string;
  content?: string;
  truncated?: boolean;
}

export interface PlanWeaveStatusResponse {
  plan: PlanDefinition;
  state: PlanStateFile;
  readyBlockIds: string[];
  activeBlockId?: string;
  reports?: Record<string, PlanReportPreview>;
}
