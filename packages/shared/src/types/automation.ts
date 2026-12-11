import { z } from "zod";
import {
  ReasoningEffortSchema,
  RuntimeTypeSchema,
  type ReasoningEffort,
  type RuntimeType,
} from "./bot.js";

export const AutomationTriggerTypeSchema = z.enum(["once", "interval", "cron"]);
export type AutomationTriggerType = z.infer<typeof AutomationTriggerTypeSchema>;

export const AutomationModeSchema = z.enum(["standard", "look_around"]);
export type AutomationMode = z.infer<typeof AutomationModeSchema>;

export const AutomationSessionStrategySchema = z.enum(["new_session", "reuse_channel"]);
export type AutomationSessionStrategy = z.infer<typeof AutomationSessionStrategySchema>;

export type AutomationRunStatus = "running" | "completed" | "suppressed" | "error";

export interface AutomationRecord {
  id: string;
  name: string;
  botId: string;
  channelId: string;
  runtimeType?: RuntimeType;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  sessionStrategy: AutomationSessionStrategy;
  workspaceRoot?: string;
  triggerType: AutomationTriggerType;
  runAt: string;
  intervalSec: number;
  cronExpr: string;
  eventFilter: Record<string, unknown>;
  prompt: string;
  mode: AutomationMode;
  enabled: boolean;
  lastRunAt: string;
  nextRunAt: string;
  runCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationRunRecord {
  id: string;
  automationId: string;
  channelId?: string;
  status: AutomationRunStatus;
  summary: string;
  startedAt: string;
  finishedAt: string;
}

export const CreateAutomationInputSchema = z.object({
  name: z.string().min(1).max(120),
  botId: z.string().min(1).optional(),
  channelId: z.string().min(1).optional(),
  runtimeType: RuntimeTypeSchema.optional(),
  model: z.string().trim().max(120).optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  sessionStrategy: AutomationSessionStrategySchema.optional().default("new_session"),
  workspaceRoot: z.string().optional().default(""),
  triggerType: AutomationTriggerTypeSchema,
  runAt: z.string().optional().default(""),
  intervalSec: z.number().int().min(0).optional().default(0),
  cronExpr: z.string().optional().default(""),
  eventFilter: z.record(z.string(), z.unknown()).optional().default({}),
  prompt: z.string().min(1).max(4000),
  mode: AutomationModeSchema.optional().default("standard"),
  enabled: z.boolean().optional().default(true),
});
export type CreateAutomationInput = z.infer<typeof CreateAutomationInputSchema>;

export const UpdateAutomationInputSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  botId: z.string().min(1).optional(),
  runtimeType: RuntimeTypeSchema.nullable().optional(),
  model: z.string().trim().max(120).nullable().optional(),
  reasoningEffort: ReasoningEffortSchema.nullable().optional(),
  sessionStrategy: AutomationSessionStrategySchema.optional(),
  workspaceRoot: z.string().optional(),
  triggerType: AutomationTriggerTypeSchema.optional(),
  runAt: z.string().optional(),
  intervalSec: z.number().int().min(0).optional(),
  cronExpr: z.string().optional(),
  eventFilter: z.record(z.string(), z.unknown()).optional(),
  prompt: z.string().min(1).max(4000).optional(),
  mode: AutomationModeSchema.optional(),
  enabled: z.boolean().optional(),
});
export type UpdateAutomationInput = z.infer<typeof UpdateAutomationInputSchema>;
