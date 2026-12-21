import { z } from "zod";
import type { AttachmentRecord } from "./channel.js";

export const WorkItemStatusSchema = z.enum([
  "in_progress",
  "waiting",
  "needs_you",
  "done",
  "cancelled",
]);
export type WorkItemStatus = z.infer<typeof WorkItemStatusSchema>;

export const WorkItemQuestionInputSchema = z.object({
  id: z.string().min(1).optional(),
  prompt: z.string().min(1).max(240),
  options: z.array(z.string().min(1).max(120)).optional().default([]),
  recommendedIndex: z.number().int().min(0).optional(),
});

export interface WorkItemQuestion {
  id: string;
  prompt: string;
  options: string[];
  recommendedIndex?: number;
  answer?: string;
  answeredAt?: string;
}

export interface WorkItemComment {
  id: string;
  itemId: string;
  authorType: "user" | "bot" | "system";
  authorId: string;
  content: string;
  attachments: AttachmentRecord[];
  createdAt: string;
}

export interface WorkItemRecord {
  id: string;
  channelId: string;
  ownerBotId: string | null;
  title: string;
  description: string;
  doneMeans: string;
  status: WorkItemStatus;
  waitingNote: string;
  questions: WorkItemQuestion[];
  linkedDispatches: string[];
  linkedUrls: string[];
  githubIssueUrl?: string;
  version: number;
  closeReason: string;
  createdAt: string;
  updatedAt: string;
  closedAt: string;
  comments?: WorkItemComment[];
}

export const CreateWorkItemInputSchema = z.object({
  channelId: z.string().min(1).optional(),
  ownerBotId: z.string().min(1).nullable().optional(),
  title: z.string().min(1).max(160),
  description: z.string().max(4000).optional().default(""),
  doneMeans: z.string().max(500).optional().default(""),
  linkedUrls: z.array(z.string().min(1)).optional().default([]),
});
export type CreateWorkItemInput = z.infer<typeof CreateWorkItemInputSchema>;

export const UpdateWorkItemInputSchema = z.object({
  title: z.string().min(1).max(160).optional(),
  description: z.string().max(4000).optional(),
  doneMeans: z.string().max(500).optional(),
  status: WorkItemStatusSchema.optional(),
  waitingNote: z.string().max(500).optional(),
  questions: z.array(WorkItemQuestionInputSchema).optional(),
  linkedDispatches: z.array(z.string().min(1)).optional(),
  linkedUrls: z.array(z.string().min(1)).optional(),
  comment: z.string().max(4000).optional(),
  expectedVersion: z.number().int().min(1).optional(),
});
export type UpdateWorkItemInput = z.infer<typeof UpdateWorkItemInputSchema>;

export const CommentWorkItemInputSchema = z.object({
  content: z.string().min(1).max(8000),
  authorType: z.enum(["user", "bot", "system"]).optional().default("user"),
  authorId: z.string().optional().default(""),
  attachments: z
    .array(
      z.object({
        type: z.enum(["image", "file"]),
        path: z.string().min(1),
        name: z.string().optional(),
        mimeType: z.string().optional(),
        scope: z.literal("workspace").optional(),
      })
    )
    .optional()
    .default([]),
});
export type CommentWorkItemInput = z.infer<typeof CommentWorkItemInputSchema>;

export const AnswerWorkItemInputSchema = z.object({
  questionId: z.string().optional(),
  answer: z.string().min(1).max(4000),
  wakeBot: z.boolean().optional().default(true),
});
export type AnswerWorkItemInput = z.infer<typeof AnswerWorkItemInputSchema>;

export const CloseWorkItemInputSchema = z.object({
  status: z.enum(["done", "cancelled"]).default("done"),
  reason: z.string().max(1000).optional().default(""),
  expectedVersion: z.number().int().min(1).optional(),
});
export type CloseWorkItemInput = z.infer<typeof CloseWorkItemInputSchema>;
