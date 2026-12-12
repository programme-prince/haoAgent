import type { RuntimeEvent, TokenUsage } from "@haoagent/shared";

export function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

type Source = "claude" | "codex" | "pi" | "opencode" | "acp" | "generic";
export function tokenUsage(source: Source, raw: unknown, model?: unknown): TokenUsage | undefined {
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
  const write = count(u.cacheCreationInputTokens ?? u.cache_creation_input_tokens ?? u.cacheWrite
    ?? u.cachedWriteTokens ?? u.cacheWriteTokens ?? cache?.write) ?? 0;
  // ACP and CLI usage reports input without cache, so cached reads and writes must be added back.
  const fullInput = source === "codex" || source === "generic" ? input : input + (cached ?? 0) + write;
  if (!Number.isSafeInteger(fullInput + output) || fullInput + output === 0 || (cached ?? 0) > fullInput) return;
  return { input: fullInput, output, cached, model: typeof model === "string" ? model : undefined };
}

export function claudeUsage(result: Record<string, unknown>): RuntimeEvent[] {
  const models = Object.entries(result.modelUsage ?? {});
  const records: RuntimeEvent[] = [];
  for (const [model, raw] of models) {
    const usage = tokenUsage("claude", raw, model);
    if (usage) records.push({ type: "usage", usage, key: model });
  }
  if (!records.length) {
    const usage = tokenUsage("claude", result.usage, result.model);
    if (usage) records.push({ type: "usage", usage });
  }
  return records;
}
