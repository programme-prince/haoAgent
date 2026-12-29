export const DEFAULT_CONTEXT_WINDOW = 200_000;
const ONE_MILLION_CONTEXT_WINDOW = 1_000_000;

const EXPLICIT_1M_BRACKET_RE = /\[1m\]/i;
const EXPLICIT_1M_RE = /(?:^|[^a-z0-9])1m(?:$|[^a-z0-9])/i;
const EXPLICIT_K_BRACKET_RE = /\[(\d{2,4})k\]/i;
const EXPLICIT_K_WORD_RE = /(?:^|[^a-z0-9])(\d{2,4})k(?:$|[^a-z0-9])/i;
const DEEPSEEK_1M_RE =
  /(?:^|[^a-z0-9])deepseek[-_\s]?(?:v4(?:\.\d+|[-_]\d+)?(?:[-_\s]?flash|[-_\s]?pro)?|flash)(?:$|[^a-z0-9])/i;
const DEEPSEEK_PROVIDER_1M_RE =
  /(?:^|\/)deepseek(?:[-_][a-z0-9.-]+)?\/(?:v4(?:\.\d+|[-_]\d+)?(?:[-_\s]?flash|[-_\s]?pro)?|flash)(?:$|[^a-z0-9])/i;
const LEGACY_DEEPSEEK_RE =
  /(?:^|[^a-z0-9])deepseek(?:[-_\s][a-z0-9.-]+)?(?:$|[^a-z0-9])/i;
const LEGACY_DEEPSEEK_PROVIDER_RE =
  /(?:^|\/)deepseek(?:[-_][a-z0-9.-]+)?\/(?:v2(?:\.\d+)?|v3(?:\.\d+)?|r1|chat|reasoner|coder)(?:$|[^a-z0-9])/i;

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
      const provider = tuple[0].trim();
      const model = tuple[1].trim();
      return provider && model ? `${provider}/${model}` : model;
    }
  } catch {
    // Keep opaque model identifiers if they are not JSON provider/model tuples.
  }
  return trimmed;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(0, end);
}

function extractModelSegment(unwrapped: string): string {
  const normalized = stripTrailingSlashes(unwrapped);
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
  if (EXPLICIT_1M_BRACKET_RE.test(modelKey)) return ONE_MILLION_CONTEXT_WINDOW;
  const bracketK = modelKey.match(EXPLICIT_K_BRACKET_RE);
  if (bracketK) {
    const parsed = Number(bracketK[1]) * 1_000;
    if (Number.isFinite(parsed) && parsed >= 16_000) return parsed;
  }

  if (EXPLICIT_1M_RE.test(modelKey)) return ONE_MILLION_CONTEXT_WINDOW;

  const explicitK = modelKey.match(EXPLICIT_K_WORD_RE);
  if (explicitK) {
    const parsed = Number(explicitK[1]) * 1_000;
    if (Number.isFinite(parsed) && parsed >= 16_000) return parsed;
  }

  return null;
}

function normalizePositiveWindow(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function isDeepSeek1MModel(normalizedUnwrapped: string, modelKey: string): boolean {
  return DEEPSEEK_1M_RE.test(modelKey) || DEEPSEEK_PROVIDER_1M_RE.test(normalizedUnwrapped);
}

function shouldOverrideDefaultWindow(
  window: number,
  modelId?: string,
  modelLabel?: string
): boolean {
  if (window !== DEFAULT_CONTEXT_WINDOW) return false;
  const unwrapped = unwrapModelTuple(modelId);
  const label = modelLabel?.trim() ?? "";
  if (!unwrapped && !label) return false;

  const explicit = inferExplicitContextWindow(modelId, modelLabel);
  if (explicit !== null) return explicit === ONE_MILLION_CONTEXT_WINDOW;

  const normalizedUnwrapped = stripTrailingSlashes(unwrapped);
  const segment = extractModelSegment(normalizedUnwrapped);
  const modelKey = `${segment} ${label}`.toLowerCase();
  return isDeepSeek1MModel(normalizedUnwrapped, modelKey);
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

  const normalizedUnwrapped = stripTrailingSlashes(unwrapped);
  const segment = extractModelSegment(normalizedUnwrapped);
  const modelKey = `${segment} ${label}`.toLowerCase();

  if (/\bgemini\b/i.test(modelKey)) return ONE_MILLION_CONTEXT_WINDOW;

  // DeepSeek V4 / V4.1 Flash / Pro natively support a 1M context window;
  // older V2 / V3 / R1 / chat / reasoner models are 128K.
  if (isDeepSeek1MModel(normalizedUnwrapped, modelKey)) {
    return ONE_MILLION_CONTEXT_WINDOW;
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
 * Reconciles a single declared context window (reported by a runtime or catalog)
 * against known 1M DeepSeek V4 / Flash models and explicit `[1m]` tags.
 * Only overrides the generic 200K default placeholder so intentional custom caps
 * (e.g. 256K / 512K) and explicit `[200k]` / `[128k]` tags remain respected.
 */
export function reconcileContextWindow(
  declaredWindow?: number | null,
  modelId?: string,
  modelLabel?: string
): number | null {
  const valid = normalizePositiveWindow(declaredWindow);
  if (valid === null) return null;
  if (shouldOverrideDefaultWindow(valid, modelId, modelLabel)) {
    return ONE_MILLION_CONTEXT_WINDOW;
  }
  return valid;
}

export interface ResolveContextWindowParams {
  modelId?: string;
  modelLabel?: string;
  runtimeType?: string;
  reportedWindow?: number | null;
  catalogWindow?: number | null;
}

/**
 * Resolves the effective context window from runtime-reported window, catalog window,
 * and model inference. Skips generic 200K defaults when the model is unambiguously
 * a 1M DeepSeek V4/Flash model or explicitly tagged `[1m]`.
 * Returns `null` when no source determines the window.
 */
export function resolveContextWindow(params: ResolveContextWindowParams): number | null {
  const { modelId, modelLabel, reportedWindow, catalogWindow } = params;
  const reported = normalizePositiveWindow(reportedWindow);
  if (reported !== null && !shouldOverrideDefaultWindow(reported, modelId, modelLabel)) {
    return reported;
  }
  const catalog = normalizePositiveWindow(catalogWindow);
  if (catalog !== null && !shouldOverrideDefaultWindow(catalog, modelId, modelLabel)) {
    return catalog;
  }
  return inferModelContextWindow(modelId, modelLabel);
}

/**
 * Resolves a display/budget context window limit from reported, catalog, model inference,
 * and finally runtime defaults / `DEFAULT_CONTEXT_WINDOW` (200K).
 */
export function resolveContextWindowLimit(params: ResolveContextWindowParams): number {
  return (
    resolveContextWindow(params) ??
    getContextLimit(params.modelId, params.runtimeType, params.modelLabel)
  );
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
