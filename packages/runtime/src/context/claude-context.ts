import os from "node:os";
import path from "node:path";
import {
  inferExplicitContextWindow,
  inferModelContextWindow,
  type RuntimeContextUsage,
} from "@haoagent/shared";
import { IncrementalJsonlReader } from "../shared/jsonl-tail.js";

type ClaudeEntry = {
  type?: string;
  subtype?: string;
  isSidechain?: boolean;
  sessionId?: string;
  requestedModel?: string;
  message?: { model?: string; usage?: Record<string, number> };
  compactMetadata?: { trigger?: string; postTokens?: number };
};

const initial = (): RuntimeContextUsage => ({ tokens: null, window: null, lastCompaction: null });

function applyEntry(state: RuntimeContextUsage, entry: ClaudeEntry) {
  if (entry.type === "system" && entry.subtype === "compact_boundary") {
    const post = entry.compactMetadata?.postTokens;
    state.tokens = typeof post === "number" && Number.isSafeInteger(post) && post >= 0 ? post : null;
    state.lastCompaction = { automatic: entry.compactMetadata?.trigger === "auto", tokens: state.tokens };
  } else if (entry.type === "assistant") {
    const usage = entry.message?.usage;
    if (!usage || entry.message?.model === "<synthetic>") return;
    const input =
      (usage.input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0);
    const total = input + (usage.output_tokens ?? 0);
    if (input <= 0 || !Number.isSafeInteger(total) || total <= 0) return;
    state.tokens = total;
    state.window =
      inferExplicitContextWindow(entry.requestedModel) ??
      inferModelContextWindow(entry.message?.model) ??
      inferModelContextWindow(entry.requestedModel);
  }
}

export function parseClaudeContext(entries: readonly unknown[], sessionId: string): RuntimeContextUsage | null {
  const state = initial();
  for (const raw of entries) {
    const entry = raw as ClaudeEntry;
    if (entry?.sessionId === sessionId && !entry.isSidechain) applyEntry(state, entry);
  }
  return state.tokens !== null || state.lastCompaction ? state : null;
}

const reader = new IncrementalJsonlReader<RuntimeContextUsage, string>({
  createInitial: initial,
  cloneState: (u) => ({
    tokens: u.tokens,
    window: u.window,
    lastCompaction: u.lastCompaction ? { ...u.lastCompaction } : null,
  }),
  applyEntry: (state, raw, sessionId) => {
    const entry = raw as ClaudeEntry;
    if (entry.sessionId === sessionId && !entry.isSidechain) {
      applyEntry(state, entry);
    }
  },
});

export async function readClaudeContext(
  cwd: string,
  sessionId: string,
  configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude")
): Promise<RuntimeContextUsage | null> {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(sessionId)) return null;
  const project = cwd.replace(/[^a-z0-9]/gi, "-");
  const file = path.join(configDir, "projects", project, `${sessionId}.jsonl`);
  return reader.read(file, sessionId);
}
