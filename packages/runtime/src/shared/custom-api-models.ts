import fs from "node:fs";
import path from "node:path";
import type { RuntimeModelOption } from "@haoagent/shared";

export const CUSTOM_API_CONFIG_FILE = "custom-api.json";
export const CUSTOM_OPENCODE_PROVIDER_ID = "haoagent_custom";

export type CustomApiModelProvider = "codex-app" | "claude-sdk" | "opencode";

export function buildCustomApiModelsUrl(baseUrl: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, "");
  if (/\/v\d+(?:beta|alpha)?$/i.test(normalized)) {
    return `${normalized}/models`;
  }
  return `${normalized}/v1/models`;
}

/**
 * Ordered `/models` probe candidates for relays whose Anthropic-compatible path
 * (e.g. `https://api.deepseek.com/anthropic`) serves `/models` at the origin root (`/v1/models`).
 */
export function buildCustomApiModelsCandidates(baseUrl: string): string[] {
  const primary = buildCustomApiModelsUrl(baseUrl);
  const candidates = [primary];
  try {
    const parsed = new URL(baseUrl.trim().replace(/\/+$/, ""));
    if (parsed.pathname && parsed.pathname !== "/") {
      const originV1 = `${parsed.origin}/v1/models`;
      if (!candidates.includes(originV1)) {
        candidates.push(originV1);
      }
    }
  } catch {
    // ignore invalid URL
  }
  return candidates;
}

/**
 * Resolves the managed account root directory for OpenCode from its injected XDG env vars.
 * Custom-API OpenCode accounts set `XDG_CONFIG_HOME=<accountDir>/config` and
 * `XDG_DATA_HOME=<accountDir>/data`.
 */
export function resolveOpenCodeAccountDirFromEnv(env?: Record<string, string>): string | null {
  const configHome = env?.XDG_CONFIG_HOME?.trim();
  if (configHome && path.basename(configHome).toLowerCase() === "config") {
    return path.dirname(configHome);
  }
  const dataHome = env?.XDG_DATA_HOME?.trim();
  if (dataHome && path.basename(dataHome).toLowerCase() === "data") {
    return path.dirname(dataHome);
  }
  return null;
}

/**
 * When a managed account is configured as a third-party API relay (`custom-api.json`),
 * query that relay's `/models` endpoint directly instead of falling back to CLI built-in
 * model presets (e.g. GPT / Claude / OpenCode free models).
 *
 * Returns `null` when `accountHomeDir` is not a managed custom-API account.
 */
export async function fetchManagedCustomApiModels(
  provider: CustomApiModelProvider,
  accountHomeDir: string | null | undefined,
  options?: {
    fallbackDefaultModel?: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  }
): Promise<RuntimeModelOption[] | null> {
  if (!accountHomeDir) return null;
  const cfgPath = path.join(accountHomeDir, CUSTOM_API_CONFIG_FILE);
  if (!fs.existsSync(cfgPath)) return null;

  let parsed: {
    baseUrl?: unknown;
    apiKey?: unknown;
    defaultModel?: unknown;
    claudeAuthMode?: unknown;
    openCodeProtocol?: unknown;
    models?: unknown;
  };
  try {
    parsed = JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as typeof parsed;
  } catch {
    return null;
  }

  const baseUrl = typeof parsed.baseUrl === "string" ? parsed.baseUrl.trim() : "";
  if (!baseUrl) return null;
  const apiKey = typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "";
  const defaultModel =
    (typeof parsed.defaultModel === "string" && parsed.defaultModel.trim()) ||
    options?.fallbackDefaultModel?.trim() ||
    "";
  const configuredModels = Array.isArray(parsed.models)
    ? parsed.models
        .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
        .map((m) => m.trim())
    : [];

  let host = baseUrl;
  try {
    host = new URL(baseUrl).host || baseUrl;
  } catch {
    // keep raw baseUrl
  }

  const ids: string[] = [];
  const seen = new Set<string>();
  const addId = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    ids.push(trimmed);
  };

  if (apiKey) {
    const fetchImpl = options?.fetchImpl ?? fetch;
    const timeoutMs = options?.timeoutMs ?? 4000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const isAnthropicStyle =
      provider === "claude-sdk" ||
      (provider === "opencode" && parsed.openCodeProtocol === "anthropic");
    // Match the runtime auth header: Claude ANTHROPIC_API_KEY and OpenCode's
    // @ai-sdk/anthropic provider send x-api-key; Claude ANTHROPIC_AUTH_TOKEN and
    // OpenAI-compatible relays send Authorization: Bearer.
    const useApiKeyPrimary =
      provider === "claude-sdk"
        ? (parsed.claudeAuthMode ?? "auth-token") === "api-key"
        : provider === "opencode" && parsed.openCodeProtocol === "anthropic";
    const makeHeaders = (useBearer: boolean): Record<string, string> => ({
      Accept: "application/json",
      ...(useBearer
        ? { Authorization: `Bearer ${apiKey}` }
        : { "x-api-key": apiKey }),
      ...(isAnthropicStyle ? { "anthropic-version": "2023-06-01" } : {}),
    });

    const candidates = buildCustomApiModelsCandidates(baseUrl);
    try {
      for (let i = 0; i < candidates.length; i++) {
        const endpoint = candidates[i];
        const isFallback = i > 0;
        let res = await fetchImpl(endpoint, {
          method: "GET",
          headers: makeHeaders(isFallback ? true : !useApiKeyPrimary),
          signal: controller.signal,
        });
        if (isFallback && (res.status === 401 || res.status === 403) && isAnthropicStyle) {
          res = await fetchImpl(endpoint, {
            method: "GET",
            headers: makeHeaders(false),
            signal: controller.signal,
          });
        }
        if (res.ok) {
          const body = (await res.json()) as { data?: unknown; models?: unknown };
          const list = Array.isArray(body.data)
            ? body.data
            : Array.isArray(body.models)
              ? body.models
              : [];
          for (const item of list) {
            const rawId =
              typeof item === "string"
                ? item
                : item && typeof item === "object"
                  ? ((item as { id?: unknown; name?: unknown }).id ??
                    (item as { name?: unknown }).name)
                  : "";
            if (typeof rawId === "string") addId(rawId);
          }
          break;
        }
        if (res.status !== 404 && res.status !== 405) break;
      }
    } catch {
      // Relay unreachable or non-JSON /models; fall back to configured models/defaultModel only.
    } finally {
      clearTimeout(timer);
    }
  }

  for (const m of configuredModels) addId(m);
  if (defaultModel && !seen.has(defaultModel)) {
    ids.unshift(defaultModel);
  }

  const models: RuntimeModelOption[] = ids.map((rawId, idx) => {
    const id =
      provider === "opencode" && !rawId.startsWith(`${CUSTOM_OPENCODE_PROVIDER_ID}/`)
        ? `${CUSTOM_OPENCODE_PROVIDER_ID}/${rawId}`
        : rawId;
    const isDefault = defaultModel ? rawId === defaultModel : idx === 0;
    return {
      id,
      label: rawId,
      description: `来自第三方 API（${host}）`,
      isDefault,
    };
  });
  models.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
  return models;
}
