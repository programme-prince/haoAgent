import type { MessageErrorInfo, RuntimeNoticeMeta } from "@haoagent/shared";
import { i18n } from "./index.js";
import { tr } from "./tr.js";
import compat from "./daemon-compat.json";

/**
 * Presentation-layer translation for legacy Chinese strings emitted by the
 * daemon / runtime packages (persisted plan labels, auth labels/details and
 * runtime notices). The language switch only lives in web-ui, so these values
 * arrive verbatim and are matched here against stable protocol strings before
 * being rendered. Unknown values are returned unchanged.
 */

interface CompatRule {
  match?: string;
  pattern?: string;
  key: string;
  captures?: string[];
  previewCapture?: string;
  countCapture?: string;
  localizeCapture?: string;
}

interface CompatTable {
  planLabels: CompatRule[];
  authLabels: CompatRule[];
  authDetails: CompatRule[];
  notices: CompatRule[];
  errors: CompatRule[];
  mcpDescriptions: CompatRule[];
}

const TABLE = compat as unknown as CompatTable;
const regexCache = new Map<string, RegExp>();

function getRegex(pattern: string): RegExp {
  let re = regexCache.get(pattern);
  if (!re) {
    re = new RegExp(pattern);
    regexCache.set(pattern, re);
  }
  return re;
}

function isChineseLocale(): boolean {
  return (i18n.language || "zh-CN").toLowerCase().startsWith("zh");
}

function formatPreview(raw: string): string {
  // Keep the original Chinese enumeration comma in zh-CN; English copy uses ", ".
  return isChineseLocale() ? raw : raw.replace(/\u3001/g, ", ");
}

function applyRule(rule: CompatRule, raw: string, rules: CompatRule[], depth = 0): string | null {
  let captures: string[] = [];
  if (typeof rule.match === "string") {
    if (raw !== rule.match) return null;
  } else if (typeof rule.pattern === "string") {
    const match = getRegex(rule.pattern).exec(raw);
    if (!match) return null;
    const names = rule.captures ?? [];
    captures = names.map((_name, idx) => formatPreview(match[idx + 1] ?? ""));
  } else {
    return null;
  }

  const params: Record<string, string> = {};
  if (rule.captures) {
    rule.captures.forEach((name, idx) => {
      let value = captures[idx] ?? "";
      if (depth < 4 && (rule.localizeCapture === name || rule.localizeCapture === "*")) {
        const nested = localizeWithRules(rules, value, depth + 1);
        if (nested !== null) value = nested;
      }
      params[name] = value;
    });
  }
  if (rule.previewCapture) {
    const preview = params[rule.previewCapture] ?? "";
    const count = rule.countCapture ? params[rule.countCapture] : undefined;
    params.providers = count
      ? tr("accounts:daemon.detail.withMore", { list: preview, count })
      : preview;
  }
  return tr(rule.key, Object.keys(params).length > 0 ? params : undefined);
}

function localizeWithRules(
  rules: CompatRule[],
  raw: string | null | undefined,
  depth = 0
): string | null {
  if (!raw) return raw ?? null;
  for (const rule of rules) {
    const result = applyRule(rule, raw, rules, depth);
    if (result !== null) return result;
  }
  return raw;
}

export function localizePlanLabel(raw: string | null | undefined): string | null {
  return localizeWithRules(TABLE.planLabels, raw);
}

export function isCustomApiPlanLabel(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const rule = TABLE.planLabels.find((entry) => entry.key === "accounts:daemon.plan.customApi");
  return Boolean(rule && applyRule(rule, raw, TABLE.planLabels) !== null);
}

export function localizeAuthLabel(raw: string | null | undefined): string | null {
  return localizeWithRules(TABLE.authLabels, raw);
}

export function localizeAuthDetail(raw: string | null | undefined): string | null {
  return localizeWithRules(TABLE.authDetails, raw);
}

export function localizeRuntimeNotice(
  notice: string | null | undefined,
  meta?: RuntimeNoticeMeta
): string {
  if (!notice) return "";
  if (meta?.kind === "background_wait") {
    if (typeof meta.backgroundTaskCount === "number" && meta.backgroundTaskCount > 0) {
      return tr("activity:daemonNotices.backgroundWaitCount", { count: meta.backgroundTaskCount });
    }
  }
  // Only translate known legacy daemon strings. Unknown notices (e.g. antigravity
  // update_focus progress text) are free-form and must be shown verbatim instead of
  // being replaced by a generic phase label.
  return localizeWithRules(TABLE.notices, notice) ?? "";
}

/** Translate known legacy Chinese daemon error strings (SSH / Git / remote host) in the current UI language. */
export function localizeDaemonError(raw: string | null | undefined): string {
  if (!raw) return "";
  return localizeWithRules(TABLE.errors, raw) ?? "";
}

/** Localize MCP server descriptions persisted at import time (e.g. "导入自 Claude, Codex"). */
export function localizeMcpDescription(raw: string | null | undefined): string {
  if (!raw) return "";
  return localizeWithRules(TABLE.mcpDescriptions, raw) ?? "";
}

function hasLocaleKey(key: string): boolean {
  return i18n.isInitialized && i18n.exists(key);
}

export function localizeProviderSubtitle(
  provider: string,
  fallback: string | null | undefined
): string {
  const key = `accounts:daemon.providerSubtitles.${provider}`;
  if (hasLocaleKey(key)) return tr(key);
  return fallback ?? "";
}

export function localizeRuntimeDescription(
  runtimeType: string,
  fallback: string | null | undefined
): string {
  const key = `settings:runtimes.descriptions.${runtimeType}`;
  if (hasLocaleKey(key)) return tr(key);
  return fallback ?? "";
}

export function localizeRuntimeDisplayName(
  runtimeType: string,
  fallback: string | null | undefined
): string {
  const key = `settings:runtimes.displayNames.${runtimeType}`;
  if (hasLocaleKey(key)) return tr(key);
  return fallback ?? runtimeType;
}

const MESSAGE_ERROR_KEYS: Record<string, string> = {
  ACCOUNT_SWITCH_RETRY_FAILED: "errors:notice.accountSwitchRetryFailed",
  CODEX_THREAD_BUSY: "errors:notice.codexThreadBusy",
  CODEX_REQUEST_FAILED: "errors:notice.codexRequestFailed",
  OPENCODE_QUOTA_ERROR: "errors:notice.openCodeQuota",
  EXECUTION_FAILED: "errors:notice.executionFailed",
};

/** Resolve a structured error/hint/description code first, falling back to legacy string matching. */
export function localizeCodedText(
  code?: string | null,
  params?: Record<string, string | number>,
  fallback?: string | null
): string {
  if (code) {
    const key = `errors:${code}`;
    if (hasLocaleKey(key)) {
      const resolvedParams = params ? { ...params } : {};
      if (typeof resolvedParams.detail === "string" && code === "runtime.hint.dshCatalogUnavailable") {
        resolvedParams.detail = localizeDaemonError(resolvedParams.detail);
      }
      return tr(key, resolvedParams);
    }
  }
  return fallback ? localizeDaemonError(fallback) : "";
}

/** Localize a runtime auth label preferring its structured code before legacy string matching. */
export function localizeRuntimeAuthLabel(rt: {
  authLabel?: string | null;
  authLabelCode?: string | null;
  authLabelParams?: Record<string, string | number>;
}): string | null {
  if (rt.authLabelCode) {
    const key = `errors:${rt.authLabelCode}`;
    const hasRequiredAccount =
      rt.authLabelCode !== "runtime.auth.signedInWith" ||
      String(rt.authLabelParams?.account ?? "").trim().length > 0;
    if (hasRequiredAccount && hasLocaleKey(key)) {
      return tr(key, rt.authLabelParams);
    }
  }
  return localizeAuthLabel(rt.authLabel);
}

/** Localize a runtime auth detail preferring its structured code (and optional suffix code). */
export function localizeRuntimeAuthDetail(rt: {
  authDetail?: string | null;
  authDetailCode?: string | null;
  authDetailParams?: Record<string, string | number>;
  authDetailSuffixCode?: string | null;
}): string | null {
  if (rt.authDetailCode) {
    const key = `errors:${rt.authDetailCode}`;
    if (hasLocaleKey(key)) {
      const params: Record<string, string | number> = { ...(rt.authDetailParams ?? {}) };
      if (typeof params.preview === "string") {
        params.preview = formatPreview(params.preview);
      }
      let rendered = tr(key, params);
      if (rt.authDetailSuffixCode) {
        const suffixKey = `errors:${rt.authDetailSuffixCode}`;
        if (hasLocaleKey(suffixKey)) {
          rendered += tr(suffixKey);
        }
      }
      return rendered;
    }
  }
  return localizeAuthDetail(rt.authDetail);
}

/**
 * Localizes a runtime login result message, substituting the localized login title
 * (via `titleCode`) into the `{{title}}` placeholder when present.
 */
export function localizeLoginMessage(
  result: { message?: string | null; messageCode?: string | null; messageParams?: Record<string, string | number>; titleCode?: string | null }
): string {
  const params: Record<string, string | number> = { ...(result.messageParams ?? {}) };
  if (result.titleCode && hasLocaleKey(`errors:${result.titleCode}`) && "title" in params) {
    params.title = tr(`errors:${result.titleCode}`);
  }
  return localizeCodedText(result.messageCode, params, result.message);
}

/** Format a structured message error in the current UI language. */
export function formatMessageError(error: MessageErrorInfo | null | undefined): string {
  if (!error) return "";
  const code = error.code;
  if (code === "hooks.dispatchBlocked" && error.params) {
    return tr("errors:hooks.dispatchBlocked", {
      hookId: String(error.params.hookId ?? ""),
      reason: String(error.params.reason ?? ""),
    });
  }
  if (code === "CLAUDE_BG_TASK_INTERRUPTED") {
    return tr("errors:notice.bgTaskInterrupted", {
      count: Number(error.params?.count ?? 1),
    });
  }
  if (code === "CLAUDE_BG_TASK_TIMEOUT") {
    const reason = error.params?.reason === "max_wait" ? "max_wait" : "idle";
    const seconds = Number(error.params?.seconds ?? 0);
    const minutes = Number(error.params?.minutes ?? 1);
    if (seconds > 0 && seconds < 60) {
      return tr(
        reason === "max_wait" ? "errors:notice.bgTaskTimeoutMaxWaitSeconds" : "errors:notice.bgTaskTimeoutIdleSeconds",
        { seconds }
      );
    }
    return tr(
      reason === "max_wait" ? "errors:notice.bgTaskTimeoutMaxWait" : "errors:notice.bgTaskTimeoutIdle",
      { minutes }
    );
  }
  if (code === "EMPTY_REPLY") {
    const params = error.params ?? {};
    const runtimeType = params.runtimeType ? String(params.runtimeType) : "";
    const unsafe = String(params.unsafe ?? "") === "1";
    const attempt = Number(params.attempt ?? 1);
    const wake = String(params.wake ?? "") === "1";
    const detail = tr(
      unsafe
        ? "errors:notice.emptyReplyUnsafe"
        : attempt > 1
          ? "errors:notice.emptyReplyAfterRetry"
          : "errors:notice.emptyReplyNoContent"
    );
    const base = runtimeType
      ? tr("errors:notice.emptyReplyRuntime", { runtimeType, detail })
      : tr("errors:notice.emptyReply");
    return wake ? `${base} ${tr("errors:notice.emptyReplyWakeRetained")}` : base;
  }

  const mappedKey = MESSAGE_ERROR_KEYS[code];
  if (mappedKey && hasLocaleKey(mappedKey)) {
    const params: Record<string, string | number | boolean> = {
      ...(error.params ?? {}),
      ...(error.detail ? { detail: localizeDaemonError(error.detail) } : {}),
    };
    if (code === "CODEX_THREAD_BUSY") {
      const threadId = error.params?.threadId;
      const headline =
        threadId && hasLocaleKey("errors:notice.codexThreadBusyWithThread")
          ? tr("errors:notice.codexThreadBusyWithThread", { threadId: String(threadId) })
          : tr(mappedKey, params);
      const hintKey = "errors:notice.codexThreadBusyHint";
      return hasLocaleKey(hintKey) ? `${headline}\n${tr(hintKey)}` : headline;
    }
    return tr(mappedKey, params);
  }
  if (error.detail) return localizeDaemonError(error.detail);
  return tr("errors:notice.runtimeError", { code });
}
