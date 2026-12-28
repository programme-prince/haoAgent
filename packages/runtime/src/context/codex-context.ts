import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reconcileContextWindow, type RuntimeContextUsage } from "@haoagent/shared";
import { IncrementalJsonlReader } from "../shared/jsonl-tail.js";

const UUID_RE = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

type CodexTokenBlock = {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
};

type CodexEntry = {
  type?: string;
  payload?: {
    type?: string;
    id?: string;
    session_id?: string;
    model?: string;
    info?: {
      last_token_usage?: CodexTokenBlock;
      model_context_window?: number;
    } | null;
  };
};

interface CodexParseState {
  matched: boolean;
  awaitingPostCompaction: boolean;
  model: string | null;
  rawWindow: number | null;
  usage: RuntimeContextUsage;
}

const initialUsage = (): RuntimeContextUsage => ({
  tokens: null,
  window: null,
  lastCompaction: null,
});

function positiveSafeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

function nonNegativeSafeInt(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

function extractLastTokens(block?: CodexTokenBlock): number | null {
  if (!block || typeof block !== "object") return null;
  // Post-compaction Codex token_count entries can report input_tokens=0, output_tokens=0, total_tokens=N.
  const total = positiveSafeInt(block.total_tokens);
  if (total !== null) return total;
  const sum = nonNegativeSafeInt(block.input_tokens) + nonNegativeSafeInt(block.output_tokens);
  return positiveSafeInt(sum);
}

function applyEntry(state: CodexParseState, entry: CodexEntry, sessionId: string) {
  if (entry.type === "session_meta") {
    const metaId = entry.payload?.id || entry.payload?.session_id;
    if (metaId) state.matched = metaId.toLowerCase() === sessionId.toLowerCase();
    return;
  }
  if (!state.matched) return;

  if (
    entry.type === "compacted" ||
    (entry.type === "event_msg" && entry.payload?.type === "context_compacted")
  ) {
    state.usage.tokens = null;
    state.usage.lastCompaction = { automatic: true, tokens: null };
    state.awaitingPostCompaction = true;
    return;
  }

  if (entry.type === "turn_context") {
    const model = typeof entry.payload?.model === "string" ? entry.payload.model.trim() : "";
    if (model) {
      state.model = model;
      if (state.rawWindow !== null) {
        state.usage.window = reconcileContextWindow(state.rawWindow, state.model);
      }
    }
    return;
  }

  if (entry.type === "event_msg" && entry.payload?.type === "token_count") {
    const info = entry.payload?.info;
    if (!info || typeof info !== "object") return;

    const win = positiveSafeInt(info.model_context_window);
    if (win !== null) {
      state.rawWindow = win;
      state.usage.window = reconcileContextWindow(win, state.model ?? undefined);
    }

    const tokens = extractLastTokens(info.last_token_usage);
    if (tokens !== null) {
      state.usage.tokens = tokens;
      if (state.awaitingPostCompaction) {
        state.usage.lastCompaction = {
          automatic: state.usage.lastCompaction?.automatic ?? true,
          tokens,
        };
        state.awaitingPostCompaction = false;
      }
    }
  }
}

export function parseCodexContext(entries: readonly unknown[], sessionId: string): RuntimeContextUsage | null {
  const state: CodexParseState = {
    matched: true,
    awaitingPostCompaction: false,
    model: null,
    rawWindow: null,
    usage: initialUsage(),
  };
  for (const raw of entries) {
    if (raw && typeof raw === "object") applyEntry(state, raw as CodexEntry, sessionId);
  }
  return state.usage.tokens !== null || state.usage.lastCompaction ? state.usage : null;
}

const filePathCache = new Map<string, string>();
const reader = new IncrementalJsonlReader<CodexParseState, string>({
  createInitial: () => ({
    matched: true,
    awaitingPostCompaction: false,
    model: null,
    rawWindow: null,
    usage: initialUsage(),
  }),
  cloneState: (s) => ({
    matched: s.matched,
    awaitingPostCompaction: s.awaitingPostCompaction,
    model: s.model,
    rawWindow: s.rawWindow,
    usage: {
      tokens: s.usage.tokens,
      window: s.usage.window,
      lastCompaction: s.usage.lastCompaction ? { ...s.usage.lastCompaction } : null,
    },
  }),
  applyEntry: (state, raw, sessionId) => {
    applyEntry(state, raw as CodexEntry, sessionId);
  },
});

async function resolveCodexSessionFile(
  sessionId: string,
  codexHome: string,
  anchors: Array<string | undefined>
): Promise<string | null> {
  const cacheKey = `${codexHome}\0${sessionId.toLowerCase()}`;
  const cachedPath = filePathCache.get(cacheKey);
  if (cachedPath) {
    try {
      await fs.promises.stat(cachedPath);
      return cachedPath;
    } catch {
      filePathCache.delete(cacheKey);
    }
  }

  const suffix = `-${sessionId.toLowerCase()}.jsonl`;
  const visitedDirs = new Set<string>();
  const timestamps: number[] = [];
  for (const raw of anchors) {
    if (!raw) continue;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) timestamps.push(ms);
  }
  timestamps.push(Date.now());

  for (const baseMs of timestamps) {
    for (const offset of [0, -1, 1]) {
      const date = new Date(baseMs + offset * 86_400_000).toISOString().slice(0, 10);
      const dir = path.join(codexHome, "sessions", ...date.split("-"));
      if (visitedDirs.has(dir)) continue;
      visitedDirs.add(dir);
      try {
        const entries = await fs.promises.readdir(dir);
        const match = entries.find((name) => name.toLowerCase().endsWith(suffix));
        if (match) {
          const full = path.join(dir, match);
          if (filePathCache.size >= 64) filePathCache.delete(filePathCache.keys().next().value!);
          filePathCache.set(cacheKey, full);
          return full;
        }
      } catch {
        // Directory for this date does not exist.
      }
    }
  }
  return null;
}

/**
 * Reads live context window usage & compaction state for a Codex session
 * incrementally from Codex's local session JSONL rollout log.
 */
export async function readCodexContext(
  sessionId: string,
  createdAt?: string,
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
  lastActiveAt?: string
): Promise<RuntimeContextUsage | null> {
  if (!UUID_RE.test(sessionId)) return null;
  const file = await resolveCodexSessionFile(sessionId, codexHome, [createdAt, lastActiveAt]);
  if (!file) return null;

  const state = await reader.read(file, sessionId);
  if (!state) return null;
  return state.usage.tokens !== null || state.usage.lastCompaction ? state.usage : null;
}
