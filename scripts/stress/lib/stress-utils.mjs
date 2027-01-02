/**
 * Error classification, exponential backoff, and circuit-breaker helpers
 * for the haoAgent multi-Bot stress harness.
 */

const AUTH_ERROR_RE =
  /signed\s*out|sign\s*in\s*again|unauthenticated|unauthorized|\b401\b|invalid\s*api\s*key|auth(?:entication)?\s*failed/i;
const QUOTA_ERROR_RE =
  /quota|insufficient[^.\r\n]{0,40}(?:credit|balance|quota)|billing|resource[_\s-]*exhausted|usage\s+limit|free\s+tier[^.\r\n]{0,40}limit/i;
const RATE_LIMIT_RE = /rate[\s_-]*limit|\b429\b|too\s*many\s*requests|overloaded|capacity|throttl/i;
const NETWORK_ERROR_RE =
  /econnreset|econnrefused|etimedout|enotfound|fetch\s*failed|network\s*(?:error|changed)|socket\s*hang\s*up|aborted/i;

export function classifyTurnError(detail) {
  const text = String(detail || "");
  if (AUTH_ERROR_RE.test(text)) return "auth";
  if (QUOTA_ERROR_RE.test(text)) return "quota";
  if (RATE_LIMIT_RE.test(text)) return "rate-limit";
  if (NETWORK_ERROR_RE.test(text)) return "network";
  return "other";
}

export function computeErrorBackoffMs(
  consecutiveErrors,
  {
    baseMs = 2_000,
    maxMs = 60_000,
    quotaCooldownMs = 60_000,
    category = "other",
    jitter = true,
  } = {}
) {
  const exp = Math.max(0, Math.min(10, (Number(consecutiveErrors) || 1) - 1));
  let delay = Math.min(maxMs, baseMs * Math.pow(2, exp));
  if (category === "quota" || category === "rate-limit") {
    delay = Math.max(delay, Math.min(maxMs, quotaCooldownMs));
  }
  if (jitter) {
    delay = Math.round(delay * (0.85 + Math.random() * 0.3));
  }
  return Math.max(250, Math.round(delay));
}

export class CircuitBreaker {
  constructor({
    maxProfileConsecutive = 5,
    maxAuthConsecutive = 2,
    maxGlobalConsecutive = 12,
  } = {}) {
    this.maxProfileConsecutive = Math.max(1, maxProfileConsecutive);
    this.maxAuthConsecutive = Math.max(1, maxAuthConsecutive);
    this.maxGlobalConsecutive = Math.max(1, maxGlobalConsecutive);
    this.profileConsecutive = new Map();
    this.profileAuthConsecutive = new Map();
    this.trippedProfiles = new Map(); // profileKey -> reason
    this.globalConsecutive = 0;
    this.globalTrippedReason = null;
    this.events = [];
  }

  recordSuccess(profileKey) {
    this.profileConsecutive.set(profileKey, 0);
    this.profileAuthConsecutive.set(profileKey, 0);
    this.globalConsecutive = 0;
  }

  recordFailure(profileKey, category = "other", detail = "") {
    const pCount = (this.profileConsecutive.get(profileKey) ?? 0) + 1;
    this.profileConsecutive.set(profileKey, pCount);
    const aCount = category === "auth" ? (this.profileAuthConsecutive.get(profileKey) ?? 0) + 1 : 0;
    this.profileAuthConsecutive.set(profileKey, aCount);
    this.globalConsecutive += 1;

    let profileTripped = false;
    if (!this.trippedProfiles.has(profileKey)) {
      if (category === "auth" && aCount >= this.maxAuthConsecutive) {
        const reason = `auth_errors=${aCount}`;
        this.trippedProfiles.set(profileKey, reason);
        this.events.push({ ts: new Date().toISOString(), scope: "profile", profileKey, category, reason, detail: String(detail || "").slice(0, 120) });
        profileTripped = true;
      } else if (pCount >= this.maxProfileConsecutive) {
        const reason = `consecutive_errors=${pCount} (${category})`;
        this.trippedProfiles.set(profileKey, reason);
        this.events.push({ ts: new Date().toISOString(), scope: "profile", profileKey, category, reason, detail: String(detail || "").slice(0, 120) });
        profileTripped = true;
      }
    }

    let globalTripped = false;
    if (!this.globalTrippedReason && this.globalConsecutive >= this.maxGlobalConsecutive) {
      this.globalTrippedReason = `global_consecutive_errors=${this.globalConsecutive} (${category})`;
      this.events.push({ ts: new Date().toISOString(), scope: "global", category, reason: this.globalTrippedReason, detail: String(detail || "").slice(0, 120) });
      globalTripped = true;
    }

    return {
      profileConsecutive: pCount,
      globalConsecutive: this.globalConsecutive,
      profileTripped,
      globalTripped,
    };
  }

  isProfileTripped(profileKey) {
    return this.trippedProfiles.has(profileKey);
  }

  isGlobalTripped() {
    return Boolean(this.globalTrippedReason);
  }
}
