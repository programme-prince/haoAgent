import { z } from "zod";

export const AiAccountProviderSchema = z.enum([
  "codex-app",
  "claude-sdk",
  "antigravity",
  "opencode",
  "dsh",
]);
export type AiAccountProvider = z.infer<typeof AiAccountProviderSchema>;

export const AI_ACCOUNT_PROVIDERS: readonly AiAccountProvider[] = [
  "codex-app",
  "claude-sdk",
  "antigravity",
  "opencode",
  "dsh",
] as const;

export const AiAccountAuthStateSchema = z.enum([
  "authenticated",
  "configured",
  "unauthenticated",
  "expired",
  "unknown",
]);
export type AiAccountAuthState = z.infer<typeof AiAccountAuthStateSchema>;

export type AiAccountIsolationMode = "env-home" | "native-vault";

export type AiQuotaBucketKind = "balance" | "bonus" | "cost";

export interface AiQuotaBucket {
  id: string;
  label: string;
  group?: string;
  window: "5h" | "weekly" | "monthly" | "other";
  usedPercent: number;
  remainingPercent: number;
  resetsAt: string | null;
  description?: string | null;
  /**
   * 金额型额度（钱包余额 / 赠金 / 累计消费）：存在时 UI 直接展示 `currency + amount`，
   * 不渲染百分比进度条；`usedPercent` / `remainingPercent` 仅作占位。
   */
  kind?: AiQuotaBucketKind;
  amount?: string | null;
  currency?: string | null;
}

export interface AiAccountQuotaSnapshot {
  status: "ok" | "unavailable" | "error";
  source: "cli" | "api";
  buckets: AiQuotaBucket[];
  planType?: string | null;
  error?: string | null;
  updatedAt: string;
}

export const AiAccountKindSchema = z.enum(["oauth", "custom-api"]);
export type AiAccountKind = z.infer<typeof AiAccountKindSchema>;

export const ClaudeCustomAuthModeSchema = z.enum(["auth-token", "api-key"]);
export type ClaudeCustomAuthMode = z.infer<typeof ClaudeCustomAuthModeSchema>;

export const CodexCustomWireApiSchema = z.enum(["responses", "chat"]);
export type CodexCustomWireApi = z.infer<typeof CodexCustomWireApiSchema>;

export const OpenCodeCustomProtocolSchema = z.enum(["openai", "anthropic"]);
export type OpenCodeCustomProtocol = z.infer<typeof OpenCodeCustomProtocolSchema>;

export interface AiCustomApiPublicConfig {
  baseUrl: string;
  apiKeyMask: string;
  hasApiKey: boolean;
  defaultModel?: string | null;
  claudeAuthMode?: ClaudeCustomAuthMode;
  codexWireApi?: CodexCustomWireApi;
  codexProviderId?: string | null;
  openCodeProtocol?: OpenCodeCustomProtocol;
  openCodeProviderId?: string | null;
  models?: string[];
}

export interface AiAccountRecord {
  id: string;
  provider: AiAccountProvider;
  accountKind?: AiAccountKind;
  customApi?: AiCustomApiPublicConfig | null;
  magpieRoute?: AiMagpieRoute;
  displayName: string | null;
  email: string | null;
  providerAccountId: string | null;
  planLabel: string | null;
  authState: AiAccountAuthState;
  authMethod: string | null;
  authDetail?: string | null;
  homeDir?: string;
  paused: boolean;
  cooldownUntil: number | null;
  cooldownReason: string | null;
  quota?: AiAccountQuotaSnapshot | null;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AiSystemDefaultAccountStatus {
  authState: AiAccountAuthState;
  /** 账号显示名 / 用户名（如 DeepSeek Platform profile name）。 */
  displayName?: string | null;
  email: string | null;
  planLabel: string | null;
  authMethod: string | null;
  detail: string | null;
  quota?: AiAccountQuotaSnapshot | null;
}

export interface AiNativeCurrentAccountInfo {
  email: string | null;
  subject: string | null;
  authMethod: string;
  tierLabel: string | null;
  expiresAt: number | null;
  matchedAccountId: string | null;
  quota?: AiAccountQuotaSnapshot | null;
}

export interface AiAccountConnection {
  endpointOrigin?: string;
  model?: string;
  ccSwitchProvider?: string;
  magpieRoute?: AiMagpieRoute;
}

export interface AiMagpieRoute {
  gatewayOrigin: string;
  route?: string;
  upstreams: string[];
}

export type AiEffectiveAccountSource = "system-default" | "managed" | "custom-api" | "cc-switch" | "native";

export interface CcSwitchProviderSummary {
  id: string;
  appType: string;
  provider: "codex-app" | "claude-sdk" | null;
  name: string;
  endpointOrigin: string | null;
  current: boolean;
  importStatus: "ready" | "unsupported" | "oauth" | "incomplete";
}

export const ImportCcSwitchProviderInputSchema = z.object({
  id: z.string().min(1).max(256),
  appType: z.string().min(1).max(64),
});
export type ImportCcSwitchProviderInput = z.infer<typeof ImportCcSwitchProviderInputSchema>;

export interface AiSystemWritePreview {
  confirmation: string;
  ccSwitchMayOverwrite: boolean;
}

export const ConfirmAiSystemWriteInputSchema = z.object({
  confirmation: z.string().uuid(),
});

export interface AiProviderAccountGroup {
  provider: AiAccountProvider;
  displayName: string;
  subtitle: string;
  isolationMode: AiAccountIsolationMode;
  activeAccountId: string | null;
  effectiveSource?: AiEffectiveAccountSource;
  systemDefaultConnection?: AiAccountConnection;
  systemDefaultStatus?: AiSystemDefaultAccountStatus;
  currentNativeAccount?: AiNativeCurrentAccountInfo | null;
  accounts: AiAccountRecord[];
  todayTokens: number;
  supportsDeviceLogin?: boolean;
  supportsTerminalLogin?: boolean;
  supportsCustomApi?: boolean;
  /** 支持把本机当前登录凭证导入为托管账号（如 OpenCode、DeepSeek Harness）。 */
  supportsImportCurrent?: boolean;
}

export interface AiAccountModelSyncSummary {
  provider: AiAccountProvider;
  updatedBots: number;
  updatedSessions: number;
  botIds: string[];
  channelIds: string[];
  catalogReady: boolean;
  fallbackDefaultModel?: string | null;
}

export interface AiAccountsSnapshot {
  autoSwitchEnabled: boolean;
  shareCodexHistory: boolean;
  providers: AiProviderAccountGroup[];
  updatedAt: string;
  modelSync?: AiAccountModelSyncSummary;
}

export const UpdateAiAccountsSettingsInputSchema = z.object({
  autoSwitchEnabled: z.boolean().optional(),
  shareCodexHistory: z.boolean().optional(),
});
export type UpdateAiAccountsSettingsInput = z.infer<typeof UpdateAiAccountsSettingsInputSchema>;

export const SelectAiAccountInputSchema = z.object({
  accountId: z.string().min(1).max(128).nullable(),
});
export type SelectAiAccountInput = z.infer<typeof SelectAiAccountInputSchema>;

export const UpdateAiAccountInputSchema = z.object({
  displayName: z.string().max(120).nullable().optional(),
  paused: z.boolean().optional(),
  clearCooldown: z.boolean().optional(),
});
export type UpdateAiAccountInput = z.infer<typeof UpdateAiAccountInputSchema>;

export const ReorderAiAccountsInputSchema = z.object({
  accountIds: z.array(z.string().min(1).max(128)).max(256),
});
export type ReorderAiAccountsInput = z.infer<typeof ReorderAiAccountsInputSchema>;

export const StartAiAccountLoginInputSchema = z.object({
  accountId: z.string().min(1).max(128).optional(),
  displayName: z.string().max(120).optional(),
  mode: z.enum(["link", "device", "terminal"]).optional(),
});
export type StartAiAccountLoginInput = z.infer<typeof StartAiAccountLoginInputSchema>;

export interface AiAccountLoginResult {
  ok: boolean;
  launched: boolean;
  provider: AiAccountProvider;
  accountId?: string;
  mode?: "link" | "device" | "terminal";
  sessionId?: string;
  status?: "waiting" | "success" | "failed" | "cancelled";
  loginUrl?: string;
  userCode?: string;
  command: string;
  output?: string;
  message: string;
  messageCode?: string;
  messageParams?: Record<string, string | number>;
}

const HttpBaseUrlSchema = z
  .string()
  .trim()
  .min(1, "请填写 Base URL")
  .max(512, "Base URL 过长")
  .refine((val) => {
    try {
      const u = new URL(val);
      return u.protocol === "http:" || u.protocol === "https:";
    } catch {
      return false;
    }
  }, "Base URL 必须是有效的 http:// 或 https:// 地址");

export const UpsertCustomApiAccountInputSchema = z.object({
  displayName: z.string().trim().min(1, "请填写账户名称").max(120),
  baseUrl: HttpBaseUrlSchema,
  /** Optional when updating an existing account (omit/empty preserves the current key). */
  apiKey: z.string().trim().max(4096).optional(),
  defaultModel: z.string().trim().max(200).nullable().optional(),
  claudeAuthMode: ClaudeCustomAuthModeSchema.optional(),
  codexWireApi: CodexCustomWireApiSchema.optional(),
  openCodeProtocol: OpenCodeCustomProtocolSchema.optional(),
  models: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
  selectAfterSave: z.boolean().optional(),
});
export type UpsertCustomApiAccountInput = z.infer<typeof UpsertCustomApiAccountInputSchema>;

export const TestCustomApiConnectionInputSchema = z.object({
  accountId: z.string().min(1).max(128).optional(),
  baseUrl: HttpBaseUrlSchema.optional(),
  apiKey: z.string().trim().max(4096).optional(),
  defaultModel: z.string().trim().max(200).nullable().optional(),
  claudeAuthMode: ClaudeCustomAuthModeSchema.optional(),
  codexWireApi: CodexCustomWireApiSchema.optional(),
  openCodeProtocol: OpenCodeCustomProtocolSchema.optional(),
});
export type TestCustomApiConnectionInput = z.infer<typeof TestCustomApiConnectionInputSchema>;

export interface AiCustomApiTestResult {
  ok: boolean;
  statusCode?: number;
  latencyMs: number;
  endpoint: string;
  message: string;
  modelCount?: number;
  sampleModels?: string[];
}
