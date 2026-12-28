import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AiAccountWatchFile } from "./ai-account-watcher.js";
import { getMagpieConfigDir } from "./magpie-usage.js";
import {
  AI_ACCOUNT_PROVIDERS,
  type AiAccountConnection,
  type AiAccountAuthState,
  type AiAccountKind,
  type AiAccountProvider,
  type AiAccountQuotaSnapshot,
  type AiAccountRecord,
  type AiAccountsSnapshot,
  type AiCustomApiPublicConfig,
  type AiCustomApiTestResult,
  type AiNativeCurrentAccountInfo,
  type AiProviderAccountGroup,
  type AiSystemDefaultAccountStatus,
  type AiSystemWritePreview,
  type ImportCcSwitchProviderInput,
  type RuntimeModelOption,
  type RuntimeType,
  type TestCustomApiConnectionInput,
  type UpdateAiAccountInput,
  type UpdateAiAccountsSettingsInput,
  type UpsertCustomApiAccountInput,
  CodedError,
} from "@haoagent/shared";
import {
  CUSTOM_OPENCODE_PROVIDER_ID,
  buildCustomApiLaunchEnv,
  extractBaseUrlHost,
  normalizeCustomBaseUrl,
  readStoredCustomApiConfig,
  sanitizeClaudeCustomSettingsIfNeeded,
  sanitizeCodexCustomConfigIfNeeded,
  testCustomApiConnection,
  toPublicCustomApiConfig,
  writeCustomApiAccountFiles,
  type StoredCustomApiConfig,
} from "./ai-account-custom-api.js";
import {
  accountEndpointOrigin,
  getActiveCcSwitchProviders,
  getCcSwitchImport,
  listCcSwitchProviders,
  publicAccountModel,
  readAccountConfigJson,
  readAccountConfigText,
  readClaudeConnection,
  readCodexConnection,
} from "./cc-switch-accounts.js";
import {
  buildManagedLoginTemplate,
  buildSystemConfig,
  readSystemConfig,
  replaceSystemConfig,
  type SystemWriteEngine,
} from "./ai-account-system-write.js";
import { readMagpieAccountRoutes } from "./magpie-accounts.js";
import {
  NativeAntigravityCredentialBridge,
  parseAntigravityCredential,
  type AntigravityCredentialBackend,
  type ParsedAntigravityCredential,
} from "./antigravity-credential-bridge.js";
import {
  parseCodexCustomProviderInfo,
  parseCodexProviderSettings,
  readOpenCodeDataDirAuth,
  readOpenCodeLocalAuthEntries,
  type OpenCodeLocalAuthSnapshot,
} from "@haoagent/runtime";
import {
  fetchAntigravityQuota,
  fetchClaudeQuota,
  fetchCodexQuota,
  fetchDshAccount,
  readDshCredentialGrant,
  type DshAccountFetchResult,
  type DshAccountProfile,
} from "./ai-account-quota.js";

interface PersistedAccountEntry {
  id: string;
  provider: AiAccountProvider;
  accountKind?: AiAccountKind;
  customApi?: AiCustomApiPublicConfig | null;
  displayName: string | null;
  email: string | null;
  providerAccountId: string | null;
  planLabel: string | null;
  authState: AiAccountAuthState;
  authMethod: string | null;
  authDetail: string | null;
  homeDir?: string;
  paused: boolean;
  cooldownUntil: number | null;
  cooldownReason: string | null;
  quota?: AiAccountQuotaSnapshot | null;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface PersistedAiAccountsState {
  version: 1;
  autoSwitchEnabled: boolean;
  shareCodexHistory: boolean;
  activeAccountIds: Partial<Record<AiAccountProvider, string | null>>;
  systemDefaultCooldowns: Partial<Record<AiAccountProvider, { until: number; reason: string }>>;
  systemDefaultQuotas: Partial<Record<AiAccountProvider, AiAccountQuotaSnapshot | null>>;
  /** 需要远端查询才能获得的系统默认账号资料（如 DeepSeek Harness 用户名 / 脱敏邮箱）。 */
  systemDefaultProfiles?: Partial<
    Record<AiAccountProvider, { displayName: string | null; email: string | null }>
  >;
  antigravityNativeQuota?: AiAccountQuotaSnapshot | null;
  accounts: Record<AiAccountProvider, PersistedAccountEntry[]>;
}

interface PendingSystemWrite {
  confirmation: string;
  accountId: string;
  target: string;
  systemHash: string | null;
  accountHash: string;
  ccSwitchMayOverwrite: boolean;
  expiresAt: number;
}

interface AntigravityVaultEntry {
  id: string;
  credentials: string;
  email: string | null;
  subject: string | null;
  authMethod: string;
  tierLabel: string | null;
  expiresAt: number | null;
  updatedAt: string;
}

interface AntigravityVaultFile {
  version: 1;
  entries: Record<string, AntigravityVaultEntry>;
}

export interface ActiveAccountModelHint {
  provider: AiAccountProvider;
  activeAccountId: string | null;
  accountKind: AiAccountKind | "system-default" | "native";
  isCustomApi: boolean;
  defaultModel: string | null;
  knownModelIds: string[];
  quickModels: RuntimeModelOption[];
  endpointHost?: string;
  fingerprint: string;
}

function hashFingerprintPart(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

function extractSafeEndpointHost(rawUrl: string | undefined | null): string | undefined {
  if (!rawUrl?.trim()) return undefined;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.host || undefined;
  } catch {
    return undefined;
  }
}

function isOfficialOpenAiBaseUrl(rawUrl: string | undefined): boolean {
  const host = extractSafeEndpointHost(rawUrl)?.toLowerCase();
  if (!host) return true;
  return host === "api.openai.com" || host === "chatgpt.com" || host.endsWith(".openai.com");
}

function isOfficialAnthropicBaseUrl(rawUrl: string | undefined): boolean {
  const host = extractSafeEndpointHost(rawUrl)?.toLowerCase();
  if (!host) return true;
  return host === "api.anthropic.com" || host.endsWith(".anthropic.com");
}

function buildQuickModelsFromIds(
  provider: AiAccountProvider,
  ids: readonly string[],
  defaultModel: string | null,
  endpointHost?: string
): RuntimeModelOption[] {
  const normalizeId = (rawId: string): string =>
    provider === "opencode" && !rawId.startsWith(`${CUSTOM_OPENCODE_PROVIDER_ID}/`)
      ? `${CUSTOM_OPENCODE_PROVIDER_ID}/${rawId}`
      : rawId;
  const normalizedDefault = defaultModel?.trim() ? normalizeId(defaultModel.trim()) : null;
  const deduped: Array<{ id: string; label: string }> = [];
  const seen = new Set<string>();
  const push = (raw: string | null | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    const id = normalizeId(trimmed);
    if (seen.has(id)) return;
    seen.add(id);
    const label =
      provider === "opencode" && trimmed.startsWith(`${CUSTOM_OPENCODE_PROVIDER_ID}/`)
        ? trimmed.slice(CUSTOM_OPENCODE_PROVIDER_ID.length + 1) || trimmed
        : trimmed;
    deduped.push({ id, label });
  };
  push(defaultModel);
  for (const id of ids) push(id);
  const models: RuntimeModelOption[] = deduped.map(({ id, label }, idx) => {
    const isDefault = normalizedDefault ? id === normalizedDefault : idx === 0;
    return {
      id,
      label,
      ...(endpointHost ? { description: `来自第三方 API（${endpointHost}）` } : {}),
      isDefault,
    };
  });
  models.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
  return models;
}

function readCodexLocalCatalogModels(codexHomeDir: string): {
  defaultModel: string | null;
  knownModelIds: string[];
  quickModels: RuntimeModelOption[];
  isCustomProvider: boolean;
  endpointHost?: string;
  configHash: string;
} {
  const cfgText = readAccountConfigText(path.join(codexHomeDir, "config.toml"));
  const authText = readAccountConfigText(path.join(codexHomeDir, "auth.json"));
  const settings = parseCodexProviderSettings(cfgText);
  const endpointHost = extractSafeEndpointHost(settings?.baseUrl);
  const isCustomProvider = Boolean(
    (settings?.provider && settings.provider !== "openai") ||
      (settings?.baseUrl && !isOfficialOpenAiBaseUrl(settings.baseUrl))
  );
  const defaultModel = publicAccountModel(settings?.model) ?? null;
  const configHash = hashFingerprintPart(`${cfgText}\0${authText}`);

  if (isCustomProvider) {
    const quickModels = defaultModel
      ? buildQuickModelsFromIds("codex-app", [], defaultModel, endpointHost)
      : [];
    return {
      defaultModel,
      knownModelIds: quickModels.map((m) => m.id),
      quickModels,
      isCustomProvider: true,
      endpointHost,
      configHash,
    };
  }

  // Official OpenAI Codex: read local catalog json/cache when available.
  const catalogMatch = cfgText.match(/^\s*model_catalog_json\s*=\s*["']([^"']+)["']/m);
  const catalogPaths = [catalogMatch?.[1]?.trim(), path.join(codexHomeDir, "models_cache.json")].filter(
    (p): p is string => Boolean(p)
  );
  const seenIds = new Set<string>();
  const quickModels: RuntimeModelOption[] = [];
  for (const catalogPath of catalogPaths) {
    if (quickModels.length > 0) break;
    try {
      if (!fs.existsSync(catalogPath) || !fs.statSync(catalogPath).isFile()) continue;
      const parsed = JSON.parse(fs.readFileSync(catalogPath, "utf-8")) as {
        models?: Array<{ id?: string; model?: string; slug?: string; displayName?: string; display_name?: string; hidden?: boolean }>;
        data?: Array<{ id?: string; model?: string; slug?: string; displayName?: string; display_name?: string; hidden?: boolean }>;
      };
      const items = parsed.models ?? parsed.data ?? [];
      for (const item of items) {
        if (item.hidden) continue;
        const id = (item.model || item.id || item.slug || "").trim();
        if (!id || seenIds.has(id)) continue;
        seenIds.add(id);
        quickModels.push({
          id,
          label: (item.displayName || item.display_name || id).trim(),
          ...(defaultModel === id ? { isDefault: true } : {}),
        });
      }
    } catch {
      // ignore unreadable local cache
    }
  }
  if (defaultModel && !seenIds.has(defaultModel)) {
    quickModels.unshift({
      id: defaultModel,
      label: defaultModel,
      isDefault: true,
    });
  }
  if (quickModels.length > 0 && !quickModels.some((m) => m.isDefault)) {
    quickModels[0] = { ...quickModels[0], isDefault: true };
  }
  return {
    defaultModel,
    knownModelIds: quickModels.map((m) => m.id),
    quickModels,
    isCustomProvider: false,
    endpointHost,
    configHash,
  };
}

export interface FailoverResult {
  switched: boolean;
  fromLabel?: string;
  toLabel?: string;
  toAccountId?: string | null;
  reason?:
    | "disabled"
    | "no_other_account"
    | "all_paused"
    | "all_cooling_down"
    | "not_signed_in"
    | "switch_failed";
  detail?: string;
}

export interface AiAccountQuotaFetcher {
  fetchAntigravity(binaryOverride?: string): Promise<AiAccountQuotaSnapshot>;
  fetchCodex(codexHomeDir: string, binaryOverride?: string): Promise<AiAccountQuotaSnapshot>;
  fetchClaude(claudeConfigDir: string): Promise<AiAccountQuotaSnapshot>;
  fetchDsh?(dshHomeDir: string): Promise<DshAccountFetchResult>;
}

export interface AiAccountStoreOptions {
  dataDir: string;
  db?: DatabaseSync;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  antigravityBridge?: AntigravityCredentialBackend;
  quotaFetcher?: AiAccountQuotaFetcher;
  now?: () => number;
}

const PROVIDER_META: Record<
  AiAccountProvider,
  {
    displayName: string;
    subtitle: string;
    isolationMode: "env-home" | "native-vault";
    supportsDeviceLogin?: boolean;
    supportsTerminalLogin?: boolean;
    supportsCustomApi?: boolean;
    supportsImportCurrent?: boolean;
  }
> = {
  "codex-app": {
    displayName: "OpenAI Codex",
    subtitle: "通过隔离 CODEX_HOME 同时登录多个 OpenAI / ChatGPT 账号或接入第三方中转 API，共享 skills 与配置",
    isolationMode: "env-home",
    supportsDeviceLogin: true,
    supportsTerminalLogin: true,
    supportsCustomApi: true,
  },
  "claude-sdk": {
    displayName: "Claude Code",
    subtitle: "通过隔离 CLAUDE_CONFIG_DIR 同时登录多个 Anthropic 账号或接入第三方中转 API，共享 skills/plugins 与设置",
    isolationMode: "env-home",
    supportsDeviceLogin: false,
    supportsTerminalLogin: true,
    supportsCustomApi: true,
  },
  antigravity: {
    displayName: "Antigravity (Google / Gemini)",
    subtitle: "与本机 agy CLI 共用 Google 账户；切换会同步更新本机默认 agy 登录凭证",
    isolationMode: "native-vault",
    supportsDeviceLogin: false,
    supportsTerminalLogin: true,
    supportsCustomApi: false,
  },
  opencode: {
    displayName: "OpenCode",
    subtitle: "通过隔离 XDG 目录同时管理多套 OpenCode 供应商凭证或第三方兼容 API 配置",
    isolationMode: "env-home",
    supportsDeviceLogin: false,
    supportsTerminalLogin: true,
    supportsCustomApi: true,
    supportsImportCurrent: true,
  },
  dsh: {
    displayName: "DeepSeek Harness",
    subtitle: "通过隔离 DSH_HOME 管理 DeepSeek 账号；请先在 DeepSeek Harness 官方桌面端登录，再导入当前账号",
    isolationMode: "env-home",
    supportsDeviceLogin: false,
    supportsTerminalLogin: false,
    supportsCustomApi: false,
    supportsImportCurrent: true,
  },
};

const CODEX_SHARED_DIRS = ["skills", "rules", "plugins"] as const;
const CODEX_HISTORY_DIRS = ["sessions", "archived_sessions"] as const;
const CLAUDE_SHARED_DIRS = ["skills", "commands", "agents", "plugins", "hooks"] as const;

export function isAiAccountProvider(type: RuntimeType | string): type is AiAccountProvider {
  return (AI_ACCOUNT_PROVIDERS as readonly string[]).includes(type);
}

function emptyState(): PersistedAiAccountsState {
  return {
    version: 1,
    autoSwitchEnabled: false,
    shareCodexHistory: true,
    activeAccountIds: {},
    systemDefaultCooldowns: {},
    systemDefaultQuotas: {},
    systemDefaultProfiles: {},
    antigravityNativeQuota: null,
    accounts: {
      "codex-app": [],
      "claude-sdk": [],
      antigravity: [],
      opencode: [],
      dsh: [],
    },
  };
}

function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const raw = Buffer.from(parts[1].replace(/[\r\n]/g, ""), "base64url").toString("utf8");
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function getString(obj: Record<string, unknown> | null | undefined, key: string): string | null {
  const value = obj?.[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function getObj(obj: Record<string, unknown> | null | undefined, key: string): Record<string, unknown> | null {
  const value = obj?.[key];
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function formatPlanLabel(raw: string | null): string | null {
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower.includes("enterprise")) return "Enterprise";
  if (lower.includes("team")) return "Team";
  if (lower.includes("max")) return "Max";
  if (lower.includes("pro")) return "Pro";
  if (lower.includes("plus")) return "Plus";
  if (lower.includes("free")) return "Free";
  return raw;
}

export interface ParsedCodexAuth {
  authState: AiAccountAuthState;
  email: string | null;
  providerAccountId: string | null;
  planLabel: string | null;
  authMethod: string | null;
  detail: string | null;
}

/**
 * Parse Codex `auth.json` (JWT `id_token` claims or `OPENAI_API_KEY`),
 * matching the OpenAI token schema used by `codex login`.
 */
export function parseCodexAuthFile(authFilePath: string): ParsedCodexAuth {
  const codexDir = path.dirname(authFilePath);
  const cfgPath = path.join(codexDir, "config.toml");
  try {
    if (fs.existsSync(cfgPath)) {
      const customInfo = parseCodexCustomProviderInfo(fs.readFileSync(cfgPath, "utf8"));
      if (customInfo) {
        let host = "";
        if (customInfo.baseUrl) {
          try {
            host = new URL(customInfo.baseUrl).host;
          } catch {
            // Invalid URLs can contain credentials. Never display the original text.
          }
        }
        return {
          authState: "configured",
          email: null,
          providerAccountId: null,
          planLabel: "自定义接口",
          authMethod: "custom-provider",
          detail: host
            ? `自定义供应商（${customInfo.provider} · ${host}）`
            : `自定义供应商（${customInfo.provider}）`,
        };
      }
    }
  } catch {
    // ignore malformed config.toml
  }

  const parsed = readJsonObject(authFilePath);
  if (!parsed) {
    return {
      authState: "unauthenticated",
      email: null,
      providerAccountId: null,
      planLabel: null,
      authMethod: null,
      detail: "尚未登录",
    };
  }
  const tokens = getObj(parsed, "tokens");
  if (tokens && Object.keys(tokens).length > 0) {
    const idToken = getString(tokens, "id_token") ?? getString(tokens, "idToken");
    const jwt = idToken ? decodeJwtPayload(idToken) : null;
    const authClaim = getObj(jwt, "https://api.openai.com/auth");
    const profileClaim = getObj(jwt, "https://api.openai.com/profile");
    const email = getString(jwt, "email") ?? getString(profileClaim, "email");
    const providerAccountId =
      getString(tokens, "account_id") ??
      getString(tokens, "accountId") ??
      getString(authClaim, "chatgpt_account_id") ??
      getString(jwt, "chatgpt_account_id");
    const workspaceName =
      getString(authClaim, "workspace_name") ?? getString(profileClaim, "workspace_name");
    const planType = formatPlanLabel(getString(authClaim, "chatgpt_plan_type"));
    const planLabel = workspaceName || planType;
    return {
      authState: "authenticated",
      email,
      providerAccountId,
      planLabel,
      authMethod: "chatgpt-oauth",
      detail: email ? `已登录（${email}）` : "官方 OAuth 已登录",
    };
  }
  const apiKey = getString(parsed, "OPENAI_API_KEY");
  if (apiKey) {
    const suffix = apiKey.length >= 6 ? `…${apiKey.slice(-4)}` : "";
    return {
      authState: "configured",
      email: null,
      providerAccountId: null,
      planLabel: "API Key",
      authMethod: "api-key",
      detail: `已配置 OpenAI API Key${suffix ? ` (${suffix})` : ""}`,
    };
  }
  return {
    authState: "unauthenticated",
    email: null,
    providerAccountId: null,
    planLabel: null,
    authMethod: null,
    detail: "尚未登录",
  };
}

export interface ParsedClaudeAuth {
  authState: AiAccountAuthState;
  email: string | null;
  providerAccountId: string | null;
  planLabel: string | null;
  authMethod: string | null;
  detail: string | null;
}

/**
 * Parse Claude Code credentials & identity from a Claude config directory
 * (`.credentials.json`, `.claude.json`, and `settings.json`).
 */
export function parseClaudeAccountDir(configDir: string, systemHomeDir?: string): ParsedClaudeAuth {
  const creds = readJsonObject(path.join(configDir, ".credentials.json"));
  const oauthCred = getObj(creds, "claudeAiOauth");

  // For system default (`~/.claude`), Claude Code stores account metadata in `~/.claude.json`;
  // for custom `CLAUDE_CONFIG_DIR`, it stores `.claude.json` inside `CLAUDE_CONFIG_DIR`.
  const claudeJson =
    readJsonObject(path.join(configDir, ".claude.json")) ??
    (systemHomeDir ? readJsonObject(path.join(systemHomeDir, ".claude.json")) : null);
  const oauthAccount = getObj(claudeJson, "oauthAccount");

  const email =
    getString(oauthAccount, "emailAddress") ??
    getString(oauthAccount, "email");
  const providerAccountId =
    getString(oauthAccount, "accountUuid") ??
    getString(oauthAccount, "organizationUuid");
  const orgName = getString(oauthAccount, "organizationName");
  const subType =
    formatPlanLabel(getString(oauthCred, "subscriptionType")) ??
    formatPlanLabel(getString(oauthAccount, "billingType"));
  const planLabel = subType || orgName;

  const settings = readJsonObject(path.join(configDir, "settings.json"));
  const settingsEnv = getObj(settings, "env");
  const apiKey = getString(settingsEnv, "ANTHROPIC_API_KEY");
  const authToken = getString(settingsEnv, "ANTHROPIC_AUTH_TOKEN");
  const baseUrl = getString(settingsEnv, "ANTHROPIC_BASE_URL");

  const hasOAuthCred = Boolean(
    oauthCred && (getString(oauthCred, "accessToken") || getString(oauthCred, "refreshToken"))
  );
  const hasAnyCreds = Boolean(creds && Object.keys(creds).length > 0);

  if (!(apiKey || authToken) && (hasOAuthCred || hasAnyCreds)) {
    return {
      authState: "authenticated",
      email,
      providerAccountId,
      planLabel,
      authMethod: "claude-oauth",
      detail: email ? `已登录（${email}）` : "官方 OAuth 已登录",
    };
  }
  if (!(apiKey || authToken) && email && providerAccountId) {
    // On macOS, OAuth tokens can live in Keychain while `.claude.json` holds `oauthAccount`.
    return {
      authState: "authenticated",
      email,
      providerAccountId,
      planLabel,
      authMethod: "claude-oauth",
      detail: `已登录（${email}）`,
    };
  }
  if (apiKey || authToken) {
    return {
      authState: "configured",
      email: null,
      providerAccountId: null,
      planLabel: baseUrl ? "自定义接口" : "API Key",
      authMethod: baseUrl ? "custom-endpoint" : "api-key",
      detail: baseUrl ? `自定义接口 (${accountEndpointOrigin(baseUrl) ?? ""})` : "已配置 Anthropic API Key / Token",
    };
  }
  return {
    authState: "unauthenticated",
    email: null,
    providerAccountId: null,
    planLabel: null,
    authMethod: null,
    detail: "尚未登录",
  };
}

export interface ParsedOpenCodeAuth {
  authState: AiAccountAuthState;
  providers: string[];
  hasOfficialOAuth: boolean;
  email: string | null;
  providerAccountId: string | null;
  detail: string | null;
}

function formatOpenCodeAuthSnapshot(snapshot: OpenCodeLocalAuthSnapshot): ParsedOpenCodeAuth {
  const { providers, hasOfficialOAuth, email, providerAccountId } = snapshot;
  if (providers.length === 0 && !hasOfficialOAuth) {
    return {
      authState: "unauthenticated",
      providers: [],
      hasOfficialOAuth: false,
      email: null,
      providerAccountId: null,
      detail: "尚未配置凭证",
    };
  }
  const preview = providers.slice(0, 3).join("、");
  const suffix = providers.length > 3 ? ` 等 ${providers.length} 项` : "";
  if (hasOfficialOAuth) {
    return {
      authState: "authenticated",
      providers,
      hasOfficialOAuth: true,
      email,
      providerAccountId,
      detail: email ? `已登录（${email}）` : `已登录 OpenCode 官方账号（${preview}${suffix}）`,
    };
  }
  return {
    authState: "configured",
    providers,
    hasOfficialOAuth: false,
    email: null,
    providerAccountId: null,
    detail: `已配置：${preview}${suffix}`,
  };
}

export function parseOpenCodeDataDir(dataDir: string): ParsedOpenCodeAuth {
  return formatOpenCodeAuthSnapshot(readOpenCodeDataDirAuth(dataDir));
}

export function parseOpenCodeAuthFile(authFilePath: string): ParsedOpenCodeAuth {
  const obj = readJsonObject(authFilePath);
  if (!obj) {
    return formatOpenCodeAuthSnapshot({
      providers: [],
      hasOfficialOAuth: false,
      email: null,
      providerAccountId: null,
    });
  }
  const providers: string[] = [];
  let hasOfficialOAuth = false;
  let email: string | null = null;
  let providerAccountId: string | null = null;
  for (const [key, val] of Object.entries(obj)) {
    if (val == null) continue;
    if (typeof val === "string" && !val.trim()) continue;
    if (typeof val === "object" && Object.keys(val as Record<string, unknown>).length === 0) continue;
    providers.push(key);
    if (
      /^opencode$/i.test(key) &&
      typeof val === "object" &&
      !Array.isArray(val) &&
      (val as { type?: string }).type === "oauth"
    ) {
      hasOfficialOAuth = true;
      const valObj = val as Record<string, unknown>;
      const meta = getObj(valObj, "metadata");
      email = getString(meta, "email") ?? getString(valObj, "email");
      providerAccountId =
        getString(meta, "accountID") ??
        getString(meta, "accountId") ??
        getString(valObj, "accountID") ??
        getString(valObj, "accountId");
    }
  }
  return formatOpenCodeAuthSnapshot({ providers, hasOfficialOAuth, email, providerAccountId });
}

function ensureDirLink(sourceDir: string, targetLink: string): void {
  try {
    if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) return;
    if (fs.existsSync(targetLink)) return;
    try {
      fs.lstatSync(targetLink);
      return; // Broken symlink already exists; do not clobber
    } catch {
      // Not present; proceed
    }
    fs.mkdirSync(path.dirname(targetLink), { recursive: true });
    fs.symlinkSync(sourceDir, targetLink, process.platform === "win32" ? "junction" : "dir");
  } catch {
    // Non-fatal: isolated directory still works without shared link
  }
}

function removeDirLinkIfSymlink(targetLink: string): void {
  try {
    const stat = fs.lstatSync(targetLink);
    if (stat.isSymbolicLink()) {
      fs.unlinkSync(targetLink);
      return;
    }
    // On Windows, junctions can sometimes report via readlinkSync
    if (process.platform === "win32") {
      try {
        fs.readlinkSync(targetLink);
        fs.rmdirSync(targetLink);
      } catch {
        // Not a junction; keep real directory untouched
      }
    }
  } catch {
    // Missing or unreadable; ignore
  }
}

function copyFileIfAbsent(src: string, dest: string): void {
  try {
    if (!fs.existsSync(src) || fs.existsSync(dest)) return;
    if (!fs.statSync(src).isFile()) return;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  } catch {
    // Non-fatal
  }
}

function copyManagedLoginConfigIfAbsent(provider: SystemWriteEngine, src: string, dest: string): void {
  if (fs.existsSync(dest)) return;
  try {
    const config = buildManagedLoginTemplate(provider, fs.readFileSync(src, "utf8"));
    fs.writeFileSync(dest, config, { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch {
    // Login can proceed with its own settings if the system template is missing or invalid.
  }
}

interface ParsedDshCredentials {
  authState: "authenticated" | "unauthenticated";
  authMethod: string | null;
  authDetail: string;
  providerAccountId: string | null;
  hasDeepSeekAccount: boolean;
}

/**
 * Parses the subset of DeepSeek Harness's `$DSH_HOME/.credentials.yaml` we need:
 * only checks the presence of `deepseek-account-platform/default.payload.token`;
 * the token itself is never surfaced or persisted outside the credential file.
 */
export function parseDshCredentialsFile(filePath: string): ParsedDshCredentials {
  const grant = readDshCredentialGrant(filePath);
  if (!grant) {
    return {
      authState: "unauthenticated",
      authMethod: null,
      authDetail: "尚未登录",
      providerAccountId: null,
      hasDeepSeekAccount: false,
    };
  }
  return {
    authState: "authenticated",
    authMethod: "dsh-account",
    authDetail: "DeepSeek 账号已登录",
    providerAccountId: crypto.createHash("sha256").update(grant.token).digest("hex").slice(0, 12),
    hasDeepSeekAccount: true,
  };
}

export class AiAccountStore {
  private readonly rootDir: string;
  private readonly statePath: string;
  private readonly agyVaultPath: string;
  private readonly homeDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly db?: DatabaseSync;
  private readonly agyBridge: AntigravityCredentialBackend;
  private readonly quotaFetcher: AiAccountQuotaFetcher;
  private readonly now: () => number;
  private activeRuntimeChecker?: (provider: AiAccountProvider) => boolean;
  private readonly pendingSystemWrites = new Map<SystemWriteEngine, PendingSystemWrite>();
  private lastNativeAccount: AiNativeCurrentAccountInfo | null = null;
  private state: PersistedAiAccountsState;

  setActiveRuntimeChecker(checker?: (provider: AiAccountProvider) => boolean): void {
    this.activeRuntimeChecker = checker;
  }

  constructor(options: AiAccountStoreOptions) {
    this.rootDir = path.join(options.dataDir, "ai-accounts");
    this.statePath = path.join(this.rootDir, "state.json");
    this.agyVaultPath = path.join(this.rootDir, "antigravity", "vault.json");
    this.homeDir = options.homeDir ?? os.homedir();
    this.env = options.env ?? process.env;
    this.db = options.db;
    this.now = options.now ?? Date.now;
    this.agyBridge =
      options.antigravityBridge ?? new NativeAntigravityCredentialBridge(this.homeDir, this.env);
    this.quotaFetcher = options.quotaFetcher ?? {
      fetchAntigravity: (binaryOverride) => fetchAntigravityQuota(binaryOverride, new Date(this.now()).toISOString()),
      fetchCodex: (codexHomeDir, binaryOverride) =>
        fetchCodexQuota(codexHomeDir, binaryOverride, new Date(this.now()).toISOString()),
      fetchClaude: (claudeConfigDir) => fetchClaudeQuota(claudeConfigDir, new Date(this.now()).toISOString()),
      fetchDsh: (dshHomeDir) => fetchDshAccount(dshHomeDir, new Date(this.now()).toISOString()),
    };
    this.state = this.loadState();
  }

  private loadState(): PersistedAiAccountsState {
    const parsed = readJsonObject(this.statePath);
    if (!parsed) return emptyState();
    const base = emptyState();
    base.autoSwitchEnabled = Boolean(parsed.autoSwitchEnabled);
    base.shareCodexHistory = parsed.shareCodexHistory !== false;
    const rawActive = getObj(parsed, "activeAccountIds");
    if (rawActive) {
      for (const provider of AI_ACCOUNT_PROVIDERS) {
        const val = rawActive[provider];
        if (typeof val === "string" || val === null) {
          base.activeAccountIds[provider] = val;
        }
      }
    }
    const rawCooldowns = getObj(parsed, "systemDefaultCooldowns");
    if (rawCooldowns) {
      for (const provider of AI_ACCOUNT_PROVIDERS) {
        const entry = getObj(rawCooldowns, provider);
        if (entry && typeof entry.until === "number" && Number.isFinite(entry.until)) {
          base.systemDefaultCooldowns[provider] = {
            until: entry.until,
            reason: typeof entry.reason === "string" ? entry.reason : "已达用量上限",
          };
        }
      }
    }
    const rawQuotas = getObj(parsed, "systemDefaultQuotas");
    if (rawQuotas) {
      for (const provider of AI_ACCOUNT_PROVIDERS) {
        const entry = getObj(rawQuotas, provider);
        if (entry && Array.isArray(entry.buckets)) {
          base.systemDefaultQuotas[provider] = entry as unknown as AiAccountQuotaSnapshot;
        }
      }
    }
    const rawProfiles = getObj(parsed, "systemDefaultProfiles");
    if (rawProfiles) {
      for (const provider of AI_ACCOUNT_PROVIDERS) {
        const entry = getObj(rawProfiles, provider);
        if (!entry) continue;
        base.systemDefaultProfiles![provider] = {
          displayName: typeof entry.displayName === "string" ? entry.displayName : null,
          email: typeof entry.email === "string" ? entry.email : null,
        };
      }
    }
    const rawNativeQuota = getObj(parsed, "antigravityNativeQuota");
    if (rawNativeQuota && Array.isArray(rawNativeQuota.buckets)) {
      base.antigravityNativeQuota = rawNativeQuota as unknown as AiAccountQuotaSnapshot;
    }
    const rawAccounts = getObj(parsed, "accounts");
    if (rawAccounts) {
      for (const provider of AI_ACCOUNT_PROVIDERS) {
        const list = rawAccounts[provider];
        if (!Array.isArray(list)) continue;
        base.accounts[provider] = list
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
          .map((item) => ({
            id: typeof item.id === "string" ? item.id : `acc_${crypto.randomBytes(6).toString("hex")}`,
            provider,
            accountKind: item.accountKind === "custom-api" ? "custom-api" : "oauth",
            customApi:
              item.customApi && typeof item.customApi === "object"
                ? (item.customApi as AiCustomApiPublicConfig)
                : null,
            displayName: typeof item.displayName === "string" ? item.displayName : null,
            email: typeof item.email === "string" ? item.email : null,
            providerAccountId: typeof item.providerAccountId === "string" ? item.providerAccountId : null,
            planLabel: typeof item.planLabel === "string" ? item.planLabel : null,
            authState:
              item.authState === "authenticated" ||
              item.authState === "configured" ||
              item.authState === "unauthenticated" ||
              item.authState === "expired" ||
              item.authState === "unknown"
                ? item.authState
                : "unknown",
            authMethod: typeof item.authMethod === "string" ? item.authMethod : null,
            authDetail: typeof item.authDetail === "string" ? item.authDetail : null,
            homeDir: typeof item.homeDir === "string" ? item.homeDir : undefined,
            paused: Boolean(item.paused),
            cooldownUntil:
              typeof item.cooldownUntil === "number" && Number.isFinite(item.cooldownUntil)
                ? item.cooldownUntil
                : null,
            cooldownReason: typeof item.cooldownReason === "string" ? item.cooldownReason : null,
            quota:
              item.quota && typeof item.quota === "object" && Array.isArray((item.quota as { buckets?: unknown }).buckets)
                ? (item.quota as AiAccountQuotaSnapshot)
                : null,
            lastUsedAt: typeof item.lastUsedAt === "string" ? item.lastUsedAt : null,
            createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date().toISOString(),
            updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : new Date().toISOString(),
          }));
      }
    }
    return base;
  }

  private saveState(): void {
    atomicWriteJson(this.statePath, this.state);
  }

  private loadAgyVault(): AntigravityVaultFile {
    const parsed = readJsonObject(this.agyVaultPath);
    if (!parsed) return { version: 1, entries: {} };
    const entries = getObj(parsed, "entries");
    if (!entries) return { version: 1, entries: {} };
    const clean: Record<string, AntigravityVaultEntry> = {};
    for (const [id, raw] of Object.entries(entries)) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const item = raw as Record<string, unknown>;
      if (typeof item.credentials !== "string" || !item.credentials) continue;
      clean[id] = {
        id,
        credentials: item.credentials,
        email: typeof item.email === "string" ? item.email : null,
        subject: typeof item.subject === "string" ? item.subject : null,
        authMethod: typeof item.authMethod === "string" ? item.authMethod : "oauth-personal",
        tierLabel: typeof item.tierLabel === "string" ? item.tierLabel : null,
        expiresAt: typeof item.expiresAt === "number" ? item.expiresAt : null,
        updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : new Date().toISOString(),
      };
    }
    return { version: 1, entries: clean };
  }

  private saveAgyVault(vault: AntigravityVaultFile): void {
    atomicWriteJson(this.agyVaultPath, vault);
  }

  private getSystemCodexHome(): string {
    return this.env.CODEX_HOME?.trim() || path.join(this.homeDir, ".codex");
  }

  private getSystemClaudeConfigDir(): string {
    return this.env.CLAUDE_CONFIG_DIR?.trim() || path.join(this.homeDir, ".claude");
  }

  private getSystemDshHome(): string {
    const override = this.env.DSH_HOME?.trim();
    return override || path.join(this.homeDir, ".dsh");
  }

  private getCcSwitchDbPath(): string {
    const dir = this.env.CC_SWITCH_CONFIG_DIR?.trim() || path.join(this.homeDir, ".cc-switch");
    return path.join(dir, "cc-switch.db");
  }

  listCcSwitchProviders() {
    return listCcSwitchProviders(this.getCcSwitchDbPath());
  }

  async importCcSwitchProvider(input: ImportCcSwitchProviderInput): Promise<AiAccountRecord> {
    const { provider, name, config } = getCcSwitchImport(this.getCcSwitchDbPath(), input);
    try {
      return await this.upsertCustomApiAccount(provider, {
        ...config,
        displayName: name,
        selectAfterSave: false,
      });
    } catch {
      throw new CodedError("core.ccSwitchImportFailed", undefined, 500);
    }
  }

  private getSystemConnection(
    provider: AiAccountProvider,
    activeProviders: ReturnType<typeof getActiveCcSwitchProviders>,
    resolveMagpie: ReturnType<typeof readMagpieAccountRoutes>,
  ): AiAccountConnection | undefined {
    let connection;
    if (provider === "codex-app") {
      const dir = this.getSystemCodexHome();
      connection = readCodexConnection(
        readAccountConfigJson(path.join(dir, "auth.json")),
        readAccountConfigText(path.join(dir, "config.toml")),
      );
    } else if (provider === "claude-sdk") {
      connection = readClaudeConnection(readAccountConfigJson(path.join(this.getSystemClaudeConfigDir(), "settings.json")));
    } else {
      return undefined;
    }
    const endpointOrigin = accountEndpointOrigin(connection.baseUrl);
    const model = connection.apiKey && connection.model?.includes(connection.apiKey)
      ? undefined : publicAccountModel(connection.model);
    const ccSwitchProvider = activeProviders.find(({ summary, config }) =>
      summary.provider === provider && config && connection.apiKey === config.apiKey &&
      connection.baseUrl && normalizeCustomBaseUrl(connection.baseUrl) === config.baseUrl,
    )?.summary.name;
    if (!endpointOrigin && !model && !ccSwitchProvider) return undefined;
    return { endpointOrigin, model, ccSwitchProvider, magpieRoute: resolveMagpie?.(connection.baseUrl, model) };
  }

  private getSystemWriteInputs(provider: AiAccountProvider, accountId: string) {
    if (provider !== "codex-app" && provider !== "claude-sdk") {
      throw new CodedError("core.aiSystemWriteUnsupported", undefined, 400);
    }
    const account = this.state.accounts[provider].find((candidate) => candidate.id === accountId);
    if (!account) throw new CodedError("core.aiAccountNotFound", undefined, 404);
    if (account.accountKind !== "custom-api" || !account.homeDir) {
      throw new CodedError("core.aiSystemWriteUnsupported", undefined, 400);
    }
    if (this.activeRuntimeChecker?.(provider)) throw new CodedError("core.aiSystemWriteBusy", undefined, 409);
    const config = readStoredCustomApiConfig(account.homeDir);
    if (!config) throw new CodedError("core.aiSystemConfigReadFailed", undefined, 409);
    const codex = provider === "codex-app";
    const home = codex ? this.getSystemCodexHome() : this.getSystemClaudeConfigDir();
    let realHome: string;
    try {
      realHome = fs.realpathSync(home);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new CodedError("core.aiSystemConfigReadFailed", undefined, 409);
      }
      realHome = path.resolve(home);
    }
    const managedRoot = fs.realpathSync(this.rootDir);
    const relative = path.relative(managedRoot, realHome);
    if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
      throw new CodedError("core.aiSystemConfigInvalid", undefined, 409);
    }
    const file = path.join(realHome, codex ? "config.toml" : "settings.json");
    const original = readSystemConfig(file);
    const accountHash = crypto.createHash("sha256").update(JSON.stringify(config)).digest("hex");
    const ccSwitchMayOverwrite = getActiveCcSwitchProviders(this.getCcSwitchDbPath())
      .some(({ summary }) => summary.provider === provider);
    return { provider, file, original, config, accountHash, ccSwitchMayOverwrite, backupSubdir: codex ? ".codex" : ".claude" };
  }

  prepareSystemWrite(provider: AiAccountProvider, accountId: string): AiSystemWritePreview {
    const inputs = this.getSystemWriteInputs(provider, accountId);
    buildSystemConfig(inputs.provider, inputs.original, inputs.config);
    const confirmation = crypto.randomUUID();
    this.pendingSystemWrites.set(inputs.provider, {
      confirmation,
      accountId,
      target: inputs.file,
      systemHash: inputs.original.fingerprint,
      accountHash: inputs.accountHash,
      ccSwitchMayOverwrite: inputs.ccSwitchMayOverwrite,
      expiresAt: this.now() + 120_000,
    });
    return { confirmation, ccSwitchMayOverwrite: inputs.ccSwitchMayOverwrite };
  }

  writeSystemDefault(provider: AiAccountProvider, accountId: string, confirmation: string): { backupId: string } {
    const inputs = this.getSystemWriteInputs(provider, accountId);
    const pending = this.pendingSystemWrites.get(inputs.provider);
    if (!pending || pending.accountId !== accountId || pending.confirmation !== confirmation) {
      throw new CodedError("core.aiSystemWriteExpired", undefined, 409);
    }
    this.pendingSystemWrites.delete(inputs.provider);
    if (pending.expiresAt <= this.now()) throw new CodedError("core.aiSystemWriteExpired", undefined, 409);
    if (pending.target !== inputs.file || pending.systemHash !== inputs.original.fingerprint ||
        pending.accountHash !== inputs.accountHash || pending.ccSwitchMayOverwrite !== inputs.ccSwitchMayOverwrite) {
      throw new CodedError("core.aiSystemConfigChanged", undefined, 409);
    }
    return { backupId: replaceSystemConfig({
      file: inputs.file,
      original: inputs.original,
      next: buildSystemConfig(inputs.provider, inputs.original, inputs.config),
      backupRoot: path.join(this.rootDir, "backups"),
      backupSubdir: inputs.backupSubdir,
      now: this.now(),
    }) };
  }

  getExternalWatchFiles(): AiAccountWatchFile[] {
    const codex = this.getSystemCodexHome();
    const claude = this.getSystemClaudeConfigDir();
    const magpie = getMagpieConfigDir(this.homeDir, this.env);
    const ccSwitchDb = this.getCcSwitchDbPath();
    return [
      ...[
        path.join(codex, "auth.json"),
        path.join(codex, "config.toml"),
        path.join(claude, ".credentials.json"),
        path.join(claude, "settings.json"),
        path.join(claude, ".claude.json"),
        path.join(this.homeDir, ".claude.json"),
        path.join(this.getSystemDshHome(), ".credentials.yaml"),
        path.join(magpie, "gateway.json"),
        path.join(magpie, "providers.json"),
      ].map((file) => ({ file })),
      { file: ccSwitchDb, metadataOnly: true },
      { file: `${ccSwitchDb}-wal`, metadataOnly: true },
    ];
  }

  private getSystemOpenCodeAuthPath(): string | null {
    const xdgOverride = this.env.XDG_DATA_HOME?.trim();
    const candidates = xdgOverride
      ? [path.join(xdgOverride, "opencode", "auth.json")]
      : [
          path.join(this.homeDir, ".local", "share", "opencode", "auth.json"),
          this.env.APPDATA ? path.join(this.env.APPDATA, "opencode", "auth.json") : "",
        ].filter(Boolean);
    return candidates.find((p) => fs.existsSync(p)) ?? candidates[0] ?? null;
  }

  private parseSystemOpenCodeAuth(): ParsedOpenCodeAuth {
    return formatOpenCodeAuthSnapshot(readOpenCodeLocalAuthEntries(this.homeDir, this.env));
  }

  private buildManagedHomePath(provider: AiAccountProvider, accountId: string): string {
    if (provider === "codex-app") {
      return path.join(this.rootDir, "codex", accountId, "home");
    }
    if (provider === "claude-sdk") {
      return path.join(this.rootDir, "claude", accountId, "home");
    }
    if (provider === "opencode") {
      return path.join(this.rootDir, "opencode", accountId);
    }
    if (provider === "dsh") {
      return path.join(this.rootDir, "dsh", accountId);
    }
    return path.join(this.rootDir, "antigravity", accountId);
  }

  private assertOwnedAccountDir(targetPath: string): void {
    const resolvedRoot = path.resolve(this.rootDir);
    const resolvedTarget = path.resolve(targetPath);
    const rel = path.relative(resolvedRoot, resolvedTarget);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new CodedError("core.accountDirOutOfBounds", { path: targetPath }, 400);
    }
  }

  private clearStuckCodexBackfill(homeDir: string): void {
    // Only reset stuck backfill DBs when we can prove no live Codex turn is using this
    // provider. Without a checker we cannot distinguish a live backfill, so leave it alone.
    if (!this.activeRuntimeChecker) return;
    if (this.activeRuntimeChecker("codex-app")) return;
    let entries: string[];
    try {
      entries = fs.readdirSync(homeDir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (!/^state_\d+\.sqlite$/i.test(name)) continue;
      const dbPath = path.join(homeDir, name);
      let isStuck = false;
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const row = db
          .prepare("SELECT status FROM backfill_state WHERE status = 'running' LIMIT 1")
          .get() as { status?: string } | undefined;
        isStuck = row?.status === "running";
      } catch {
        // Table may not exist yet or file may be busy; leave it alone.
      } finally {
        try {
          db?.close();
        } catch {
          // ignore close errors
        }
      }
      if (!isStuck) continue;
      for (const suffix of ["", "-wal", "-shm"]) {
        try {
          const target = `${dbPath}${suffix}`;
          if (fs.existsSync(target)) fs.unlinkSync(target);
        } catch {
          // ignore if locked
        }
      }
    }
  }

  private prepareCodexAccountHome(homeDir: string, options?: { isCustomApi?: boolean }): void {
    this.assertOwnedAccountDir(homeDir);
    fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
    const sysHome = this.getSystemCodexHome();
    const customConfig = readStoredCustomApiConfig(homeDir);
    const isCustomApi = options?.isCustomApi ?? Boolean(customConfig);
    // Do not copy system config.toml into custom-API accounts: it often carries another
    // relay's model_catalog_json, reasoning effort, or model_providers.* overrides.
    if (!isCustomApi) {
      copyManagedLoginConfigIfAbsent("codex-app", path.join(sysHome, "config.toml"), path.join(homeDir, "config.toml"));
    }
    for (const dirName of CODEX_SHARED_DIRS) {
      ensureDirLink(path.join(sysHome, dirName), path.join(homeDir, dirName));
    }
    for (const dirName of CODEX_HISTORY_DIRS) {
      const dest = path.join(homeDir, dirName);
      // Do not symlink system sessions into custom-API accounts: indexing hundreds of
      // unrelated sessions on first boot triggers Codex SQLite backfill timeouts.
      if (this.state.shareCodexHistory && !isCustomApi) {
        ensureDirLink(path.join(sysHome, dirName), dest);
      } else {
        removeDirLinkIfSymlink(dest);
      }
    }
    if (isCustomApi) {
      if (customConfig) sanitizeCodexCustomConfigIfNeeded(homeDir, customConfig);
      this.clearStuckCodexBackfill(homeDir);
    }
  }

  private prepareClaudeAccountHome(homeDir: string, options?: { isCustomApi?: boolean }): void {
    this.assertOwnedAccountDir(homeDir);
    fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
    const sysDir = this.getSystemClaudeConfigDir();
    for (const dirName of CLAUDE_SHARED_DIRS) {
      ensureDirLink(path.join(sysDir, dirName), path.join(homeDir, dirName));
    }
    const customConfig = readStoredCustomApiConfig(homeDir);
    const isCustomApi = options?.isCustomApi ?? Boolean(customConfig);
    // Do not copy system settings.json into custom-API accounts: it may contain another
    // relay's env, model, modelPicker, or effortLevel overrides.
    if (!isCustomApi) {
      copyManagedLoginConfigIfAbsent("claude-sdk", path.join(sysDir, "settings.json"), path.join(homeDir, "settings.json"));
    } else if (customConfig) {
      sanitizeClaudeCustomSettingsIfNeeded(homeDir, customConfig);
    }
    copyFileIfAbsent(path.join(sysDir, "CLAUDE.md"), path.join(homeDir, "CLAUDE.md"));
  }

  private prepareOpenCodeAccountHome(accountDir: string): void {
    this.assertOwnedAccountDir(accountDir);
    fs.mkdirSync(path.join(accountDir, "data", "opencode"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(accountDir, "state"), { recursive: true, mode: 0o700 });
  }

  private prepareDshAccountHome(accountDir: string): void {
    this.assertOwnedAccountDir(accountDir);
    fs.mkdirSync(accountDir, { recursive: true, mode: 0o700 });
    // DSH boots `--profile acp` from $DSH_HOME/profiles and may reuse bundled runtimes;
    // share those read-mostly trees with the system DSH_HOME while keeping credentials isolated.
    const sysHome = this.getSystemDshHome();
    ensureDirLink(path.join(sysHome, "profiles"), path.join(accountDir, "profiles"));
    ensureDirLink(path.join(sysHome, "dsh-runtimes"), path.join(accountDir, "dsh-runtimes"));
  }

  private getAccountContainerDir(provider: AiAccountProvider, homeDir: string): string {
    return provider === "opencode" || provider === "dsh" ? homeDir : path.dirname(homeDir);
  }

  private refreshEnvIsolatedAccount(account: PersistedAccountEntry): void {
    if (!account.homeDir) return;
    if (account.accountKind === "custom-api") {
      const stored = readStoredCustomApiConfig(account.homeDir);
      if (stored) {
        const host = extractBaseUrlHost(stored.baseUrl);
        account.authState = stored.apiKey ? "configured" : "unauthenticated";
        account.planLabel = "自定义接口";
        account.authMethod = "custom-api";
        account.authDetail = stored.defaultModel
          ? `${host} · ${stored.defaultModel}`
          : host;
        account.customApi = toPublicCustomApiConfig(account.provider, stored);
      } else {
        account.authState = "unauthenticated";
        account.planLabel = "自定义接口";
        account.authMethod = "custom-api";
        account.authDetail = "未找到第三方 API 配置";
      }
      return;
    }
    if (account.provider === "codex-app") {
      const parsed = parseCodexAuthFile(path.join(account.homeDir, "auth.json"));
      account.authState = parsed.authState;
      if (parsed.email) account.email = parsed.email;
      if (parsed.providerAccountId) account.providerAccountId = parsed.providerAccountId;
      if (parsed.planLabel) account.planLabel = parsed.planLabel;
      account.authMethod = parsed.authMethod;
      account.authDetail = parsed.detail;
    } else if (account.provider === "claude-sdk") {
      const parsed = parseClaudeAccountDir(account.homeDir);
      account.authState = parsed.authState;
      if (parsed.email) account.email = parsed.email;
      if (parsed.providerAccountId) account.providerAccountId = parsed.providerAccountId;
      if (parsed.planLabel) account.planLabel = parsed.planLabel;
      account.authMethod = parsed.authMethod;
      account.authDetail = parsed.detail;
    } else if (account.provider === "opencode") {
      const parsed = parseOpenCodeDataDir(path.join(account.homeDir, "data", "opencode"));
      account.authState = parsed.authState;
      if (parsed.email) account.email = parsed.email;
      if (parsed.providerAccountId) account.providerAccountId = parsed.providerAccountId;
      account.planLabel = parsed.providers.length > 0 ? `${parsed.providers.length} 项凭证` : null;
      account.authMethod = parsed.hasOfficialOAuth ? "opencode-oauth" : parsed.providers.length > 0 ? "provider-keys" : null;
      account.authDetail = parsed.detail;
    } else if (account.provider === "dsh") {
      const parsed = parseDshCredentialsFile(path.join(account.homeDir, ".credentials.yaml"));
      account.authState = parsed.authState;
      account.authMethod = parsed.authMethod;
      account.authDetail = parsed.authDetail;
      // 保留已从 Platform 拉取到的稳定用户 ID；仅在尚未取得资料时退回 token 哈希。
      if (!account.providerAccountId) account.providerAccountId = parsed.providerAccountId;
      if (parsed.authState === "unauthenticated") {
        account.email = null;
        account.planLabel = null;
      }
    }
  }

  private applyDshProfile(account: PersistedAccountEntry, profile: DshAccountProfile): void {
    if (profile.id) account.providerAccountId = profile.id;
    if (profile.email) account.email = profile.email;
    if (profile.name && !account.displayName) account.displayName = profile.name;
  }

  private setSystemDefaultProfile(
    provider: AiAccountProvider,
    profile: { displayName: string | null; email: string | null }
  ): boolean {
    const prev = this.state.systemDefaultProfiles?.[provider];
    if (prev && prev.displayName === profile.displayName && prev.email === profile.email) return false;
    if (!this.state.systemDefaultProfiles) this.state.systemDefaultProfiles = {};
    this.state.systemDefaultProfiles[provider] = profile;
    return true;
  }

  private getSystemDefaultStatus(provider: AiAccountProvider): AiSystemDefaultAccountStatus | undefined {
    if (provider === "codex-app") {
      const parsed = parseCodexAuthFile(path.join(this.getSystemCodexHome(), "auth.json"));
      return {
        authState: parsed.authState,
        email: parsed.email,
        planLabel: parsed.planLabel,
        authMethod: parsed.authMethod,
        detail: parsed.detail,
        quota: this.state.systemDefaultQuotas["codex-app"] ?? null,
      };
    }
    if (provider === "claude-sdk") {
      const parsed = parseClaudeAccountDir(this.getSystemClaudeConfigDir(), this.homeDir);
      return {
        authState: parsed.authState,
        email: parsed.email,
        planLabel: parsed.planLabel,
        authMethod: parsed.authMethod,
        detail: parsed.detail,
        quota: this.state.systemDefaultQuotas["claude-sdk"] ?? null,
      };
    }
    if (provider === "opencode") {
      const parsed = this.parseSystemOpenCodeAuth();
      return {
        authState: parsed.authState,
        email: parsed.email,
        planLabel: parsed.providers.length > 0 ? `${parsed.providers.length} 项凭证` : null,
        authMethod: parsed.hasOfficialOAuth ? "opencode-oauth" : parsed.providers.length > 0 ? "provider-keys" : null,
        detail: parsed.detail,
      };
    }
    if (provider === "dsh") {
      const parsed = parseDshCredentialsFile(path.join(this.getSystemDshHome(), ".credentials.yaml"));
      const cachedProfile = this.state.systemDefaultProfiles?.["dsh"];
      return {
        authState: parsed.authState,
        displayName: parsed.authState === "authenticated" ? cachedProfile?.displayName ?? null : null,
        email: parsed.authState === "authenticated" ? cachedProfile?.email ?? null : null,
        planLabel: null,
        authMethod: parsed.authMethod,
        detail: parsed.authDetail,
        quota: this.state.systemDefaultQuotas["dsh"] ?? null,
      };
    }
    return undefined;
  }

  private matchAntigravityAccount(
    vault: AntigravityVaultFile,
    live: ParsedAntigravityCredential
  ): PersistedAccountEntry | null {
    const accounts = this.state.accounts.antigravity;
    // Strong match 1: Google subject + authMethod
    if (live.subject) {
      const bySub = accounts.find(
        (acc) => acc.providerAccountId === live.subject && (acc.authMethod ?? "oauth-personal") === live.authMethod
      );
      if (bySub) return bySub;
    }
    // Strong match 2: refreshToken or exact contents
    for (const acc of accounts) {
      const entry = vault.entries[acc.id];
      if (!entry) continue;
      if (entry.credentials === live.contents) return acc;
      if (live.refreshToken) {
        const parsedEntry = parseAntigravityCredential(entry.credentials);
        if (parsedEntry?.refreshToken && parsedEntry.refreshToken === live.refreshToken) {
          return acc;
        }
      }
    }
    // Fallback match: email + authMethod
    if (live.email) {
      const lower = live.email.toLowerCase();
      const byEmail = accounts.find(
        (acc) => acc.email?.toLowerCase() === lower && (acc.authMethod ?? "oauth-personal") === live.authMethod
      );
      if (byEmail) return byEmail;
    }
    return null;
  }

  private queryTodayTokensByRuntime(): Map<string, number> {
    const totals = new Map<string, number>();
    if (!this.db) return totals;
    try {
      const startOfDay = new Date(this.now());
      startOfDay.setHours(0, 0, 0, 0);
      // `at` is the ISO usage timestamp written by collab-engine and the history backfill,
      // and `input + output` is the total token count; the snapshot used to query
      // `runtime_type` / `total_tokens` / `created_at`, which token_usage never had, so the
      // statement always threw and todayTokens was permanently 0.
      const rows = this.db
        .prepare(
          `SELECT runtime, COALESCE(SUM(input + output), 0) AS total
           FROM token_usage
           WHERE at >= ?
           GROUP BY runtime`
        )
        .all(startOfDay.toISOString()) as Array<{ runtime: string; total: number }>;
      for (const row of rows) {
        if (row.runtime && Number.isFinite(row.total)) {
          totals.set(row.runtime, Number(row.total));
        }
      }
    } catch {
      // Table may not exist in isolated unit tests
    }
    return totals;
  }

  private pruneExpiredCooldowns(): boolean {
    const nowMs = this.now();
    let changed = false;
    for (const provider of AI_ACCOUNT_PROVIDERS) {
      const sysCd = this.state.systemDefaultCooldowns[provider];
      if (sysCd && sysCd.until <= nowMs) {
        delete this.state.systemDefaultCooldowns[provider];
        changed = true;
      }
      for (const acc of this.state.accounts[provider]) {
        if (acc.cooldownUntil !== null && acc.cooldownUntil <= nowMs) {
          acc.cooldownUntil = null;
          acc.cooldownReason = null;
          changed = true;
        }
      }
    }
    return changed;
  }

  getAutoSwitchEnabled(): boolean {
    return this.state.autoSwitchEnabled;
  }

  /**
   * Read the last cached quota snapshot synchronously (no I/O, no keyring call, no network).
   */
  getCachedQuota(provider: AiAccountProvider): AiAccountQuotaSnapshot | null {
    const activeId = this.state.activeAccountIds[provider];
    const activeAcc = activeId
      ? this.state.accounts[provider].find((a) => a.id === activeId)
      : undefined;
    if (provider === "antigravity") {
      return activeAcc?.quota ?? this.state.antigravityNativeQuota ?? null;
    }
    if (activeAcc) {
      return activeAcc.quota ?? null;
    }
    return this.state.systemDefaultQuotas[provider] ?? null;
  }

  getAccountLabel(provider: AiAccountProvider, accountId: string | null): string {
    if (!accountId) return "系统默认";
    const found = this.state.accounts[provider].find((a) => a.id === accountId);
    if (!found) return accountId;
    return found.displayName || found.email || found.id;
  }

  getActiveAccount(provider: AiAccountProvider): AiAccountRecord | null {
    const activeId = this.state.activeAccountIds[provider] ?? null;
    if (!activeId) return null;
    const found = this.state.accounts[provider].find((a) => a.id === activeId);
    return found ? { ...found } : null;
  }

  /**
   * Returns a fast, synchronous, secret-free model catalog hint and identity fingerprint
   * for the provider's currently active account (managed, custom-api, or system default).
   * Never performs network calls or spawns CLI subprocesses.
   */
  getActiveAccountModelHint(provider: AiAccountProvider): ActiveAccountModelHint {
    const activeId = this.state.activeAccountIds[provider] ?? null;
    const active = activeId
      ? this.state.accounts[provider].find((a) => a.id === activeId) ?? null
      : null;

    if (active && active.accountKind === "custom-api" && active.homeDir) {
      const stored = readStoredCustomApiConfig(active.homeDir);
      const endpointHost = extractSafeEndpointHost(stored?.baseUrl);
      const defaultModel = stored?.defaultModel?.trim() || null;
      const quickModels = buildQuickModelsFromIds(
        provider,
        stored?.models ?? [],
        defaultModel,
        endpointHost
      );
      const fingerprint = hashFingerprintPart(
        JSON.stringify([
          provider,
          "custom-api",
          active.id,
          endpointHost ?? "",
          defaultModel ?? "",
          stored?.models ?? [],
          stored?.codexWireApi ?? "",
          stored?.claudeAuthMode ?? "",
          stored?.openCodeProtocol ?? "",
        ])
      );
      return {
        provider,
        activeAccountId: active.id,
        accountKind: "custom-api",
        isCustomApi: true,
        defaultModel,
        knownModelIds: quickModels.map((m) => m.id),
        quickModels,
        endpointHost,
        fingerprint,
      };
    }

    if (provider === "codex-app") {
      const codexHome = active?.homeDir ?? this.getSystemCodexHome();
      const local = readCodexLocalCatalogModels(codexHome);
      const accountKind: ActiveAccountModelHint["accountKind"] = active
        ? (active.accountKind ?? "oauth")
        : "system-default";
      const fingerprint = hashFingerprintPart(
        JSON.stringify([
          provider,
          accountKind,
          active?.id ?? "system",
          local.isCustomProvider,
          local.endpointHost ?? "",
          local.defaultModel ?? "",
          local.configHash,
        ])
      );
      return {
        provider,
        activeAccountId: active?.id ?? null,
        accountKind,
        isCustomApi: local.isCustomProvider,
        defaultModel: local.defaultModel,
        knownModelIds: local.knownModelIds,
        quickModels: local.quickModels,
        endpointHost: local.endpointHost,
        fingerprint,
      };
    }

    if (provider === "claude-sdk") {
      const claudeDir = active?.homeDir ?? this.getSystemClaudeConfigDir();
      const settingsText = readAccountConfigText(path.join(claudeDir, "settings.json"));
      const settingsJson = readAccountConfigJson(path.join(claudeDir, "settings.json"));
      const conn = readClaudeConnection(settingsJson);
      const endpointHost = extractSafeEndpointHost(conn.baseUrl);
      const isCustom = Boolean(conn.baseUrl && !isOfficialAnthropicBaseUrl(conn.baseUrl));
      const defaultModel = publicAccountModel(conn.model) ?? null;
      const quickModels =
        isCustom && defaultModel
          ? buildQuickModelsFromIds("claude-sdk", [], defaultModel, endpointHost)
          : [];
      const accountKind: ActiveAccountModelHint["accountKind"] = active
        ? (active.accountKind ?? "oauth")
        : "system-default";
      const fingerprint = hashFingerprintPart(
        JSON.stringify([
          provider,
          accountKind,
          active?.id ?? "system",
          isCustom,
          endpointHost ?? "",
          defaultModel ?? "",
          hashFingerprintPart(settingsText),
        ])
      );
      return {
        provider,
        activeAccountId: active?.id ?? null,
        accountKind,
        isCustomApi: isCustom,
        defaultModel,
        knownModelIds: quickModels.map((m) => m.id),
        quickModels,
        endpointHost,
        fingerprint,
      };
    }

    if (provider === "antigravity") {
      const identity =
        active?.id ??
        this.lastNativeAccount?.subject ??
        this.lastNativeAccount?.email ??
        "native";
      return {
        provider,
        activeAccountId: active?.id ?? null,
        accountKind: active ? (active.accountKind ?? "oauth") : "native",
        isCustomApi: false,
        defaultModel: null,
        knownModelIds: [],
        quickModels: [],
        fingerprint: hashFingerprintPart(JSON.stringify([provider, identity])),
      };
    }

    const accountKind: ActiveAccountModelHint["accountKind"] = active
      ? (active.accountKind ?? "oauth")
      : "system-default";
    return {
      provider,
      activeAccountId: active?.id ?? null,
      accountKind,
      isCustomApi: false,
      defaultModel: null,
      knownModelIds: [],
      quickModels: [],
      fingerprint: hashFingerprintPart(JSON.stringify([provider, accountKind, active?.id ?? "system"])),
    };
  }

  /**
   * Return environment variables to inject when launching or probing a runtime.
   * For env-isolated providers, returns `{ CODEX_HOME }`, `{ CLAUDE_CONFIG_DIR }`, or
   * `{ XDG_DATA_HOME, XDG_STATE_HOME, OPENCODE_AUTH_CONTENT }`.
   * Returns `undefined` when System Default is active or for non-env-isolated providers.
   */
  getLaunchEnvForRuntime(type: RuntimeType): Record<string, string> | undefined {
    if (!isAiAccountProvider(type)) return undefined;
    if (type === "antigravity") return undefined;
    const activeId = this.state.activeAccountIds[type] ?? null;
    if (!activeId) return undefined;
    const account = this.state.accounts[type].find((a) => a.id === activeId);
    if (!account?.homeDir) return undefined;
    return this.getEnvForAccount(type, account.homeDir);
  }

  getEnvForAccount(provider: AiAccountProvider, homeDir: string): Record<string, string> {
    if (provider === "codex-app") {
      this.prepareCodexAccountHome(homeDir);
      const custom = readStoredCustomApiConfig(homeDir);
      if (custom) return buildCustomApiLaunchEnv(provider, homeDir, custom);
      return { CODEX_HOME: homeDir };
    }
    if (provider === "claude-sdk") {
      this.prepareClaudeAccountHome(homeDir);
      const custom = readStoredCustomApiConfig(homeDir);
      if (custom) return buildCustomApiLaunchEnv(provider, homeDir, custom);
      return { CLAUDE_CONFIG_DIR: homeDir };
    }
    if (provider === "opencode") {
      this.prepareOpenCodeAccountHome(homeDir);
      const custom = readStoredCustomApiConfig(homeDir);
      if (custom) return buildCustomApiLaunchEnv(provider, homeDir, custom);
      return {
        XDG_DATA_HOME: path.join(homeDir, "data"),
        XDG_STATE_HOME: path.join(homeDir, "state"),
        OPENCODE_DB: "opencode.db",
        OPENCODE_AUTH_CONTENT: "",
      };
    }
    if (provider === "dsh") {
      this.prepareDshAccountHome(homeDir);
      return { DSH_HOME: homeDir };
    }
    return {};
  }

  /**
   * Read the live native Antigravity credential and reconcile it into the vault if it matches
   * a saved account (preserving freshly rotated access/refresh tokens before any switch!).
   */
  private async reconcileAntigravityLive(): Promise<{
    vault: AntigravityVaultFile;
    live: ParsedAntigravityCredential | null;
    matched: PersistedAccountEntry | null;
    stateDirty: boolean;
  }> {
    const vault = this.loadAgyVault();
    const live = await this.agyBridge.readActive().catch(() => null);
    let matched: PersistedAccountEntry | null = null;
    let stateDirty = false;
    if (live) {
      matched = this.matchAntigravityAccount(vault, live);
      if (matched) {
        const nowIso = new Date(this.now()).toISOString();
        const prev = vault.entries[matched.id];
        if (!prev || prev.credentials !== live.contents) {
          vault.entries[matched.id] = {
            id: matched.id,
            credentials: live.contents,
            email: live.email ?? prev?.email ?? matched.email,
            subject: live.subject ?? prev?.subject ?? matched.providerAccountId,
            authMethod: live.authMethod,
            tierLabel: live.tierLabel ?? prev?.tierLabel ?? matched.planLabel,
            expiresAt: live.expiresAt,
            updatedAt: nowIso,
          };
          this.saveAgyVault(vault);
        }
        const before = `${matched.email}|${matched.providerAccountId}|${matched.planLabel}|${matched.authMethod}|${matched.authState}`;
        matched.email = live.email ?? matched.email;
        matched.providerAccountId = live.subject ?? matched.providerAccountId;
        matched.planLabel = live.tierLabel ?? matched.planLabel;
        matched.authMethod = live.authMethod;
        matched.authState = "authenticated";
        matched.authDetail = matched.email ? `已登录（${matched.email}）` : "Google 账户已登录";
        const after = `${matched.email}|${matched.providerAccountId}|${matched.planLabel}|${matched.authMethod}|${matched.authState}`;
        if (before !== after) {
          matched.updatedAt = nowIso;
          stateDirty = true;
        }
        if (!this.state.activeAccountIds.antigravity) {
          this.state.activeAccountIds.antigravity = matched.id;
          stateDirty = true;
        }
      }
    }
    return { vault, live, matched, stateDirty };
  }

  /**
   * Ensure the active account is ready before a runtime session launches.
   * For Antigravity, first reconciles any refreshed token back into its vault slot,
   * then uses CAS write to restore the selected account if the host credential drifted.
   */
  async ensureActiveAccountReady(type: RuntimeType): Promise<void> {
    if (!isAiAccountProvider(type)) return;
    const activeId = this.state.activeAccountIds[type] ?? null;
    if (!activeId) return;
    const account = this.state.accounts[type].find((a) => a.id === activeId);
    if (!account) return;

    account.lastUsedAt = new Date(this.now()).toISOString();
    if (type === "codex-app" && account.homeDir) {
      this.prepareCodexAccountHome(account.homeDir);
    } else if (type === "claude-sdk" && account.homeDir) {
      this.prepareClaudeAccountHome(account.homeDir);
    } else if (type === "opencode" && account.homeDir) {
      this.prepareOpenCodeAccountHome(account.homeDir);
    } else if (type === "dsh" && account.homeDir) {
      this.prepareDshAccountHome(account.homeDir);
    } else if (type === "antigravity") {
      const { vault, live, matched } = await this.reconcileAntigravityLive();
      const targetEntry = vault.entries[activeId];
      if (!targetEntry) return;
      if (!matched || matched.id !== activeId) {
        await this.agyBridge.writeActive(targetEntry.credentials, live?.contents ?? null);
      }
    }
    this.saveState();
  }

  async getSnapshot(options?: { externalOnly?: boolean; useCachedNative?: boolean }): Promise<AiAccountsSnapshot> {
    let stateDirty = false;

    if (!options?.externalOnly) {
      stateDirty = this.pruneExpiredCooldowns();
      // The file watcher only needs the external projection and must not refresh
      // managed credentials or wait for the OS keychain to establish its baseline.
      for (const provider of ["codex-app", "claude-sdk", "opencode", "dsh"] as const) {
        for (const acc of this.state.accounts[provider]) {
          const before = `${acc.authState}|${acc.email}|${acc.planLabel}|${acc.authDetail}`;
          this.refreshEnvIsolatedAccount(acc);
          const after = `${acc.authState}|${acc.email}|${acc.planLabel}|${acc.authDetail}`;
          if (before !== after) {
            acc.updatedAt = new Date(this.now()).toISOString();
            stateDirty = true;
          }
        }
      }
    }

    if (!options?.externalOnly && !options?.useCachedNative) {
      const agyState = await this.reconcileAntigravityLive();
      if (agyState.stateDirty) stateDirty = true;
      this.lastNativeAccount = agyState.live ? {
          email: agyState.live.email,
          subject: agyState.live.subject,
          authMethod: agyState.live.authMethod,
          tierLabel: agyState.live.tierLabel,
          expiresAt: agyState.live.expiresAt,
          matchedAccountId: agyState.matched?.id ?? null,
          quota: agyState.matched?.quota ?? this.state.antigravityNativeQuota ?? null,
      } : null;
    }

    if (stateDirty) {
      this.saveState();
    }

    const todayTokens = options?.externalOnly ? null : this.queryTodayTokensByRuntime();
    const activeCcSwitchProviders = getActiveCcSwitchProviders(this.getCcSwitchDbPath());
    const resolveMagpie = readMagpieAccountRoutes(getMagpieConfigDir(this.homeDir, this.env));
    const providers: AiProviderAccountGroup[] = AI_ACCOUNT_PROVIDERS.map((provider) => {
      const meta = PROVIDER_META[provider];
      const accounts: AiAccountRecord[] = this.state.accounts[provider].map((a) => ({
        ...a,
        ...(a.customApi && { magpieRoute: resolveMagpie?.(a.customApi.baseUrl, a.customApi.defaultModel ?? undefined) }),
      }));
      const activeAccountId = this.state.activeAccountIds[provider] ?? null;
      const active = accounts.find((account) => account.id === activeAccountId);
      const systemDefaultConnection = this.getSystemConnection(provider, activeCcSwitchProviders, resolveMagpie);
      return {
        provider,
        displayName: meta.displayName,
        subtitle: meta.subtitle,
        isolationMode: meta.isolationMode,
        activeAccountId,
        effectiveSource: active ? (active.accountKind === "custom-api" ? "custom-api" : "managed")
          : meta.isolationMode === "native-vault" ? "native"
          : systemDefaultConnection?.ccSwitchProvider ? "cc-switch" : "system-default",
        systemDefaultConnection,
        ...(meta.isolationMode === "env-home"
          ? { systemDefaultStatus: this.getSystemDefaultStatus(provider) }
          : { currentNativeAccount: this.lastNativeAccount }),
        accounts,
        todayTokens: todayTokens?.get(provider) ?? 0,
        supportsDeviceLogin: meta.supportsDeviceLogin,
        supportsTerminalLogin: meta.supportsTerminalLogin,
        supportsCustomApi: meta.supportsCustomApi,
        supportsImportCurrent: meta.supportsImportCurrent,
      };
    });

    return {
      autoSwitchEnabled: this.state.autoSwitchEnabled,
      shareCodexHistory: this.state.shareCodexHistory,
      providers,
      updatedAt: new Date(this.now()).toISOString(),
    };
  }

  /**
   * Fetch and cache read-only quota (5h / weekly remaining & reset time) for a provider's accounts.
   * Respects a 2-minute TTL for both successful snapshots and failed attempts (cooldown/backoff)
   * unless `force: true` is passed.
   */
  async refreshQuota(
    provider: AiAccountProvider,
    options?: { accountId?: string | null; force?: boolean; binaryOverrides?: Record<string, string> }
  ): Promise<AiAccountsSnapshot> {
    const QUOTA_TTL_MS = 2 * 60 * 1000;
    const QUOTA_FAILURE_COOLDOWN_MS = 2 * 60 * 1000;
    const nowMs = this.now();
    const isFresh = (q?: AiAccountQuotaSnapshot | null): boolean => {
      if (options?.force || !q) return false;
      const ts = Date.parse(q.updatedAt);
      const ttlMs = q.status === "ok" ? QUOTA_TTL_MS : QUOTA_FAILURE_COOLDOWN_MS;
      return Number.isFinite(ts) && nowMs - ts < ttlMs;
    };

    if (provider === "antigravity") {
      const { live, matched } = await this.reconcileAntigravityLive();
      const targetQuota = matched?.quota ?? this.state.antigravityNativeQuota;
      if (live && !isFresh(targetQuota)) {
        const fetched = await this.quotaFetcher.fetchAntigravity(options?.binaryOverrides?.antigravity);
        if (matched) {
          matched.quota = fetched;
          matched.updatedAt = new Date(this.now()).toISOString();
        }
        this.state.antigravityNativeQuota = fetched;
        this.saveState();
      }
      return this.getSnapshot();
    }

    if (provider === "codex-app") {
      const tasks: Array<Promise<void>> = [];
      const sysAuth = parseCodexAuthFile(path.join(this.getSystemCodexHome(), "auth.json"));
      if (
        (options?.accountId === undefined || options.accountId === null) &&
        sysAuth.authState === "authenticated" &&
        !isFresh(this.state.systemDefaultQuotas["codex-app"])
      ) {
        tasks.push(
          this.quotaFetcher
            .fetchCodex(this.getSystemCodexHome(), options?.binaryOverrides?.["codex-app"])
            .then((q) => {
              this.state.systemDefaultQuotas["codex-app"] = q;
            })
        );
      }
      for (const acc of this.state.accounts["codex-app"]) {
        if (options?.accountId !== undefined && options.accountId !== acc.id) continue;
        if (!acc.homeDir) continue;
        this.refreshEnvIsolatedAccount(acc);
        if (acc.authState !== "authenticated" || isFresh(acc.quota)) continue;
        tasks.push(
          this.quotaFetcher
            .fetchCodex(acc.homeDir, options?.binaryOverrides?.["codex-app"])
            .then((q) => {
              acc.quota = q;
              if (q.planType && !acc.planLabel) acc.planLabel = formatPlanLabel(q.planType);
              acc.updatedAt = new Date(this.now()).toISOString();
            })
        );
      }
      await Promise.allSettled(tasks);
      if (tasks.length > 0) this.saveState();
      return this.getSnapshot();
    }

    if (provider === "claude-sdk") {
      const tasks: Array<Promise<void>> = [];
      const sysAuth = parseClaudeAccountDir(this.getSystemClaudeConfigDir(), this.homeDir);
      if (
        (options?.accountId === undefined || options.accountId === null) &&
        sysAuth.authState === "authenticated" &&
        !isFresh(this.state.systemDefaultQuotas["claude-sdk"])
      ) {
        tasks.push(
          this.quotaFetcher.fetchClaude(this.getSystemClaudeConfigDir()).then((q) => {
            this.state.systemDefaultQuotas["claude-sdk"] = q;
          })
        );
      }
      for (const acc of this.state.accounts["claude-sdk"]) {
        if (options?.accountId !== undefined && options.accountId !== acc.id) continue;
        if (!acc.homeDir) continue;
        this.refreshEnvIsolatedAccount(acc);
        if (acc.authState !== "authenticated" || isFresh(acc.quota)) continue;
        tasks.push(
          this.quotaFetcher.fetchClaude(acc.homeDir).then((q) => {
            acc.quota = q;
            acc.updatedAt = new Date(this.now()).toISOString();
          })
        );
      }
      await Promise.allSettled(tasks);
      if (tasks.length > 0) this.saveState();
      return this.getSnapshot();
    }

    if (provider === "dsh") {
      const fetchDsh = this.quotaFetcher.fetchDsh;
      if (!fetchDsh) return this.getSnapshot();
      const tasks: Array<Promise<void>> = [];
      let profileDirty = false;
      const sysHome = this.getSystemDshHome();
      const sysAuth = parseDshCredentialsFile(path.join(sysHome, ".credentials.yaml"));
      const sysQuota = this.state.systemDefaultQuotas["dsh"];
      const sysProfile = this.state.systemDefaultProfiles?.["dsh"];
      if (
        (options?.accountId === undefined || options.accountId === null) &&
        sysAuth.authState === "authenticated" &&
        (!isFresh(sysQuota) || (!sysProfile && !sysQuota))
      ) {
        tasks.push(
          fetchDsh(sysHome).then(({ profile, quota }) => {
            this.state.systemDefaultQuotas["dsh"] = quota;
            if (profile) {
              if (
                this.setSystemDefaultProfile("dsh", {
                  displayName: profile.name,
                  email: profile.email,
                })
              ) {
                profileDirty = true;
              }
            }
          })
        );
      }
      for (const acc of this.state.accounts["dsh"]) {
        if (options?.accountId !== undefined && options.accountId !== acc.id) continue;
        if (!acc.homeDir) continue;
        this.refreshEnvIsolatedAccount(acc);
        if (acc.authState !== "authenticated" || isFresh(acc.quota)) continue;
        tasks.push(
          fetchDsh(acc.homeDir).then(({ profile, quota }) => {
            acc.quota = quota;
            if (profile) this.applyDshProfile(acc, profile);
            acc.updatedAt = new Date(this.now()).toISOString();
          })
        );
      }
      await Promise.allSettled(tasks);
      if (tasks.length > 0 || profileDirty) this.saveState();
      return this.getSnapshot();
    }

    return this.getSnapshot();
  }

  async refreshAllQuotas(options?: { force?: boolean; binaryOverrides?: Record<string, string> }): Promise<AiAccountsSnapshot> {
    await Promise.allSettled([
      this.refreshQuota("antigravity", options),
      this.refreshQuota("codex-app", options),
      this.refreshQuota("claude-sdk", options),
      this.refreshQuota("dsh", options),
    ]);
    return this.getSnapshot();
  }

  updateSettings(patch: UpdateAiAccountsSettingsInput): void {
    let changed = false;
    if (patch.autoSwitchEnabled !== undefined && patch.autoSwitchEnabled !== this.state.autoSwitchEnabled) {
      this.state.autoSwitchEnabled = patch.autoSwitchEnabled;
      changed = true;
    }
    if (patch.shareCodexHistory !== undefined && patch.shareCodexHistory !== this.state.shareCodexHistory) {
      this.state.shareCodexHistory = patch.shareCodexHistory;
      changed = true;
      for (const acc of this.state.accounts["codex-app"]) {
        if (acc.homeDir) this.prepareCodexAccountHome(acc.homeDir);
      }
    }
    if (changed) this.saveState();
  }

  /**
   * Prepare a new or existing managed account for an interactive CLI login flow.
   */
  prepareAccountForLogin(
    provider: AiAccountProvider,
    options?: { accountId?: string; displayName?: string }
  ): { account: AiAccountRecord | null; env: Record<string, string>; isNew: boolean } {
    if (provider === "antigravity") {
      // Antigravity logs into the host credential store; after login finishes, we snapshot it into the vault.
      return { account: null, env: {}, isNew: !options?.accountId };
    }
    if (provider === "dsh") {
      throw new Error(
        "DeepSeek Harness 不支持在 haoAgent 内直接登录。请先在 DeepSeek Harness 官方桌面端完成登录，再点击「导入当前账号」。"
      );
    }

    if (options?.accountId) {
      const existing = this.state.accounts[provider].find((a) => a.id === options.accountId);
      if (!existing) throw new CodedError("core.managedAccountNotFound", undefined, 404);
      if (!existing.homeDir) {
        existing.homeDir = this.buildManagedHomePath(provider, existing.id);
      }
      const env = this.getEnvForAccount(provider, existing.homeDir);
      return { account: { ...existing }, env, isNew: false };
    }

    const id = `acc_${crypto.randomBytes(6).toString("hex")}`;
    const homeDir = this.buildManagedHomePath(provider, id);
    const env = this.getEnvForAccount(provider, homeDir);
    const nowIso = new Date(this.now()).toISOString();
    const entry: PersistedAccountEntry = {
      id,
      provider,
      displayName: options?.displayName?.trim() || null,
      email: null,
      providerAccountId: null,
      planLabel: null,
      authState: "unauthenticated",
      authMethod: null,
      authDetail: "等待登录授权…",
      homeDir,
      paused: false,
      cooldownUntil: null,
      cooldownReason: null,
      lastUsedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.state.accounts[provider].push(entry);
    this.saveState();
    return { account: { ...entry }, env, isNew: true };
  }

  /**
   * Finalize an account after CLI login succeeds: refreshes its identity, deduplicates if needed,
   * clears any cooldown, and activates it.
   */
  async finalizeAccountLogin(
    provider: AiAccountProvider,
    accountId?: string
  ): Promise<AiAccountRecord | null> {
    if (provider === "antigravity") {
      return this.importCurrentAccount("antigravity");
    }
    if (!accountId) return null;
    const list = this.state.accounts[provider];
    const target = list.find((a) => a.id === accountId);
    if (!target) return null;
    this.refreshEnvIsolatedAccount(target);
    target.cooldownUntil = null;
    target.cooldownReason = null;
    target.updatedAt = new Date(this.now()).toISOString();
    if (target.authState === "authenticated" || target.authState === "configured") {
      this.state.activeAccountIds[provider] = target.id;
    }
    this.saveState();
    return { ...target };
  }

  /**
   * Clean up a freshly created account stub if the user cancels login before authenticating.
   */
  cleanupCancelledStub(provider: AiAccountProvider, accountId?: string): void {
    if (!accountId || provider === "antigravity") return;
    const list = this.state.accounts[provider];
    const idx = list.findIndex((a) => a.id === accountId);
    if (idx < 0) return;
    const target = list[idx];
    this.refreshEnvIsolatedAccount(target);
    if (target.authState !== "unauthenticated") return;
    list.splice(idx, 1);
    if (this.state.activeAccountIds[provider] === accountId) {
      this.state.activeAccountIds[provider] = null;
    }
    if (target.homeDir) {
      try {
        const dir = this.getAccountContainerDir(provider, target.homeDir);
        this.assertOwnedAccountDir(dir);
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
    this.saveState();
  }

  /**
   * Import/save the currently logged-in host system account into haoAgent's managed accounts.
   */
  async importCurrentAccount(provider: AiAccountProvider): Promise<AiAccountRecord> {
    const nowIso = new Date(this.now()).toISOString();

    if (provider === "antigravity") {
      const live = await this.agyBridge.readActive();
      if (!live) {
        throw new Error(
          "未检测到当前本机 agy 登录凭证。请先运行 agy login（或在 agy 中 /logout 后重新登录），再点击「保存当前登录」。"
        );
      }
      const vault = this.loadAgyVault();
      const matched = this.matchAntigravityAccount(vault, live);
      if (matched) {
        vault.entries[matched.id] = {
          id: matched.id,
          credentials: live.contents,
          email: live.email ?? matched.email,
          subject: live.subject ?? matched.providerAccountId,
          authMethod: live.authMethod,
          tierLabel: live.tierLabel ?? matched.planLabel,
          expiresAt: live.expiresAt,
          updatedAt: nowIso,
        };
        this.saveAgyVault(vault);
        matched.email = live.email ?? matched.email;
        matched.providerAccountId = live.subject ?? matched.providerAccountId;
        matched.planLabel = live.tierLabel ?? matched.planLabel;
        matched.authMethod = live.authMethod;
        matched.authState = "authenticated";
        matched.authDetail = matched.email ? `已登录（${matched.email}）` : "Google 账户已登录";
        matched.cooldownUntil = null;
        matched.cooldownReason = null;
        matched.updatedAt = nowIso;
        this.state.activeAccountIds.antigravity = matched.id;
        this.saveState();
        return { ...matched };
      }

      const id = `acc_${crypto.randomBytes(6).toString("hex")}`;
      vault.entries[id] = {
        id,
        credentials: live.contents,
        email: live.email,
        subject: live.subject,
        authMethod: live.authMethod,
        tierLabel: live.tierLabel,
        expiresAt: live.expiresAt,
        updatedAt: nowIso,
      };
      this.saveAgyVault(vault);

      const entry: PersistedAccountEntry = {
        id,
        provider: "antigravity",
        displayName: null,
        email: live.email,
        providerAccountId: live.subject,
        planLabel: live.tierLabel,
        authState: "authenticated",
        authMethod: live.authMethod,
        authDetail: live.email ? `已登录（${live.email}）` : "Google 账户已登录",
        paused: false,
        cooldownUntil: null,
        cooldownReason: null,
        lastUsedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.state.accounts.antigravity.push(entry);
      this.state.activeAccountIds.antigravity = id;
      this.saveState();
      return { ...entry };
    }

    if (provider === "codex-app") {
      throw new Error(
        "为避免同一份 OAuth Refresh Token 在系统 ~/.codex 与托管目录间并发轮转冲突，已禁用直接拷贝 Codex 凭证。系统默认账号可直接使用；如需添加更多账号，请点击「+ 添加新账号」在隔离目录中独立完成官方登录。"
      );
    }

    if (provider === "claude-sdk") {
      throw new Error(
        "为避免同一份 OAuth Refresh Token 在系统 ~/.claude 与托管目录间并发轮转冲突（与 Orca 安全策略一致），已禁用直接拷贝 Claude 凭证。系统默认账号可直接使用；如需添加更多账号，请点击「+ 添加新账号」在隔离目录中独立完成官方登录。"
      );
    }

    if (provider === "dsh") {
      const systemPath = path.join(this.getSystemDshHome(), ".credentials.yaml");
      const parsed = parseDshCredentialsFile(systemPath);
      if (parsed.authState !== "authenticated") {
        throw new Error(
          "未检测到当前本机 DeepSeek Harness 登录凭证。请先在 DeepSeek Harness 官方桌面端完成登录，再点击导入。"
        );
      }
      const rawContent = fs.readFileSync(systemPath, "utf8");
      const existing = this.state.accounts.dsh.find((acc) => {
        if (!acc.homeDir) return false;
        try {
          return fs.readFileSync(path.join(acc.homeDir, ".credentials.yaml"), "utf8") === rawContent;
        } catch {
          return false;
        }
      });
      if (existing) {
        existing.authState = parsed.authState;
        existing.authMethod = parsed.authMethod;
        existing.authDetail = parsed.authDetail;
        if (!existing.providerAccountId) existing.providerAccountId = parsed.providerAccountId;
        existing.cooldownUntil = null;
        existing.cooldownReason = null;
        existing.updatedAt = nowIso;
        this.state.activeAccountIds.dsh = existing.id;
        this.saveState();
        return { ...existing };
      }
      const id = `acc_${crypto.randomBytes(6).toString("hex")}`;
      const homeDir = this.buildManagedHomePath("dsh", id);
      this.prepareDshAccountHome(homeDir);
      const destPath = path.join(homeDir, ".credentials.yaml");
      fs.copyFileSync(systemPath, destPath);
      try {
        fs.chmodSync(destPath, 0o600);
      } catch {
        // Non-fatal on filesystems without POSIX permissions
      }
      const entry: PersistedAccountEntry = {
        id,
        provider: "dsh",
        displayName: null,
        email: null,
        providerAccountId: parsed.providerAccountId,
        planLabel: null,
        authState: parsed.authState,
        authMethod: parsed.authMethod,
        authDetail: parsed.authDetail,
        homeDir,
        paused: false,
        cooldownUntil: null,
        cooldownReason: null,
        lastUsedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.state.accounts.dsh.push(entry);
      this.state.activeAccountIds.dsh = id;
      this.saveState();
      return { ...entry };
    }

    // OpenCode (only allow importing non-OAuth provider key configs)
    const systemParsed = this.parseSystemOpenCodeAuth();
    if (systemParsed.authState === "unauthenticated") {
      throw new CodedError("core.openCodeDefaultCredsEmpty", undefined, 400);
    }
    if (systemParsed.hasOfficialOAuth) {
      throw new Error(
        "系统默认 OpenCode 含官方 OAuth 凭证，为避免 Refresh Token 双份轮转冲突，请点击「+ 添加新账号」独立登录。"
      );
    }
    const sysAuthPath = this.getSystemOpenCodeAuthPath();
    if (!sysAuthPath || !fs.existsSync(sysAuthPath)) {
      throw new Error(
        "当前系统默认 OpenCode 凭证位于 OpenCode v2 数据库中，请点击「+ 添加新账号」在独立目录中重新配置。"
      );
    }
    const parsed = parseOpenCodeAuthFile(sysAuthPath);
    if (parsed.authState === "unauthenticated") {
      throw new Error(
        "当前系统默认 OpenCode 凭证位于 OpenCode v2 数据库中，请点击「+ 添加新账号」在独立目录中重新配置。"
      );
    }
    const id = `acc_${crypto.randomBytes(6).toString("hex")}`;
    const homeDir = this.buildManagedHomePath("opencode", id);
    this.prepareOpenCodeAccountHome(homeDir);
    fs.copyFileSync(sysAuthPath, path.join(homeDir, "data", "opencode", "auth.json"));
    const entry: PersistedAccountEntry = {
      id,
      provider: "opencode",
      displayName: parsed.providers.length > 0 ? parsed.providers.slice(0, 2).join(" / ") : "OpenCode 账号",
      email: null,
      providerAccountId: null,
      planLabel: `${parsed.providers.length} 项凭证`,
      authState: parsed.authState,
      authMethod: parsed.hasOfficialOAuth ? "opencode-oauth" : "provider-keys",
      authDetail: parsed.detail,
      homeDir,
      paused: false,
      cooldownUntil: null,
      cooldownReason: null,
      lastUsedAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.state.accounts.opencode.push(entry);
    this.state.activeAccountIds.opencode = id;
    this.saveState();
    return { ...entry };
  }

  async upsertCustomApiAccount(
    provider: AiAccountProvider,
    input: UpsertCustomApiAccountInput,
    accountId?: string
  ): Promise<AiAccountRecord> {
    if (!PROVIDER_META[provider].supportsCustomApi) {
      throw new CodedError("core.thirdPartyApiUnsupported", { provider: PROVIDER_META[provider].displayName }, 400);
    }
    const baseUrl = normalizeCustomBaseUrl(input.baseUrl);
    const displayName = input.displayName.trim();
    // `undefined` on an update means "field not provided": preserve the stored model.
    // An explicit null/empty string clears it.
    const requestedDefaultModel =
      input.defaultModel === undefined ? undefined : input.defaultModel?.trim() || null;
    const nowIso = new Date(this.now()).toISOString();

    let entry: PersistedAccountEntry;
    let existingStored: StoredCustomApiConfig | null = null;
    const isNewAccount = !accountId;
    let originalHomeDir: string | undefined;
    if (accountId) {
      const found = this.state.accounts[provider].find((a) => a.id === accountId);
      if (!found) throw new CodedError("core.aiAccountNotFound", undefined, 404);
      if (found.accountKind !== "custom-api") {
        throw new CodedError("core.officialAccountNotEditable", undefined, 400);
      }
      originalHomeDir = found.homeDir;
      if (!found.homeDir) {
        found.homeDir = this.buildManagedHomePath(provider, found.id);
      }
      entry = found;
      existingStored = readStoredCustomApiConfig(found.homeDir);
    } else {
      const id = `acc_${crypto.randomBytes(6).toString("hex")}`;
      const homeDir = this.buildManagedHomePath(provider, id);
      entry = {
        id,
        provider,
        accountKind: "custom-api",
        customApi: null,
        displayName,
        email: null,
        providerAccountId: null,
        planLabel: "自定义接口",
        authState: "configured",
        authMethod: "custom-api",
        authDetail: null,
        homeDir,
        paused: false,
        cooldownUntil: null,
        cooldownReason: null,
        quota: null,
        lastUsedAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
    }

    const defaultModel =
      requestedDefaultModel !== undefined ? requestedDefaultModel : existingStored?.defaultModel ?? null;

    const incomingKey = input.apiKey?.trim() ?? "";
    const effectiveKey = incomingKey || existingStored?.apiKey || "";
    if (!effectiveKey) {
      throw new CodedError("core.apiKeyRequired", undefined, 400);
    }

    const stored: StoredCustomApiConfig = {
      baseUrl,
      apiKey: effectiveKey,
      defaultModel,
      ...(provider === "claude-sdk"
        ? { claudeAuthMode: input.claudeAuthMode ?? existingStored?.claudeAuthMode ?? "auth-token" }
        : {}),
      ...(provider === "codex-app"
        ? { codexWireApi: input.codexWireApi ?? existingStored?.codexWireApi ?? "responses" }
        : {}),
      ...(provider === "opencode"
        ? {
            openCodeProtocol:
              input.openCodeProtocol ?? existingStored?.openCodeProtocol ?? "openai",
            models: Array.from(
              new Set(
                (input.models ?? existingStored?.models ?? [])
                  .map((m) => m.trim())
                  .filter(Boolean)
              )
            ),
          }
        : {}),
    };

    const homeDir = entry.homeDir!;
    try {
      if (provider === "codex-app") {
        this.prepareCodexAccountHome(homeDir, { isCustomApi: true });
      } else if (provider === "claude-sdk") {
        this.prepareClaudeAccountHome(homeDir, { isCustomApi: true });
      } else if (provider === "opencode") {
        this.prepareOpenCodeAccountHome(homeDir);
      }
      writeCustomApiAccountFiles(provider, homeDir, displayName, stored);
    } catch (error) {
      // Never leave a half-created account in memory when writing its files fails.
      if (isNewAccount) {
        try {
          const containerDir = this.getAccountContainerDir(provider, homeDir);
          this.assertOwnedAccountDir(containerDir);
          fs.rmSync(containerDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup errors
        }
      } else if (originalHomeDir !== undefined && originalHomeDir !== entry.homeDir) {
        entry.homeDir = originalHomeDir;
      }
      throw error;
    }

    entry.displayName = displayName;
    entry.accountKind = "custom-api";
    entry.cooldownUntil = null;
    entry.cooldownReason = null;
    entry.updatedAt = nowIso;
    this.refreshEnvIsolatedAccount(entry);
    if (isNewAccount) this.state.accounts[provider].push(entry);

    if (
      input.selectAfterSave === true ||
      (input.selectAfterSave === undefined && isNewAccount && !this.state.activeAccountIds[provider])
    ) {
      this.state.activeAccountIds[provider] = entry.id;
      entry.lastUsedAt = nowIso;
    }

    this.saveState();
    return { ...entry };
  }

  async testCustomApiAccountConnection(
    provider: AiAccountProvider,
    input: TestCustomApiConnectionInput
  ): Promise<AiCustomApiTestResult> {
    if (!PROVIDER_META[provider].supportsCustomApi) {
      throw new CodedError("core.thirdPartyApiUnsupported", { provider: PROVIDER_META[provider].displayName }, 400);
    }
    let stored: StoredCustomApiConfig | null = null;
    if (input.accountId) {
      const account = this.state.accounts[provider].find((a) => a.id === input.accountId);
      if (account?.homeDir && account.accountKind === "custom-api") {
        stored = readStoredCustomApiConfig(account.homeDir);
      }
    }
    const baseUrl = input.baseUrl?.trim() || stored?.baseUrl || "";
    const apiKey = input.apiKey?.trim() || stored?.apiKey || "";
    if (!baseUrl) {
      return {
        ok: false,
        latencyMs: 0,
        endpoint: "",
        message: "请先填写 Base URL",
      };
    }
    if (!apiKey) {
      return {
        ok: false,
        latencyMs: 0,
        endpoint: "",
        message: "请先填写 API Key",
      };
    }
    return testCustomApiConnection(provider, {
      baseUrl,
      apiKey,
      claudeAuthMode: input.claudeAuthMode ?? stored?.claudeAuthMode,
      openCodeProtocol: input.openCodeProtocol ?? stored?.openCodeProtocol,
    });
  }

  async selectAccount(
    provider: AiAccountProvider,
    accountId: string | null,
    options?: { allowDuringActiveTurn?: boolean }
  ): Promise<void> {
    if (accountId === null) {
      if (provider === "antigravity") {
        this.state.activeAccountIds.antigravity = null;
        this.saveState();
        return;
      }
      this.state.activeAccountIds[provider] = null;
      this.saveState();
      return;
    }

    const account = this.state.accounts[provider].find((a) => a.id === accountId);
    if (!account) {
      throw new CodedError("core.aiAccountNotFound", undefined, 404);
    }

    if (provider === "antigravity") {
      if (!options?.allowDuringActiveTurn && this.activeRuntimeChecker?.("antigravity")) {
        throw new Error(
          "当前有正在执行的 Antigravity 会话，请等待本轮回答结束后再切换账号，避免中途篡改本机 agy 凭据。"
        );
      }
      // Step 1: Reconcile live credential first so any freshly rotated token on the outgoing account is preserved!
      const { vault, live, matched } = await this.reconcileAntigravityLive();
      const entry = vault.entries[accountId];
      if (!entry) {
        throw new CodedError("core.antigravitySnapshotMissing", undefined, 400);
      }
      // Step 2: Only write native store if target differs from current live credential, guarded by CAS!
      if (!matched || matched.id !== accountId || live?.contents !== entry.credentials) {
        await this.agyBridge.writeActive(entry.credentials, live?.contents ?? null);
      }
    } else if (account.homeDir) {
      this.getEnvForAccount(provider, account.homeDir);
    }

    this.state.activeAccountIds[provider] = accountId;
    account.lastUsedAt = new Date(this.now()).toISOString();
    account.updatedAt = account.lastUsedAt;
    this.saveState();
  }

  updateAccount(
    provider: AiAccountProvider,
    accountId: string,
    patch: UpdateAiAccountInput
  ): AiAccountRecord {
    const account = this.state.accounts[provider].find((a) => a.id === accountId);
    if (!account) {
      throw new CodedError("core.aiAccountNotFound", undefined, 404);
    }
    if (patch.displayName !== undefined) {
      account.displayName = patch.displayName ? patch.displayName.trim() || null : null;
    }
    if (patch.paused !== undefined) {
      account.paused = patch.paused;
    }
    if (patch.clearCooldown) {
      account.cooldownUntil = null;
      account.cooldownReason = null;
    }
    account.updatedAt = new Date(this.now()).toISOString();
    this.saveState();
    return { ...account };
  }

  reorderAccounts(provider: AiAccountProvider, accountIds: string[]): void {
    const current = this.state.accounts[provider];
    const byId = new Map(current.map((a) => [a.id, a]));
    const ordered: PersistedAccountEntry[] = [];
    const seen = new Set<string>();
    for (const id of accountIds) {
      const item = byId.get(id);
      if (item && !seen.has(id)) {
        seen.add(id);
        ordered.push(item);
      }
    }
    for (const item of current) {
      if (!seen.has(item.id)) ordered.push(item);
    }
    this.state.accounts[provider] = ordered;
    this.saveState();
  }

  removeAccount(provider: AiAccountProvider, accountId: string): boolean {
    const list = this.state.accounts[provider];
    const idx = list.findIndex((a) => a.id === accountId);
    if (idx < 0) return false;
    const [removed] = list.splice(idx, 1);

    if (this.state.activeAccountIds[provider] === accountId) {
      this.state.activeAccountIds[provider] =
        provider === "antigravity" ? (list[0]?.id ?? null) : null;
    }

    if (provider === "antigravity") {
      const vault = this.loadAgyVault();
      if (vault.entries[accountId]) {
        delete vault.entries[accountId];
        this.saveAgyVault(vault);
      }
    } else if (removed.homeDir) {
      try {
        const containerDir = this.getAccountContainerDir(provider, removed.homeDir);
        this.assertOwnedAccountDir(containerDir);
        fs.rmSync(containerDir, { recursive: true, force: true });
      } catch {
        // ignore fs removal errors
      }
    }

    this.saveState();
    return true;
  }

  /**
   * Automatic account failover when a provider hits rate limit / usage limit.
   * Marks the current account with a cooldown and switches to the next eligible
   * non-paused, non-cooling-down, authenticated account in priority order.
   */
  async failoverAccount(
    provider: AiAccountProvider,
    reason: string,
    retryAfterMs: number
  ): Promise<FailoverResult> {
    if (!this.state.autoSwitchEnabled) {
      return { switched: false, reason: "disabled" };
    }
    this.pruneExpiredCooldowns();
    const nowMs = this.now();
    const cooldownUntil = nowMs + Math.max(60_000, retryAfterMs);
    const currentId = this.state.activeAccountIds[provider] ?? null;
    const fromLabel = this.getAccountLabel(provider, currentId);

    // Record cooldown on current active account
    if (currentId) {
      const curr = this.state.accounts[provider].find((a) => a.id === currentId);
      if (curr) {
        curr.cooldownUntil = cooldownUntil;
        curr.cooldownReason = reason;
        curr.updatedAt = new Date(nowMs).toISOString();
      }
    } else {
      this.state.systemDefaultCooldowns[provider] = { until: cooldownUntil, reason };
    }

    // Build candidate ring starting after current account in priority order
    const list = this.state.accounts[provider];
    const currentIdx = currentId ? list.findIndex((a) => a.id === currentId) : -1;
    const rotated =
      currentIdx >= 0
        ? [...list.slice(currentIdx + 1), ...list.slice(0, currentIdx)]
        : [...list];

    let sawPaused = false;
    let sawCoolingDown = false;
    let sawUnauthenticated = false;

    for (const candidate of rotated) {
      if (candidate.paused) {
        sawPaused = true;
        continue;
      }
      if (candidate.cooldownUntil !== null && candidate.cooldownUntil > nowMs) {
        sawCoolingDown = true;
        continue;
      }
      if (provider !== "antigravity") {
        this.refreshEnvIsolatedAccount(candidate);
      }
      if (candidate.authState !== "authenticated" && candidate.authState !== "configured") {
        sawUnauthenticated = true;
        continue;
      }
      try {
        await this.selectAccount(provider, candidate.id, { allowDuringActiveTurn: true });
        return {
          switched: true,
          fromLabel,
          toLabel: this.getAccountLabel(provider, candidate.id),
          toAccountId: candidate.id,
        };
      } catch (err) {
        this.saveState();
        return {
          switched: false,
          fromLabel,
          reason: "switch_failed",
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // For env-isolated providers, if we were on a managed account, also check System Default as fallback
    if (provider !== "antigravity" && currentId !== null) {
      const sysCd = this.state.systemDefaultCooldowns[provider];
      const sysStatus = this.getSystemDefaultStatus(provider);
      if (sysCd && sysCd.until > nowMs) {
        sawCoolingDown = true;
      } else if (sysStatus && (sysStatus.authState === "authenticated" || sysStatus.authState === "configured")) {
        try {
          await this.selectAccount(provider, null);
          return {
            switched: true,
            fromLabel,
            toLabel: sysStatus.email ? `系统默认 (${sysStatus.email})` : "系统默认",
            toAccountId: null,
          };
        } catch (err) {
          // Never let a fallback switch failure escape: the turn loop relies on this
          // resolving so it can surface the rate-limit error to the user.
          this.saveState();
          return {
            switched: false,
            fromLabel,
            reason: "switch_failed",
            detail: err instanceof Error ? err.message : String(err),
          };
        }
      }
    }

    this.saveState();
    const failReason = sawCoolingDown
      ? "all_cooling_down"
      : sawPaused
        ? "all_paused"
        : sawUnauthenticated
          ? "not_signed_in"
          : "no_other_account";
    return { switched: false, fromLabel, reason: failReason };
  }
}
