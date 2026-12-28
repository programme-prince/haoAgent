export const DEFAULT_CONTEXT_WINDOW = 200_000;

const EXPLICIT_1M_RE = /(?:^|[^a-z0-9])1m(?:$|[^a-z0-9])/i;
const EXPLICIT_K_BRACKET_RE = /\[(\d{2,4})k\]/i;
const EXPLICIT_K_WORD_RE = /(?:^|[^a-z0-9])(\d{2,4})k(?:$|[^a-z0-9])/i;
const DEEPSEEK_1M_RE =
  /(?:^|[^a-z0-9])deepseek[-_\s]?(?:v4(?:\.\d+|[-_]\d+)?|flash)(?:$|[^a-z0-9])/i;
const DEEPSEEK_PROVIDER_1M_RE =
  /(?:^|\/)deepseek(?:[-_][a-z0-9.-]+)?\/(?:v4(?:\.\d+|[-_]\d+)?|flash)(?:$|[-_.\s])/i;
const LEGACY_DEEPSEEK_RE =
  /(?:^|[^a-z0-9])deepseek(?:[-_\s][a-z0-9.-]+)?(?:$|[^a-z0-9])/i;
const LEGACY_DEEPSEEK_PROVIDER_RE =
  /(?:^|\/)deepseek(?:[-_][a-z0-9.-]+)?\/(?:v2(?:\.\d+)?|v3(?:\.\d+)?|r1|chat|reasoner|coder)(?:$|[-_.\s])/i;

function unwrapModelTuple(raw?: string): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed.startsWith("[")) return trimmed;
  try {
    const tuple: unknown = JSON.parse(trimmed);
    if (
      Array.isArray(tuple) &&
      tuple.length === 2 &&
      typeof tuple[0] === "string" &&
      typeof tuple[1] === "string"
    ) {
      return tuple[1].trim();
    }
  } catch {
    // Keep opaque model identifiers if they are not JSON provider/model tuples.
  }
  return trimmed;
}

function extractModelSegment(unwrapped: string): string {
  const normalized = unwrapped.replace(/\/+$/, "");
  const slashIdx = normalized.lastIndexOf("/");
  return slashIdx >= 0 ? normalized.slice(slashIdx + 1).trim() : normalized;
}

/**
 * Extracts only an explicit context-window tag (e.g. `[1m]`, `_1m`, `[200k]`, `-128k`)
 * from the model segment or label, ignoring provider prefixes.
 */
export function inferExplicitContextWindow(modelId?: string, modelLabel?: string): number | null {
  const unwrapped = unwrapModelTuple(modelId);
  const label = modelLabel?.trim() ?? "";
  if (!unwrapped && !label) return null;

  const modelKey = `${extractModelSegment(unwrapped)} ${label}`.toLowerCase();
  if (EXPLICIT_1M_RE.test(modelKey)) return 1_000_000;

  const explicitK = modelKey.match(EXPLICIT_K_BRACKET_RE) ?? modelKey.match(EXPLICIT_K_WORD_RE);
  if (explicitK) {
    const parsed = Number(explicitK[1]) * 1_000;
    if (Number.isFinite(parsed) && parsed >= 16_000) return parsed;
  }

  return null;
}

/**
 * Infers a model's context window from its model ID (including DSH JSON tuples,
 * `provider/model` forms, and explicit `[1m]`/`[Nk]` suffixes) and optional label.
 * Returns `null` when no explicit tag or known model family matches.
 */
export function inferModelContextWindow(modelId?: string, modelLabel?: string): number | null {
  const unwrapped = unwrapModelTuple(modelId);
  const label = modelLabel?.trim() ?? "";
  if (!unwrapped && !label) return null;

  const explicit = inferExplicitContextWindow(modelId, modelLabel);
  if (explicit !== null) return explicit;

  const normalizedUnwrapped = unwrapped.replace(/\/+$/, "");
  const segment = extractModelSegment(normalizedUnwrapped);
  const modelKey = `${segment} ${label}`.toLowerCase();

  if (/\bgemini\b/i.test(modelKey)) return 1_000_000;

  // DeepSeek V4 / V4.1 Flash / Pro natively support a 1M context window;
  // older V2 / V3 / R1 / chat / reasoner models are 128K.
  if (DEEPSEEK_1M_RE.test(modelKey) || DEEPSEEK_PROVIDER_1M_RE.test(normalizedUnwrapped)) {
    return 1_000_000;
  }
  if (LEGACY_DEEPSEEK_RE.test(modelKey) || LEGACY_DEEPSEEK_PROVIDER_RE.test(normalizedUnwrapped)) {
    return 128_000;
  }

  if (/\b(?:glm-|qwen|kimi|moonshot)/i.test(modelKey)) return 128_000;
  if (/\b(?:gpt-5|gpt-6)/i.test(modelKey)) return 400_000;
  if (/\bcodex\b|\bo[34](?:$|[-_.\s])/i.test(modelKey)) return 272_000;
  if (/\b(?:claude|opus|sonnet|haiku)\b/i.test(modelKey)) return 200_000;

  return null;
}

/**
 * Resolves a display/budget context window limit for a model + runtime pair,
 * falling back to runtime defaults and finally `DEFAULT_CONTEXT_WINDOW` (200K).
 */
export function getContextLimit(modelId?: string, runtimeType?: string, modelLabel?: string): number {
  const inferred = inferModelContextWindow(modelId, modelLabel);
  if (inferred !== null) return inferred;

  const rt = runtimeType?.trim().toLowerCase() ?? "";
  if (!modelId?.trim() && rt === "dsh") return 128_000;
  if (rt.includes("gemini")) return 1_000_000;
  if (rt.includes("codex")) return 272_000;
  if (rt.includes("claude")) return 200_000;

  return DEFAULT_CONTEXT_WINDOW;
}
