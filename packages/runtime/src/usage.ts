import type { RuntimeEvent, TokenUsage } from "@haoagent/shared";

export function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function costAmount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

type Source = "claude" | "codex" | "pi" | "opencode" | "acp" | "dsh" | "generic";
export function tokenUsage(
  source: Source,
  raw: unknown,
  model?: unknown,
  explicitCostUsd?: unknown
): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") return;
  const u = raw as Record<string, unknown>;
  const cache = u.cache as Record<string, unknown> | undefined;
  const deepSeekPrompt = source === "dsh" ? count(u.prompt_tokens) : undefined;
  const deepSeekCacheHit = source === "dsh" ? count(u.prompt_cache_hit_tokens) : undefined;
  const deepSeekCacheMiss = source === "dsh" ? count(u.prompt_cache_miss_tokens) : undefined;
  const input = deepSeekPrompt ?? count(u.inputTokens ?? u.input_tokens ?? u.input ?? u.prompt_tokens)
    ?? (deepSeekCacheHit !== undefined ? deepSeekCacheMiss : undefined);
  const rawOutput = count(u.outputTokens ?? u.output_tokens ?? u.output ?? u.completion_tokens);
  if (input === undefined || rawOutput === undefined) return;
  // OpenCode reports reasoning tokens separately from output; codex and Claude already fold them in.
  const output = rawOutput + (source === "opencode" ? count(u.reasoning) ?? 0 : 0);
  const cached = deepSeekCacheHit ?? count(u.cachedInputTokens ?? u.cached_input_tokens ?? u.cacheReadInputTokens ?? u.cache_read_input_tokens ?? u.cacheRead
    ?? u.cachedReadTokens ?? u.cacheReadTokens ?? cache?.read) ?? null;
  const rawWrite = count(u.cacheCreationInputTokens ?? u.cache_creation_input_tokens ?? u.cacheWrite
    ?? u.cachedWriteTokens ?? u.cacheWriteTokens ?? cache?.write);
  const write = rawWrite ?? 0;
  // DeepSeek's prompt_tokens includes cache hits. ACP's inputTokens counts uncached input.
  const inputIncludesCache = deepSeekPrompt !== undefined || source === "codex" || source === "generic";
  const fullInput = inputIncludesCache ? input : input + (cached ?? 0) + write;
  if (!Number.isSafeInteger(fullInput + output) || fullInput + output === 0 || (cached ?? 0) > fullInput) return;
  const costUsd = costAmount(explicitCostUsd ?? u.costUSD ?? u.cost_usd ?? u.total_cost_usd ?? u.cost);
  return {
    input: fullInput,
    output,
    cached,
    ...(rawWrite !== undefined ? { cacheWrite: rawWrite } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    model: typeof model === "string" ? model : undefined,
  };
}

function isClaudeFamilyModel(model: unknown): boolean {
  if (typeof model !== "string") return false;
  const s = model.trim().toLowerCase();
  if (!s) return false;
  const bare = s.includes("/") ? s.slice(s.lastIndexOf("/") + 1) : s;
  return bare.startsWith("claude-");
}

export interface ClaudeLiveUsageState {
  /** Anthropic message id of the request currently streaming; keys its usage updates. */
  messageId?: string;
  /** Model reported by the last `message_start`, reused by its `message_delta`. */
  model?: string;
  /** Fallback counter for frames that arrive without a message id. */
  seq: number;
}

/**
 * Reads provisional per-request usage from a streaming `message_start` / `message_delta` frame.
 * `message_delta` repeats the request's cumulative counters, so every frame for one request
 * shares a key and the host can upsert it. The turn-end roll-up stays authoritative.
 */
export function claudeStreamUsage(
  event: Record<string, unknown> | undefined,
  state: ClaudeLiveUsageState
): RuntimeEvent | undefined {
  if (!event) return;
  if (event.type === "message_start") {
    const message = event.message as { id?: unknown; model?: unknown; usage?: unknown } | undefined;
    if (typeof message?.id === "string" && message.id) state.messageId = message.id;
    else state.messageId = `seq:${state.seq++}`;
    state.model = typeof message?.model === "string" ? message.model : undefined;
    const usage = tokenUsage("claude", message?.usage, state.model);
    return usage ? { type: "usage", usage, key: state.messageId, live: true } : undefined;
  }
  if (event.type === "message_delta") {
    if (!state.messageId) return;
    const usage = tokenUsage("claude", event.usage, state.model);
    return usage ? { type: "usage", usage, key: state.messageId, live: true } : undefined;
  }
}

export function claudeUsage(result: Record<string, unknown>): RuntimeEvent[] {
  const models = Object.entries(result.modelUsage ?? {});
  const records: RuntimeEvent[] = [];
  for (const [model, raw] of models) {
    // Claude Code CLI falls back to Claude Opus pricing when routing to non-Claude models
    // (e.g. DeepSeek/GLM/Kimi via Anthropic-compatible endpoints). Only trust its costUSD for Claude models.
    const safeRaw =
      !isClaudeFamilyModel(model) && raw && typeof raw === "object"
        ? { ...(raw as Record<string, unknown>), costUSD: undefined, cost_usd: undefined, total_cost_usd: undefined, cost: undefined }
        : raw;
    const usage = tokenUsage("claude", safeRaw, model);
    if (usage) records.push({ type: "usage", usage, key: model, aggregated: true });
  }
  if (!records.length) {
    const trustedCost = isClaudeFamilyModel(result.model) ? result.total_cost_usd : undefined;
    const usage = tokenUsage("claude", result.usage, result.model, trustedCost);
    if (usage) records.push({ type: "usage", usage, aggregated: true });
  }
  return records;
}
