import { z } from "zod";
import { ReasoningEffortSchema, type ReasoningEffort } from "../reasoning-effort.js";

export { ReasoningEffortSchema, type ReasoningEffort };

export const RuntimeTypeSchema = z.enum([
  "acp",
  "dsh",
  "claude-sdk",
  "codex-app",
  "antigravity",
  "opencode",
  "pi",
  "pty",
  "mock",
]);
export type RuntimeType = z.infer<typeof RuntimeTypeSchema>;

export const InteractiveRuntimeTypeSchema = z.enum([
  "codex-app",
  "dsh",
  "claude-sdk",
  "antigravity",
  "opencode",
  "pi",
]);
export type InteractiveRuntimeType = z.infer<typeof InteractiveRuntimeTypeSchema>;

export const ApprovalPolicySchema = z.enum([
  "auto-safe",
  "ask-all",
  "full-auto",
]);
export type ApprovalPolicy = z.infer<typeof ApprovalPolicySchema>;

export const McpServerOAuthConfigSchema = z.object({
  enabled: z.boolean().optional(),
  clientId: z.string().max(512).optional(),
  clientSecret: z.string().max(1024).optional(),
  clearClientSecret: z.boolean().optional(),
  scopes: z.array(z.string().max(128)).max(32).optional(),
  authorizationEndpoint: z.string().max(1024).optional(),
  tokenEndpoint: z.string().max(1024).optional(),
  issuerUrl: z.string().max(1024).optional(),
  redirectUri: z.string().max(1024).optional(),
});
export type McpServerOAuthConfig = z.infer<typeof McpServerOAuthConfigSchema>;

export interface MaskedMcpOAuthConfig {
  enabled?: boolean;
  clientId?: string;
  hasClientSecret?: boolean;
  scopes?: string[];
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  issuerUrl?: string;
  redirectUri?: string;
}

export const McpServerConfigSchema = z.object({
  name: z.string().min(1),
  transport: z.enum(["http", "stdio"]),
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  oauth: McpServerOAuthConfigSchema.optional(),
});
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const RuntimeConfigSchema = z.object({
  binary: z.string().optional(),
  args: z.array(z.string()).optional(),
  model: z.string().optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  env: z.record(z.string(), z.string()).optional(),
  /** Maximum cumulative wait time (ms) for a single background task before stopping it. Defaults to 60 minutes. */
  backgroundTaskMaxWaitMs: z.number().int().positive().optional(),
  /** Maximum silence (ms) with no stream messages/heartbeats while awaiting background tasks. Defaults to 10 minutes. */
  backgroundTaskIdleTimeoutMs: z.number().int().positive().optional(),
  /** Disable Claude Code background subagents / tasks (injects CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 and foreground prompt constraint). */
  disableBackgroundTasks: z.boolean().optional(),
});
export type RuntimeConfig = z.infer<typeof RuntimeConfigSchema>;

export interface BotConfig {
  id: string;
  name: string;
  avatar: string;
  role: string;
  persona: string;
  personaPath: string;
  memoryPath: string;
  isMaster: boolean;
  /** Whether this non-master Bot is allowed to search conversations belonging to other Bots. Master Bots always can. */
  allowCrossBotSearch?: boolean;
  runtimeType: RuntimeType;
  runtimeConfig: RuntimeConfig;
  workspaceRoot: string;
  approvalPolicy: ApprovalPolicy;
  /** Optional per-Bot override for newly created Bot sessions; null/undefined follows global default. */
  sessionApprovalPolicy?: ApprovalPolicy | null;
  extraMcpServers: McpServerConfig[];
  enabled: boolean;
  /** Manual display ordering among non-master Bots (ascending). */
  sortOrder?: number;
  status?: "idle" | "busy";
  createdAt: string;
  updatedAt: string;
}

export const CreateBotInputSchema = z.object({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]{1,31}$/, "Bot ID 需为 2-32 位小写字母、数字、- 或 _")
    .optional(),
  name: z.string().min(1).max(64),
  avatar: z.string().optional().default(""),
  role: z.string().min(1).max(200),
  persona: z.string().min(1),
  isMaster: z.boolean().optional().default(false),
  allowCrossBotSearch: z.boolean().optional(),
  runtimeType: RuntimeTypeSchema.default("claude-sdk"),
  runtimeConfig: RuntimeConfigSchema.optional().default({}),
  workspaceRoot: z.string().optional().default(""),
  approvalPolicy: ApprovalPolicySchema.optional().default("auto-safe"),
  sessionApprovalPolicy: ApprovalPolicySchema.nullable().optional(),
  extraMcpServers: z.array(McpServerConfigSchema).optional().default([]),
});
export type CreateBotInput = z.infer<typeof CreateBotInputSchema>;

export const UpdateBotInputSchema = z.object({
  name: z.string().min(1).max(64).optional(),
  avatar: z.string().optional(),
  role: z.string().min(1).max(200).optional(),
  persona: z.string().min(1).optional(),
  isMaster: z.boolean().optional(),
  allowCrossBotSearch: z.boolean().optional(),
  runtimeType: RuntimeTypeSchema.optional(),
  runtimeConfig: RuntimeConfigSchema.optional(),
  workspaceRoot: z.string().optional(),
  approvalPolicy: ApprovalPolicySchema.optional(),
  sessionApprovalPolicy: ApprovalPolicySchema.nullable().optional(),
  extraMcpServers: z.array(McpServerConfigSchema).optional(),
  enabled: z.boolean().optional(),
});
export type UpdateBotInput = z.infer<typeof UpdateBotInputSchema>;
