import { z } from "zod";

export const HOOK_EVENTS = [
  "dispatch.before",
  "turn.completed",
  "subsession.completed",
  "worktree.created",
  "approval.requested",
  "board.card_moved",
] as const;

export type HookEventName = (typeof HOOK_EVENTS)[number];
export type ObservationalHookEventName = Exclude<HookEventName, "dispatch.before">;
export const HookEventNameSchema = z.enum(HOOK_EVENTS);

export const UserHookRuleSchema = z.object({
  event: HookEventNameSchema,
  command: z.string().trim().min(1).max(1024).regex(/^[^\0]+$/),
  args: z.array(z.string().max(4096).regex(/^[^\0]*$/)).max(64).optional(),
  timeoutMs: z.number().int().min(500).max(120_000).optional(),
  enabled: z.boolean().optional(),
});
export type UserHookRule = z.infer<typeof UserHookRuleSchema>;

export interface UserHookRuleWithSource extends UserHookRule {
  source: "global" | "workspace";
  id?: string;
  createdBy?: string;
  createdAt?: string;
  updatedAt?: string;
  revision?: number;
  riskLevel?: "low" | "medium" | "high";
}

export const HookScopeSchema = z.enum(["global", "workspace"]);
export type HookScope = z.infer<typeof HookScopeSchema>;

export const HookRiskLevelSchema = z.enum(["low", "medium", "high"]);
export type HookRiskLevel = z.infer<typeof HookRiskLevelSchema>;

export interface StoredHookRule extends UserHookRule {
  id: string;
  scope: HookScope;
  workspaceRoot?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
  enabled: boolean;
  riskLevel: HookRiskLevel;
}

export interface HookAuditEntry {
  id: string;
  hookId?: string;
  action: "create" | "update" | "delete" | "enable" | "disable" | "migrate" | "restore";
  actor: string;
  at: string;
  scope: HookScope;
  workspaceRoot?: string;
  revision?: number;
  detail?: string;
  offerId?: string;
  proposedBy?: string;
  before?: StoredHookRule;
  after?: StoredHookRule;
  result?: "applied";
}

export const HOOK_OFFER_VALID_MS = 7 * 24 * 60 * 60_000;
export const HookChangeRequestSchema = z.object({
  action: z.enum(["create", "update", "delete", "enable", "disable"]),
  scope: HookScopeSchema,
  workspaceRoot: z.string().trim().min(1).max(4096).optional(),
  id: z.string().trim().min(1).max(256).optional(),
  expectedRevision: z.number().int().positive().optional(),
  rule: UserHookRuleSchema.optional(),
  patch: UserHookRuleSchema.partial().strict().optional(),
});

export interface HookChangePreview {
  action: z.infer<typeof HookChangeRequestSchema>["action"];
  scope: HookScope;
  workspaceRoot?: string;
  id?: string;
  expectedRevision?: number;
  rule: UserHookRule;
  riskLevel: HookRiskLevel;
}

export interface HooksConfigFile {
  version?: number;
  hooks: UserHookRule[];
}

export interface HooksConfigFileV2 {
  version: 2;
  hooks: StoredHookRule[];
}

export interface HookExecutionResult {
  command: string;
  ok: boolean;
  exitCode: number | null;
  error?: string;
}

export interface HookExecutionLogEntry {
  at: string;
  event: HookEventName;
  command: string;
  commandArgs?: string[];
  ok: boolean;
  exitCode: number | null;
  error?: string;
  workspaceRoot?: string;
  hookId?: string;
  scope?: HookScope;
}

export interface HooksPreferences {
  trustedWorkspaces: string[];
}

export const DEFAULT_HOOKS_PREFERENCES: HooksPreferences = {
  trustedWorkspaces: [],
};

export function cloneDefaultHooksPreferences(): HooksPreferences {
  return { trustedWorkspaces: [] };
}

export const HooksPreferencesPatchSchema = z.object({
  trustedWorkspaces: z.array(z.string().trim().min(1).max(1024)).max(200).optional(),
});
export type HooksPreferencesPatch = z.infer<typeof HooksPreferencesPatchSchema>;

export function normalizeHooksPreferences(raw: unknown): HooksPreferences {
  if (!raw || typeof raw !== "object") return cloneDefaultHooksPreferences();
  const obj = raw as Record<string, unknown>;
  const list = Array.isArray(obj.trustedWorkspaces)
    ? obj.trustedWorkspaces
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .map((x) => x.trim())
    : [];
  return {
    trustedWorkspaces: [...new Set(list)],
  };
}

export function mergeHooksPreferences(
  base: HooksPreferences,
  patch: HooksPreferencesPatch
): HooksPreferences {
  return normalizeHooksPreferences({
    ...base,
    ...patch,
    trustedWorkspaces: patch.trustedWorkspaces ?? base.trustedWorkspaces,
  });
}

export interface HooksListResponse {
  events: readonly HookEventName[];
  rules: UserHookRuleWithSource[];
  hooks?: StoredHookRule[];
  trustedWorkspaces: string[];
  workspaceTrusted: boolean;
  workspaces: { root: string; trusted: boolean }[];
}
