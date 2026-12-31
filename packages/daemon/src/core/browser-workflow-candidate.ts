import type { BrowserBatchStep, BrowserBatchStepTrace } from "@haoagent/shared";

const SENSITIVE_QUERY_PARAM_RE = /(?:token|secret|key|passw|passwd|pwd|pass|code|auth|authorization|cookie|sess|session|sid|sig|signature|jwt|csrf|xsrf|oauth|credential|bearer|nonce|state|ticket|otp|verify|email|phone|mobile|x-amz-)/i;
// Also match common Chinese field hints via Unicode escapes (verification code, password, passphrase, secret key, email, phone).
const SENSITIVE_TARGET_HINT_RE = /passw|pwd|secret|token|api[-_]?key|credential|otp|2fa|cvv|card|verification|\u9a8c\u8bc1\u7801|\u5bc6\u7801|\u53e3\u4ee4|\u5bc6\u94a5/i;
const EMAIL_TARGET_HINT_RE = /e-?mail|\u90ae\u7bb1/i;
const PHONE_TARGET_HINT_RE = /phone|mobile|tel|\u624b\u673a|\u7535\u8bdd/i;
const MEANINGFUL_OPS = new Set<BrowserBatchStep["op"]>(["navigate", "click", "type", "select", "scroll", "eval"]);
// Email branch bounds the local part at 64 (RFC 5321 max) and the domain at 255:
// the unbounded `[a-z0-9._%+-]+@...` variant suffers polynomial backtracking on
// long runs of `-`/`.` (they belong to both char classes), hanging `scrubSecrets`
// when an origin/URL embeds such a run (CodeQL js/polynomial-redos family).
const SECRET_VALUE_SCRUB_RE = /(?:bearer\s+[a-z0-9._\-+/=]{8,}|basic\s+[a-z0-9+/=]{8,}|eyJ[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]*|sk-[a-z0-9_\-]{16,}|ghp_[a-z0-9]{20,}|gho_[a-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z\-_]{20,}|xox[baprs]-[a-z0-9\-]{16,}|(?:authorization|cookie|set-cookie|x-api-key|password|passwd|secret|access_token)\s*[:=]\s*["']?[^\s,"';}]{4,}|[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,255}\.[a-z]{2,})/gi;
const SENSITIVE_SELECTOR_ATTR_RE = /(\[\s*(?:value|data-(?:token|secret|key|auth|session|csrf|password|email|phone)|href|src|action)\s*[*^$|~]?=\s*)(["'])([^"']*)\2/gi;
const SAFE_KEY_CHORD_RE = /^(?:(?:Control|Ctrl|Alt|Shift|Meta|Cmd|Command)\+){0,3}(?:[A-Za-z0-9]|F(?:[1-9]|1[0-2])|Enter|Tab|Escape|Esc|Backspace|Delete|Space|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown)$/i;

export interface BrowserWorkflowCandidateDraft {
  name: string;
  description: string;
  markdown: string;
  toolCallCount: number;
  origin: string;
  dedupeKey: string;
}

function slugifyHost(origin: string): string {
  try {
    const parsed = new URL(origin);
    // Linear-time dash trim: `/^-+|-+$/g` suffers polynomial backtracking on
    // long runs of `-` (same CodeQL js/polynomial-redos pattern as pi-mcp).
    let host = parsed.hostname.toLowerCase();
    if (host.startsWith("www.")) host = host.slice(4);
    const collapsed = host.replace(/[^a-z0-9]+/g, "-");
    let start = 0;
    let end = collapsed.length;
    while (start < end && collapsed.charCodeAt(start) === 45) start++;
    while (end > start && collapsed.charCodeAt(end - 1) === 45) end--;
    const raw = collapsed.slice(start, end);
    return raw.slice(0, 36) || "site";
  } catch {
    return "site";
  }
}

export function sanitizeWorkflowUrlPattern(rawUrl: string): string {
  if (!rawUrl) return "";
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    const segments = parsed.pathname.split("/").map((seg) => {
      if (!seg) return seg;
      if (/^\d{3,}$/.test(seg)) return "{id}";
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) return "{uuid}";
      if (/^[0-9a-f]{16,}$/i.test(seg)) return "{token}";
      return seg;
    });
    const safeParams: string[] = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_PARAM_RE.test(k)) {
        safeParams.push(`${k}={redacted}`);
      } else if (v.length > 24 || /^\d{4,}$/.test(v)) {
        safeParams.push(`${k}={param}`);
      } else {
        safeParams.push(`${k}=${v.replace(SECRET_VALUE_SCRUB_RE, "{redacted}")}`);
      }
    }
    const query = safeParams.length > 0 ? `?${safeParams.join("&")}` : "";
    return `${parsed.origin}${segments.join("/")}${query}`;
  } catch {
    return "";
  }
}

function placeholderForTypeStep(step: BrowserBatchStep): string {
  const hint = `${step.target ?? ""} ${step.selector ?? ""}`;
  if (SENSITIVE_TARGET_HINT_RE.test(hint)) return "{{secret}}";
  if (EMAIL_TARGET_HINT_RE.test(hint)) return "{{email}}";
  if (PHONE_TARGET_HINT_RE.test(hint)) return "{{phone}}";
  return "{{input}}";
}

function sanitizeSelectorForTemplate(raw: string): string {
  const scrubbed = raw.replace(SENSITIVE_SELECTOR_ATTR_RE, (_m, prefix: string, quote: string) => `${prefix}${quote}{redacted}${quote}`);
  return scrubSecrets(scrubbed);
}

function sanitizeUrlContainsForTemplate(raw: string): string {
  const asUrl = sanitizeWorkflowUrlPattern(raw);
  if (asUrl) return asUrl;
  const redactedQuery = raw.replace(/([?&])([^=&]+)=([^&#]*)/g, (_m, sep: string, k: string, v: string) => {
    if (SENSITIVE_QUERY_PARAM_RE.test(k)) return `${sep}${k}={redacted}`;
    return `${sep}${k}=${scrubSecrets(v)}`;
  });
  return scrubSecrets(redactedQuery).slice(0, 60);
}

function redactStepForTemplate(step: BrowserBatchStep): Record<string, unknown> {
  const out: Record<string, unknown> = { op: step.op };
  switch (step.op) {
    case "navigate": {
      if (step.navAction) out.nav_action = step.navAction;
      if (step.url) out.url = sanitizeWorkflowUrlPattern(step.url) || "{{url}}";
      break;
    }
    case "click": {
      if (step.target) out.target = sanitizeSelectorForTemplate(step.target);
      if (step.clickAction && step.clickAction !== "click") out.click_action = step.clickAction;
      break;
    }
    case "type": {
      if (step.target) out.target = sanitizeSelectorForTemplate(step.target);
      // Never persist literal user/secret values into a skill candidate.
      out.text = placeholderForTypeStep(step);
      if (step.clear === false) out.clear = false;
      if (step.pressKey) out.press_key = SAFE_KEY_CHORD_RE.test(step.pressKey.trim()) ? step.pressKey.trim() : "<redacted-key>";
      break;
    }
    case "select": {
      if (step.target) out.target = sanitizeSelectorForTemplate(step.target);
      if (typeof step.value === "string") out.value = "{{option}}";
      if (typeof step.checked === "boolean") out.checked = step.checked;
      break;
    }
    case "scroll": {
      if (step.direction) out.direction = step.direction;
      if (typeof step.amount === "number") out.amount = step.amount;
      if (step.target) out.target = sanitizeSelectorForTemplate(step.target);
      break;
    }
    case "wait": {
      if (step.selector) out.selector = sanitizeSelectorForTemplate(step.selector);
      if (step.urlContains) out.url_contains = sanitizeUrlContainsForTemplate(step.urlContains);
      if (typeof step.ms === "number") out.ms = step.ms;
      break;
    }
    case "snapshot": {
      out.scope = step.scope ?? "full_page";
      if (step.root) out.root = sanitizeSelectorForTemplate(step.root);
      if (step.interactiveOnly === false) out.interactive_only = false;
      break;
    }
    case "eval": {
      // Do not copy raw JS literals (may embed tokens or page secrets).
      out.expression = "<redacted-js-expression>";
      break;
    }
  }
  return out;
}

function scrubSecrets(text: string): string {
  return text.replace(SECRET_VALUE_SCRUB_RE, "{redacted}");
}

export function extractBrowserWorkflowCandidate(params: {
  origin: string;
  finalUrl: string;
  finalTitle?: string;
  steps: BrowserBatchStep[];
  traces: BrowserBatchStepTrace[];
  hasDialog?: boolean;
  hasTakeoverSignal?: boolean;
  securityBlockCount?: number;
}): BrowserWorkflowCandidateDraft | null {
  if (!params.origin || params.hasDialog || params.hasTakeoverSignal || (params.securityBlockCount ?? 0) > 0) {
    return null;
  }
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(params.origin);
    if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") return null;
  } catch {
    return null;
  }

  if (params.steps.length === 0 || params.traces.length < params.steps.length) return null;
  if (params.traces.some((t) => !t.ok)) return null;

  const meaningfulCount = params.steps.filter((s) => MEANINGFUL_OPS.has(s.op)).length;
  if (meaningfulCount < 2) return null;

  const safeOrigin = parsedOrigin.origin;
  const hostSlug = slugifyHost(safeOrigin);
  const urlPattern = sanitizeWorkflowUrlPattern(params.finalUrl) || safeOrigin;
  const templateSteps = params.steps.map(redactStepForTemplate);
  const stepSignature = templateSteps.map((s) => String(s.op)).join("-");
  const shortSig = stepSignature.slice(0, 32).replace(/[^a-z0-9-]+/g, "-").replace(/-+$/g, "");
  const name = `browser-${hostSlug}-${shortSig || "workflow"}`.slice(0, 64);

  const safeTitle = params.finalTitle
    ? scrubSecrets(params.finalTitle.replace(/[\r\n]+/g, " ").trim().slice(0, 80))
    : "";
  const description = scrubSecrets(
    `Reusable browser_batch workflow for ${safeOrigin}${safeTitle ? ` (${safeTitle})` : ""} — redacted template, confirm before installing.`
  ).slice(0, 180);

  const bulletSummary = templateSteps
    .map((step, idx) => {
      const target = typeof step.target === "string" ? ` target=${step.target}` : "";
      const extra =
        step.op === "navigate" && typeof step.url === "string"
          ? ` url=${step.url}`
          : step.op === "type"
            ? ` value=${String(step.text)}`
            : step.op === "select"
              ? ` value=${typeof step.value === "string" ? step.value : String(step.checked)}`
              : "";
      return `${idx + 1}. \`${String(step.op)}\`${target}${extra}`;
    })
    .join("\n");

  const markdown = scrubSecrets(
    [
      "---",
      `name: ${name}`,
      `description: "${description.replace(/\\/g, "\\\\").replace(/"/g, "'").replace(/[\r\n]+/g, " ")}"`,
      "---",
      "",
      `# Browser Workflow: ${parsedOrigin.hostname}`,
      "",
      `- **Origin**: \`${safeOrigin}\``,
      `- **Final URL Pattern**: \`${urlPattern}\``,
      `- **Note**: Auto-suggested from a successful \`browser_batch\` run. All input values, credentials, query tokens, and eval expressions have been redacted to placeholders. Review before accepting.`,
      "",
      "## Steps",
      "",
      bulletSummary,
      "",
      "## `browser_batch` Template",
      "",
      "```json",
      JSON.stringify({ steps: templateSteps, stop_on_error: true, final_snapshot: true }, null, 2),
      "```",
      "",
    ].join("\n")
  );

  return {
    name,
    description,
    markdown,
    toolCallCount: params.steps.length,
    origin: safeOrigin,
    dedupeKey: `browser-workflow:${safeOrigin}:${stepSignature}`,
  };
}
