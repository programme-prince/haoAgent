import type { RuntimeEvent, TokenUsage } from "@haoagent/shared";

export function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function costAmount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

type Source = "claude" | "codex" | "pi" | "opencode" | "acp" | "generic";
export function tokenUsage(
  source: Source,
  raw: unknown,
  model?: unknown,
  explicitCostUsd?: unknown
): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") return;
  const u = raw as Record<string, unknown>;
  const cache = u.cache as Record<string, unknown> | undefined;
  const input = count(u.inputTokens ?? u.input_tokens ?? u.input ?? u.prompt_tokens);
  const rawOutput = count(u.outputTokens ?? u.output_tokens ?? u.output ?? u.completion_tokens);
  if (input === undefined || rawOutput === undefined) return;
  // OpenCode reports reasoning tokens separately from output; codex and Claude already fold them in.
  const output = rawOutput + (source === "opencode" ? count(u.reasoning) ?? 0 : 0);
  const cached = count(u.cachedInputTokens ?? u.cacheReadInputTokens ?? u.cache_read_input_tokens ?? u.cacheRead
    ?? u.cachedReadTokens ?? u.cacheReadTokens ?? cache?.read) ?? null;
  const rawWrite = count(u.cacheCreationInputTokens ?? u.cache_creation_input_tokens ?? u.cacheWrite
    ?? u.cachedWriteTokens ?? u.cacheWriteTokens ?? cache?.write);
  const write = rawWrite ?? 0;
  // ACP and CLI usage reports input without cache, so cached reads and writes must be added back.
  const fullInput = source === "codex" || source === "generic" ? input : input + (cached ?? 0) + write;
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
    if (usage) records.push({ type: "usage", usage, key: model });
  }
  if (!records.length) {
    const trustedCost = isClaudeFamilyModel(result.model) ? result.total_cost_usd : undefined;
    const usage = tokenUsage("claude", result.usage, result.model, trustedCost);
    if (usage) records.push({ type: "usage", usage });
  }
  return records;
}
