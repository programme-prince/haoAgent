import { z } from "zod";

export const OfferKindSchema = z.enum([
  "create_bot",
  "create_group",
  "add_mcp_server",
  "create_automation",
  "human_decision",
  "draft_issue",
  "hook_change",
]);
export type OfferKind = z.infer<typeof OfferKindSchema>;

export const OfferStatusSchema = z.enum(["pending", "accepted", "rejected", "cancelled"]);
export type OfferStatus = z.infer<typeof OfferStatusSchema>;

export interface OfferRecord {
  id: string;
  channelId: string;
  botId: string;
  kind: OfferKind;
  title: string;
  summary: string;
  payload: Record<string, unknown>;
  status: OfferStatus;
  decisionNote: string;
  result: Record<string, unknown>;
  createdAt: string;
  decidedAt: string;
}

export const CreateOfferInputSchema = z.object({
  kind: OfferKindSchema,
  title: z.string().min(1).max(160),
  summary: z.string().max(2000).optional().default(""),
  payload: z.record(z.string(), z.unknown()).optional().default({}),
});
export type CreateOfferInput = z.infer<typeof CreateOfferInputSchema>;

export const DecideOfferInputSchema = z.object({
  decision: z.enum(["accept", "reject"]),
  note: z.string().max(2000).optional().default(""),
  selectedOption: z.string().max(500).optional(),
});
export type DecideOfferInput = z.infer<typeof DecideOfferInputSchema>;
