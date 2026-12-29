import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AiAccountWatchFile } from "./ai-account-watcher.js";
import { getMagpieConfigDir } from "./magpie-usage.js";
import {
  AI_ACCOUNT_PROVIDERS,
  resolveAgentHome,
  type AiAccountConnection,
  type AiAccountAuthState,
  type AiAccountProvider,
  type AiAccountQuotaSnapshot,
  type AiAccountRecord,
  type AiAccountsSnapshot,
  type AiNativeCurrentAccountInfo,
  type AiProviderAccountGroup,
  type AiSystemDefaultAccountStatus,
  type RuntimeModelOption,
  type RuntimeType,
} from "@haoagent/shared";
import {
  accountEndpointOrigin,
  getActiveCcSwitchProviders,
  publicAccountModel,
  readAccountConfigJson,
  readAccountConfigText,
  readClaudeConnection,
  readCodexConnection,
} from "./cc-switch-accounts.js";
import { readMagpieAccountRoutes } from "./magpie-accounts.js";
import {
  NativeAntigravityCredentialBridge,
  type AntigravityCredentialBackend,
} from "./antigravity-credential-bridge.js";
import {
  parseCodexCustomProviderInfo,
  parseCodexProviderSettings,
  readOpenCodeDataDirAuth,
  readOpenCodeLocalAuthEntries,
  readPiDefaultProviderConnection,
  readPiLocalAccountSummary,
  type OpenCodeLocalAuthSnapshot,
  type PiLocalAccountSummary,
} from "@haoagent/runtime";
import {
  fetchAntigravityQuota,
  fetchClaudeQuota,
  fetchCodexQuota,
  fetchDshAccount,
  readDshCredentialGrant,
  type DshAccountFetchResult,
} from "./ai-account-quota.js";

/**
 * Persisted read-only quota/profile cache.
 * Legacy fields (`autoSwitchEnabled`, `activeAccountIds`, `accounts`, `systemDefaultCooldowns`)
 * from earlier in-app switching versions are intentionally ignored and never drive launches.
 */
interface PersistedAiAccountsState {
  version: 1;
  autoSwitchEnabled: false;
  shareCodexHistory: boolean;
  systemDefaultQuotas: Partial<Record<AiAccountProvider, AiAccountQuotaSnapshot | null>>;
  /** 需要远端查询才能获得的系统默认账号资料（如 DeepSeek Harness 用户名 / 脱敏邮箱）。 */
  systemDefaultProfiles?: Partial<
    Record<AiAccountProvider, { displayName: string | null; email: string | null }>
  >;
  antigravityNativeQuota?: AiAccountQuotaSnapshot | null;
}

export interface ActiveAccountModelHint {
  provider: AiAccountProvider;
  activeAccountId: null;
  accountKind: "system-default" | "native";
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

/**
 * Build the Pi account hint fingerprint from display-safe configuration fields.
 * Do not hash PiLocalAccountSummary.fingerprint because that summary also
 * contains environment-derived credential identifiers for auth reporting.
 */
function buildPiFingerprintInput(summary: PiLocalAccountSummary): string {
  return JSON.stringify([
    "pi",
    "system-default",
    summary.defaultProvider,
    summary.defaultModel,
    summary.authProviders,
    summary.modelCredentialProviders,
    summary.catalogProviders,
    summary.defaultProviderBaseUrl,
    summary.defaultProviderIsCustomEndpoint,
    summary.modelCount,
    summary.models.map((model) => [
      model.id,
      model.providerId,
      model.isDefault,
      model.contextWindow,
      model.reasoningEfforts,
      model.isFree,
      model.costLabel,
    ]),
  ]);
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
  ids: readonly string[],
  defaultModel: string | null,
  endpointHost?: string
): RuntimeModelOption[] {
  const normalizedDefault = defaultModel?.trim() || null;
  const deduped: Array<{ id: string; label: string }> = [];
  const seen = new Set<string>();
  const push = (raw: string | null | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    deduped.push({ id: trimmed, label: trimmed });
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
      ? buildQuickModelsFromIds([], defaultModel, endpointHost)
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
  }
> = {
  "codex-app": {
    displayName: "OpenAI Codex",
    subtitle: "只读展示本机系统默认 / cc-switch / magpie 当前生效的 Codex 账户与额度",
    isolationMode: "env-home",
  },
  "claude-sdk": {
    displayName: "Claude Code",
    subtitle: "只读展示本机系统默认 / cc-switch / magpie 当前生效的 Claude Code 账户与额度",
    isolationMode: "env-home",
  },
  antigravity: {
    displayName: "Antigravity (Google / Gemini)",
    subtitle: "只读展示本机 agy CLI 当前登录的 Google 账户与额度",
    isolationMode: "native-vault",
  },
  opencode: {
    displayName: "OpenCode",
    subtitle: "只读展示本机当前配置的 OpenCode 供应商凭证状态",
    isolationMode: "env-home",
  },
  dsh: {
    displayName: "DeepSeek Harness",
    subtitle: "只读展示本机当前登录的 DeepSeek Harness 账户与余额",
    isolationMode: "env-home",
  },
  pi: {
    displayName: "Pi",
    subtitle: "只读展示本机 PI_CODING_AGENT_DIR / ~/.pi/agent 当前配置的供应商凭证与模型摘要",
    isolationMode: "env-home",
  },
};

export function isAiAccountProvider(type: RuntimeType | string): type is AiAccountProvider {
  return (AI_ACCOUNT_PROVIDERS as readonly string[]).includes(type);
}

function emptyState(): PersistedAiAccountsState {
  return {
    version: 1,
    autoSwitchEnabled: false,
    shareCodexHistory: true,
    systemDefaultQuotas: {},
    systemDefaultProfiles: {},
    antigravityNativeQuota: null,
  };
}

function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed json
  }
  return null;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf-8");
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function getString(obj: Record<string, unknown> | null, key: string): string | null {
  if (!obj) return null;
  const val = obj[key];
  return typeof val === "string" && val.trim() ? val.trim() : null;
}

function getObj(obj: Record<string, unknown> | null, key: string): Record<string, unknown> | null {
  if (!obj) return null;
  const val = obj[key];
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function formatPlanLabel(raw: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.trim();
  if (!cleaned) return null;
  if (/^default_claude_/i.test(cleaned)) {
    const tail = cleaned.replace(/^default_claude_/i, "").replace(/_/g, " ").trim();
    return tail ? tail.replace(/\b\w/g, (c) => c.toUpperCase()) : null;
  }
  return cleaned.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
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

function normalizeBaseUrl(raw: string): string {
  let out = raw.trim();
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

/**
 * Read-only observer for local AI accounts.
 * Users switch accounts externally in cc-switch or magpie; haoAgent never writes
 * credentials, never overrides CODEX_HOME/CLAUDE_CONFIG_DIR/DSH_HOME, and never
 * auto-switches accounts.
 */
export class AiAccountStore {
  private readonly rootDir: string;
  private readonly statePath: string;
  private readonly homeDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly db?: DatabaseSync;
  private readonly agyBridge: AntigravityCredentialBackend;
  private readonly quotaFetcher: AiAccountQuotaFetcher;
  private readonly now: () => number;
  private lastNativeAccount: AiNativeCurrentAccountInfo | null = null;
  private state: PersistedAiAccountsState;

  constructor(options: AiAccountStoreOptions) {
    this.rootDir = path.join(options.dataDir, "ai-accounts");
    this.statePath = path.join(this.rootDir, "state.json");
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
    // Explicitly ignore legacy autoSwitchEnabled, activeAccountIds, managed accounts,
    // and cooldowns so old state.json files can never override system configuration.
    base.autoSwitchEnabled = false;
    base.shareCodexHistory = parsed.shareCodexHistory !== false;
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
    return base;
  }

  private saveState(): void {
    atomicWriteJson(this.statePath, this.state);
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

  private getSystemPiDir(): string {
    return resolveAgentHome("pi", { env: this.env, home: this.homeDir });
  }

  private readSystemPiSummary(): PiLocalAccountSummary {
    return readPiLocalAccountSummary({ homeDir: this.homeDir, env: this.env });
  }

  private getCcSwitchDbPath(): string {
    const dir = this.env.CC_SWITCH_CONFIG_DIR?.trim() || path.join(this.homeDir, ".cc-switch");
    return path.join(dir, "cc-switch.db");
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
    } else if (provider === "pi") {
      const piConnection = readPiDefaultProviderConnection({ homeDir: this.homeDir, env: this.env });
      connection = {
        baseUrl: piConnection.baseUrl ?? undefined,
        // Internal comparison only (model guard); never returned or logged.
        apiKey: piConnection.apiKey ?? undefined,
        model: piConnection.model ?? undefined,
      };
    } else {
      return undefined;
    }
    const endpointOrigin = accountEndpointOrigin(connection.baseUrl);
    const model = connection.apiKey && connection.model?.includes(connection.apiKey)
      ? undefined : publicAccountModel(connection.model);
    const ccSwitchProvider = activeProviders.find(({ summary, config }) =>
      summary.provider === provider && config && connection.apiKey === config.apiKey &&
      connection.baseUrl && normalizeBaseUrl(connection.baseUrl) === config.baseUrl,
    )?.summary.name;
    const magpieRoute = resolveMagpie?.(connection.baseUrl, model);
    if (!endpointOrigin && !model && !ccSwitchProvider && !magpieRoute) return undefined;
    return { endpointOrigin, model, ccSwitchProvider, magpieRoute };
  }

  getExternalWatchFiles(): AiAccountWatchFile[] {
    const codex = this.getSystemCodexHome();
    const claude = this.getSystemClaudeConfigDir();
    const piDir = this.getSystemPiDir();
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
        path.join(piDir, "auth.json"),
        path.join(piDir, "models-store.json"),
        path.join(piDir, "models.json"),
        path.join(piDir, "settings.json"),
        path.join(magpie, "gateway.json"),
        path.join(magpie, "providers.json"),
      ].map((file) => ({ file })),
      { file: ccSwitchDb, metadataOnly: true },
      { file: `${ccSwitchDb}-wal`, metadataOnly: true },
    ];
  }

  private parseSystemOpenCodeAuth(): ParsedOpenCodeAuth {
    return formatOpenCodeAuthSnapshot(readOpenCodeLocalAuthEntries(this.homeDir, this.env));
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
    if (provider === "pi") {
      const summary = this.readSystemPiSummary();
      const authCount = summary.authProviders.length;
      const envCount = summary.envApiKeys.length;
      const modelCount = summary.modelCount;
      const allProviders = [...new Set([...summary.authProviders, ...summary.catalogProviders])];
      const preview = allProviders.slice(0, 3).join("、");
      const hasMore = allProviders.length > 3;
      const moreSuffix = hasMore ? ` 等 ${allProviders.length} 项` : "";

      if (authCount > 0) {
        const detail = modelCount > 0
          ? `Pi 已配置供应商：${preview}${moreSuffix}（${modelCount} 个模型）`
          : `已配置供应商凭证：${preview}${moreSuffix}`;
        return {
          authState: "configured",
          email: null,
          planLabel: `${authCount} 项凭证`,
          authMethod: "provider-keys",
          detail,
        };
      }
      const inlineProviders = summary.modelCredentialProviders;
      if (inlineProviders.length > 0) {
        const defaultProvider = summary.defaultProvider;
        const defaultUsesInlineCredential =
          Boolean(defaultProvider) && inlineProviders.includes(defaultProvider!);
        if (
          defaultUsesInlineCredential &&
          summary.defaultProviderBaseUrl &&
          summary.defaultProviderIsCustomEndpoint
        ) {
          const provider = defaultProvider!;
          const baseUrl = summary.defaultProviderBaseUrl;
          const model = summary.defaultModel;
          return {
            authState: "configured",
            email: null,
            planLabel: "自定义接口",
            authMethod: "custom-endpoint",
            detail: `自定义接口（${provider} · ${baseUrl}${model ? ` · ${model}` : ""}）`,
          };
        }
        const inlinePreview = inlineProviders.slice(0, 3).join("、");
        const inlineHasMore = inlineProviders.length > 3;
        const inlineMoreSuffix = inlineHasMore ? ` 等 ${inlineProviders.length} 项` : "";
        const inlineDetail = modelCount > 0
          ? `Pi 已配置供应商：${inlinePreview}${inlineMoreSuffix}（${modelCount} 个模型）`
          : `已配置供应商凭证：${inlinePreview}${inlineMoreSuffix}`;
        return {
          authState: "configured",
          email: null,
          planLabel: `${inlineProviders.length} 项凭证`,
          authMethod: "provider-keys",
          detail: inlineDetail,
        };
      }
      if (envCount > 0) {
        return {
          authState: "configured",
          email: null,
          planLabel: "API Key",
          authMethod: "env-api-key",
          detail: "已检测到环境变量 API Key",
        };
      }
      if (modelCount > 0) {
        return {
          authState: "configured",
          email: null,
          planLabel: `${modelCount} 个模型`,
          authMethod: "local-config",
          detail: `Pi 已配置供应商：${preview}${moreSuffix}（${modelCount} 个模型）`,
        };
      }
      return {
        authState: "unauthenticated",
        email: null,
        planLabel: null,
        authMethod: null,
        detail: "尚未配置供应商凭证",
      };
    }
    return undefined;
  }

  private queryTodayTokensByRuntime(): Map<string, number> {
    const totals = new Map<string, number>();
    if (!this.db) return totals;
    try {
      const startOfDay = new Date(this.now());
      startOfDay.setHours(0, 0, 0, 0);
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

  getAutoSwitchEnabled(): boolean {
    return false;
  }

  /**
   * Read the last cached quota snapshot synchronously (no I/O, no keyring call, no network).
   */
  getCachedQuota(provider: AiAccountProvider): AiAccountQuotaSnapshot | null {
    if (provider === "antigravity") {
      return this.state.antigravityNativeQuota ?? null;
    }
    return this.state.systemDefaultQuotas[provider] ?? null;
  }

  getAccountLabel(_provider: AiAccountProvider, _accountId: string | null): string {
    return "系统默认";
  }

  getActiveAccount(_provider: AiAccountProvider): AiAccountRecord | null {
    return null;
  }

  /**
   * Returns a fast, synchronous, secret-free model catalog hint and identity fingerprint
   * for the provider's current external/system configuration (cc-switch / magpie / default).
   * Never performs network calls or spawns CLI subprocesses.
   */
  getActiveAccountModelHint(provider: AiAccountProvider): ActiveAccountModelHint {
    if (provider === "codex-app") {
      const local = readCodexLocalCatalogModels(this.getSystemCodexHome());
      const fingerprint = hashFingerprintPart(
        JSON.stringify([
          provider,
          "system-default",
          local.isCustomProvider,
          local.endpointHost ?? "",
          local.defaultModel ?? "",
          local.configHash,
        ])
      );
      return {
        provider,
        activeAccountId: null,
        accountKind: "system-default",
        isCustomApi: local.isCustomProvider,
        defaultModel: local.defaultModel,
        knownModelIds: local.knownModelIds,
        quickModels: local.quickModels,
        endpointHost: local.endpointHost,
        fingerprint,
      };
    }

    if (provider === "claude-sdk") {
      const claudeDir = this.getSystemClaudeConfigDir();
      const settingsText = readAccountConfigText(path.join(claudeDir, "settings.json"));
      const settingsJson = readAccountConfigJson(path.join(claudeDir, "settings.json"));
      const conn = readClaudeConnection(settingsJson);
      const endpointHost = extractSafeEndpointHost(conn.baseUrl);
      const isCustom = Boolean(conn.baseUrl && !isOfficialAnthropicBaseUrl(conn.baseUrl));
      const defaultModel = publicAccountModel(conn.model) ?? null;
      const quickModels =
        isCustom && defaultModel
          ? buildQuickModelsFromIds([], defaultModel, endpointHost)
          : [];
      const fingerprint = hashFingerprintPart(
        JSON.stringify([
          provider,
          "system-default",
          isCustom,
          endpointHost ?? "",
          defaultModel ?? "",
          hashFingerprintPart(settingsText),
        ])
      );
      return {
        provider,
        activeAccountId: null,
        accountKind: "system-default",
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
        this.lastNativeAccount?.subject ??
        this.lastNativeAccount?.email ??
        "native";
      return {
        provider,
        activeAccountId: null,
        accountKind: "native",
        isCustomApi: false,
        defaultModel: null,
        knownModelIds: [],
        quickModels: [],
        fingerprint: hashFingerprintPart(JSON.stringify([provider, identity])),
      };
    }

    if (provider === "dsh") {
      const parsed = parseDshCredentialsFile(path.join(this.getSystemDshHome(), ".credentials.yaml"));
      return {
        provider,
        activeAccountId: null,
        accountKind: "system-default",
        isCustomApi: false,
        defaultModel: null,
        knownModelIds: [],
        quickModels: [],
        fingerprint: hashFingerprintPart(
          JSON.stringify([provider, "system-default", parsed.authState, parsed.providerAccountId ?? ""])
        ),
      };
    }

    if (provider === "opencode") {
      const parsed = this.parseSystemOpenCodeAuth();
      return {
        provider,
        activeAccountId: null,
        accountKind: "system-default",
        isCustomApi: false,
        defaultModel: null,
        knownModelIds: [],
        quickModels: [],
        fingerprint: hashFingerprintPart(
          JSON.stringify([
            provider,
            "system-default",
            parsed.authState,
            parsed.providers,
            parsed.providerAccountId ?? "",
            parsed.email ?? "",
          ])
        ),
      };
    }

    if (provider === "pi") {
      const summary = this.readSystemPiSummary();
      const defaultModel = summary.models.find((m) => m.isDefault)?.id ?? summary.defaultModel;
      const endpointHost = extractSafeEndpointHost(summary.defaultProviderBaseUrl) ?? undefined;
      return {
        provider,
        activeAccountId: null,
        accountKind: "system-default",
        isCustomApi: summary.defaultProviderIsCustomEndpoint,
        defaultModel,
        knownModelIds: summary.models.map((m) => m.id),
        quickModels: summary.models,
        ...(endpointHost ? { endpointHost } : {}),
        fingerprint: hashFingerprintPart(buildPiFingerprintInput(summary)),
      };
    }

    return {
      provider,
      activeAccountId: null,
      accountKind: "system-default",
      isCustomApi: false,
      defaultModel: null,
      knownModelIds: [],
      quickModels: [],
      fingerprint: hashFingerprintPart(JSON.stringify([provider, "system-default"])),
    };
  }

  /**
   * Read-only mode: never inject managed-account HOME overrides.
   * All runtimes always read the system / cc-switch / magpie configuration directly.
   */
  getLaunchEnvForRuntime(_type: RuntimeType): Record<string, string> | undefined {
    return undefined;
  }

  /**
   * Read-only mode: never mutate local credentials or prepare managed directories before launch.
   */
  async ensureActiveAccountReady(_type: RuntimeType): Promise<void> {
    // intentionally no-op
  }

  async getSnapshot(options?: { externalOnly?: boolean; useCachedNative?: boolean }): Promise<AiAccountsSnapshot> {
    if (!options?.externalOnly && !options?.useCachedNative) {
      const live = await this.agyBridge.readActive().catch(() => null);
      this.lastNativeAccount = live
        ? {
            email: live.email,
            subject: live.subject,
            authMethod: live.authMethod,
            tierLabel: live.tierLabel,
            expiresAt: live.expiresAt,
            matchedAccountId: null,
            quota: this.state.antigravityNativeQuota ?? null,
          }
        : null;
    }

    const todayTokens = options?.externalOnly ? null : this.queryTodayTokensByRuntime();
    const activeCcSwitchProviders = getActiveCcSwitchProviders(this.getCcSwitchDbPath());
    const resolveMagpie = readMagpieAccountRoutes(getMagpieConfigDir(this.homeDir, this.env));
    const providers: AiProviderAccountGroup[] = AI_ACCOUNT_PROVIDERS.map((provider) => {
      const meta = PROVIDER_META[provider];
      const systemDefaultConnection = this.getSystemConnection(provider, activeCcSwitchProviders, resolveMagpie);
      const effectiveSource: AiProviderAccountGroup["effectiveSource"] =
        meta.isolationMode === "native-vault"
          ? "native"
          : systemDefaultConnection?.ccSwitchProvider
            ? "cc-switch"
            : systemDefaultConnection?.magpieRoute
              ? "magpie"
              : "system-default";
      return {
        provider,
        displayName: meta.displayName,
        subtitle: meta.subtitle,
        isolationMode: meta.isolationMode,
        activeAccountId: null,
        effectiveSource,
        systemDefaultConnection,
        ...(meta.isolationMode === "env-home"
          ? { systemDefaultStatus: this.getSystemDefaultStatus(provider) }
          : { currentNativeAccount: this.lastNativeAccount }),
        accounts: [],
        todayTokens: todayTokens?.get(provider) ?? 0,
        supportsDeviceLogin: false,
        supportsTerminalLogin: false,
        supportsCustomApi: false,
        supportsImportCurrent: false,
      };
    });

    return {
      autoSwitchEnabled: false,
      shareCodexHistory: this.state.shareCodexHistory,
      providers,
      updatedAt: new Date(this.now()).toISOString(),
    };
  }

  /**
   * Fetch and cache read-only quota (5h / weekly remaining & reset time) for the current
   * system default / native account. Respects a 2-minute TTL unless `force: true` is passed.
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
      const live = await this.agyBridge.readActive().catch(() => null);
      if (live && !isFresh(this.state.antigravityNativeQuota)) {
        const fetched = await this.quotaFetcher.fetchAntigravity(options?.binaryOverrides?.antigravity);
        this.state.antigravityNativeQuota = fetched;
        this.saveState();
      }
      return this.getSnapshot();
    }

    if (provider === "codex-app") {
      const sysAuth = parseCodexAuthFile(path.join(this.getSystemCodexHome(), "auth.json"));
      if (sysAuth.authState === "authenticated" && !isFresh(this.state.systemDefaultQuotas["codex-app"])) {
        const q = await this.quotaFetcher.fetchCodex(
          this.getSystemCodexHome(),
          options?.binaryOverrides?.["codex-app"]
        );
        this.state.systemDefaultQuotas["codex-app"] = q;
        this.saveState();
      }
      return this.getSnapshot();
    }

    if (provider === "claude-sdk") {
      const sysAuth = parseClaudeAccountDir(this.getSystemClaudeConfigDir(), this.homeDir);
      if (sysAuth.authState === "authenticated" && !isFresh(this.state.systemDefaultQuotas["claude-sdk"])) {
        const q = await this.quotaFetcher.fetchClaude(this.getSystemClaudeConfigDir());
        this.state.systemDefaultQuotas["claude-sdk"] = q;
        this.saveState();
      }
      return this.getSnapshot();
    }

    if (provider === "dsh") {
      const fetchDsh = this.quotaFetcher.fetchDsh;
      if (!fetchDsh) return this.getSnapshot();
      const sysHome = this.getSystemDshHome();
      const sysAuth = parseDshCredentialsFile(path.join(sysHome, ".credentials.yaml"));
      const sysQuota = this.state.systemDefaultQuotas["dsh"];
      const sysProfile = this.state.systemDefaultProfiles?.["dsh"];
      if (sysAuth.authState === "authenticated" && (!isFresh(sysQuota) || (!sysProfile && !sysQuota))) {
        const { profile, quota } = await fetchDsh(sysHome);
        this.state.systemDefaultQuotas["dsh"] = quota;
        if (profile) {
          this.setSystemDefaultProfile("dsh", {
            displayName: profile.name,
            email: profile.email,
          });
        }
        this.saveState();
      }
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
}
