export interface RateLimitDetectionResult {
  isRateLimit: boolean;
  retryAfterMs?: number;
  reason?: string;
}

const RATE_LIMIT_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\b(?:http\s*)?429\b|too\s+many\s+requests/i, reason: "HTTP 429 请求过于频繁" },
  { re: /rate[_\s-]?limit(?:ed|s|\s+exceeded|\s+reached)?/i, reason: "触发速率限制 (Rate Limit)" },
  { re: /usage[_\s-]?limit(?:s|\s+reached|\s+exceeded)?/i, reason: "已达到用量上限 (Usage Limit)" },
  { re: /quota\s*(?:exceeded|exhausted|reached|limit)|RESOURCE_EXHAUSTED/i, reason: "配额已耗尽 (Quota Exhausted)" },
  { re: /you(?:'ve| have)\s+(?:hit|reached|exceeded)\s+your\s+(?:\w+\s+)?limit/i, reason: "当前账号已达周期用量上限" },
  { re: /insufficient[_\s-]?quota|out\s+of\s+(?:usage|credits|quota)|credit\s+balance\s+is\s+too\s+low/i, reason: "账号配额不足" },
  { re: /5[\s-]?hour\s+limit|weekly\s+limit|session\s+limit\s+reached/i, reason: "已达周期额度上限" },
  { re: /已达(?:到)?(?:用量|配额|速率)上限|配额已用尽|请求过于频繁/i, reason: "已达到用量上限" },
];

const DEFAULT_COOLDOWN_MS = 15 * 60 * 1000;
const MIN_COOLDOWN_MS = 60 * 1000;
const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/**
 * Parse retry-after / reset duration hints from provider error text, if present.
 */
export function parseRetryAfterMs(message: string, nowMs = Date.now()): number | undefined {
  // e.g. "retry after 300s" / "try again in 12 minutes" / "resets in 2h 15m"
  const hmMatch = message.match(/(?:try\s+again|retry|reset(?:s)?)\s+(?:in|after)\s+(\d+)\s*h(?:ours?|r)?(?:\s*(\d+)\s*m(?:in(?:ute)?s?)?)?/i);
  if (hmMatch) {
    const hours = Number(hmMatch[1]) || 0;
    const mins = Number(hmMatch[2]) || 0;
    const ms = (hours * 60 + mins) * 60 * 1000;
    if (ms > 0) return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, ms));
  }
  const unitMatch = message.match(/(?:try\s+again|retry|reset(?:s)?)\s+(?:in|after)\s+(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/i);
  if (unitMatch) {
    const val = Number(unitMatch[1]) || 0;
    const unit = unitMatch[2].toLowerCase();
    const factor = unit.startsWith("h") ? 3600_000 : unit.startsWith("m") ? 60_000 : 1000;
    const ms = val * factor;
    if (ms > 0) return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, ms));
  }
  // ISO timestamp e.g. "resets at 2026-12-21T12:00:00Z"
  const isoMatch = message.match(/reset(?:s)?\s+(?:at\s+)?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/i);
  if (isoMatch) {
    const ts = Date.parse(isoMatch[1]);
    if (Number.isFinite(ts) && ts > nowMs) {
      return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, ts - nowMs));
    }
  }
  return undefined;
}

export function detectRateLimitError(message: string, nowMs = Date.now()): RateLimitDetectionResult {
  const text = (message || "").trim();
  if (!text) return { isRateLimit: false };
  for (const { re, reason } of RATE_LIMIT_PATTERNS) {
    if (re.test(text)) {
      return {
        isRateLimit: true,
        retryAfterMs: parseRetryAfterMs(text, nowMs) ?? DEFAULT_COOLDOWN_MS,
        reason,
      };
    }
  }
  return { isRateLimit: false };
}
