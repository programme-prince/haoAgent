import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parseCodexProviderSettings } from "@haoagent/runtime";
import { CodedError, type CcSwitchProviderSummary, type ImportCcSwitchProviderInput } from "@haoagent/shared";

interface StoredCustomApiConfig {
  baseUrl: string;
  apiKey: string;
  defaultModel: string | null;
  claudeAuthMode?: "auth-token" | "api-key";
  codexWireApi?: "responses" | "chat";
}

function normalizeCustomBaseUrl(raw: string): string {
  let out = raw.trim();
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

type JsonObject = Record<string, unknown>;
type SupportedEngine = NonNullable<CcSwitchProviderSummary["provider"]>;
type ProviderRow = {
  id: string;
  app_type: string;
  name: string;
  settings_config: string;
  is_current: number;
};

export function asAccountConfigObject(value: unknown): JsonObject | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as JsonObject;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

export function readAccountConfigJson(file: string): JsonObject | undefined {
  try {
    return asAccountConfigObject(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return undefined;
  }
}

export function readAccountConfigText(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function endpoint(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" || url.protocol === "http:") return url;
  } catch {
    return undefined;
  }
}

export function accountEndpointOrigin(value: string | undefined): string | undefined {
  return endpoint(value)?.origin;
}

export function publicAccountModel(value: string | undefined): string | undefined {
  return value && /^[A-Za-z0-9][A-Za-z0-9_./:+@-]{0,199}$/.test(value) ? value : undefined;
}

export function readCodexConnection(auth: JsonObject | undefined, toml: string) {
  const settings = parseCodexProviderSettings(toml);
  const key = text(auth?.OPENAI_API_KEY);
  const hasOAuth = Object.keys(asAccountConfigObject(auth?.tokens) ?? {}).length > 0;
  const apiKey = settings?.experimentalBearerToken ??
    ((!settings?.envKey || settings.envKey === "OPENAI_API_KEY") ? key : undefined);
  const baseUrl = settings?.baseUrl ??
    (settings?.provider === "openai" && apiKey ? "https://api.openai.com/v1" : undefined);
  return { baseUrl, apiKey, hasOAuth, model: settings?.model, wireApi: settings?.wireApi };
}

export function readClaudeConnection(settings: JsonObject | undefined) {
  const env = asAccountConfigObject(settings?.env);
  const token = text(env?.ANTHROPIC_AUTH_TOKEN);
  const key = text(env?.ANTHROPIC_API_KEY);
  const hasOAuth = Boolean(settings?.claudeAiOauth || settings?.oauthAccount || env?.CLAUDE_CODE_OAUTH_TOKEN ||
    token?.startsWith("sk-ant-oat") || key?.startsWith("sk-ant-oat"));
  return {
    baseUrl: text(env?.ANTHROPIC_BASE_URL) ?? (token || key ? "https://api.anthropic.com" : undefined),
    apiKey: token ?? key,
    hasOAuth,
    ambiguousAuth: Boolean(token && key),
    claudeAuthMode: token ? "auth-token" as const : "api-key" as const,
    model: text(env?.ANTHROPIC_MODEL) ?? text(settings?.model),
  };
}

function parseRow(row: ProviderRow): { summary: CcSwitchProviderSummary; config?: StoredCustomApiConfig } {
  const provider = row.app_type === "codex" ? "codex-app" : row.app_type === "claude" ? "claude-sdk" : null;
  let settings: JsonObject | undefined;
  try {
    settings = asAccountConfigObject(JSON.parse(row.settings_config));
  } catch {
    // A malformed provider should not hide the other rows.
  }
  const codex = provider === "codex-app"
    ? readCodexConnection(asAccountConfigObject(settings?.auth), text(settings?.config) ?? "") : undefined;
  const claude = provider === "claude-sdk" ? readClaudeConnection(settings) : undefined;
  const connection = codex ?? claude;
  const url = endpoint(connection?.baseUrl);
  const apiKey = connection?.apiKey;
  const validUrl = url && !url.username && !url.password && !url.search && !url.hash &&
    (!apiKey || !decodeEndpoint(url.pathname).includes(apiKey));
  const name = row.name.trim().replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 120);
  const usableName = name && (!apiKey || !name.includes(apiKey)) ? name : "cc-switch";
  const importStatus = !provider ? "unsupported" : connection?.hasOAuth ? "oauth"
    : !validUrl || !apiKey || claude?.ambiguousAuth || (codex?.wireApi && !["responses", "chat"].includes(codex.wireApi))
      ? "incomplete" : "ready";
  const summary: CcSwitchProviderSummary = {
    id: row.id,
    name: usableName,
    appType: row.app_type,
    provider,
    endpointOrigin: url?.origin ?? null,
    current: row.is_current === 1,
    importStatus,
  };
  if (importStatus !== "ready" || !url || !apiKey) return { summary };
  return {
    summary,
    config: {
      baseUrl: normalizeCustomBaseUrl(url.href),
      apiKey,
      defaultModel: connection?.model?.includes(apiKey) ? null : publicAccountModel(connection?.model) ?? null,
      ...(claude && { claudeAuthMode: claude.claudeAuthMode }),
      ...(codex && { codexWireApi: codex.wireApi === "chat" ? "chat" : "responses" }),
    },
  };
}

function decodeEndpoint(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const SELECT_PROVIDERS = "SELECT id, app_type, name, settings_config, is_current FROM providers";

function readProviders(file: string, where: string, ...args: string[]): ProviderRow[] {
  if (!fs.existsSync(file)) throw new CodedError("core.ccSwitchMissing", undefined, 404);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    return db.prepare(`${SELECT_PROVIDERS} ${where}`).all(...args) as ProviderRow[];
  } catch {
    throw new CodedError("core.ccSwitchUnreadable", undefined, 503);
  } finally {
    db?.close();
  }
}

export function listCcSwitchProviders(file: string): CcSwitchProviderSummary[] {
  return readProviders(file, "ORDER BY app_type, is_current DESC, name, id").map((row) => parseRow(row).summary);
}

export function getCcSwitchImport(file: string, input: ImportCcSwitchProviderInput): {
  provider: SupportedEngine;
  name: string;
  config: StoredCustomApiConfig;
} {
  const [row] = readProviders(file, "WHERE id = ? AND app_type = ?", input.id, input.appType);
  if (!row) throw new CodedError("core.ccSwitchProviderMissing", undefined, 404);
  const { summary, config } = parseRow(row);
  if (summary.importStatus === "oauth") throw new CodedError("core.ccSwitchOAuth", undefined, 400);
  if (!summary.provider) throw new CodedError("core.ccSwitchUnsupported", undefined, 400);
  if (!config) throw new CodedError("core.ccSwitchIncomplete", undefined, 400);
  return { provider: summary.provider, name: summary.name, config };
}

export function getActiveCcSwitchProviders(file: string) {
  try {
    return readProviders(file, "WHERE is_current = 1 AND app_type IN ('codex', 'claude')")
      .map(parseRow);
  } catch {
    return [];
  }
}
