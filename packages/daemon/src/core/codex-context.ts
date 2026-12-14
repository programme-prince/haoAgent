import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ClaudeContextUsage } from "@haoagent/shared";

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
    info?: {
      last_token_usage?: CodexTokenBlock;
      model_context_window?: number;
    } | null;
  };
};

interface CachedCodexSnapshot {
  offset: number;
  size: number;
  mtime: number;
  ino: number;
  matched: boolean;
  awaitingPostCompaction: boolean;
  usage: ClaudeContextUsage;
}

const initial = (): ClaudeContextUsage => ({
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

function applyEntry(state: CachedCodexSnapshot, entry: CodexEntry, sessionId: string) {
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

  if (entry.type === "event_msg" && entry.payload?.type === "token_count") {
    const info = entry.payload?.info;
    if (!info || typeof info !== "object") return;

    const win = positiveSafeInt(info.model_context_window);
    if (win !== null) state.usage.window = win;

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

const filePathCache = new Map<string, string>();
const snapshots = new Map<string, CachedCodexSnapshot>();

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
): Promise<ClaudeContextUsage | null> {
  if (!UUID_RE.test(sessionId)) return null;
  const file = await resolveCodexSessionFile(sessionId, codexHome, [createdAt, lastActiveAt]);
  if (!file) return null;

  try {
    const stat = await fs.promises.stat(file);
    const cached = snapshots.get(file);
    if (cached?.ino === stat.ino && cached.size === stat.size && cached.mtime === stat.mtimeMs) {
      return cached.usage.tokens !== null || cached.usage.lastCompaction ? cached.usage : null;
    }

    const append = Boolean(cached && cached.ino === stat.ino && stat.size > cached.size);
    const start = append && cached ? cached.offset : 0;
    const nextState: CachedCodexSnapshot = append && cached
      ? {
          offset: cached.offset,
          size: stat.size,
          mtime: stat.mtimeMs,
          ino: stat.ino,
          matched: cached.matched,
          awaitingPostCompaction: cached.awaitingPostCompaction,
          usage: {
            tokens: cached.usage.tokens,
            window: cached.usage.window,
            lastCompaction: cached.usage.lastCompaction ? { ...cached.usage.lastCompaction } : null,
          },
        }
      : {
          offset: 0,
          size: stat.size,
          mtime: stat.mtimeMs,
          ino: stat.ino,
          matched: true,
          awaitingPostCompaction: false,
          usage: initial(),
        };

    let offset = start;
    if (start < stat.size) {
      const stream = fs.createReadStream(file, { start, end: stat.size - 1 });
      let fragments: Buffer[] = [];
      for await (const chunk of stream) {
        const bytes: Buffer = chunk;
        let from = 0;
        let end: number;
        while ((end = bytes.indexOf(10, from)) !== -1) {
          const tail = bytes.subarray(from, end);
          const line = fragments.length ? Buffer.concat([...fragments, tail]) : tail;
          fragments = [];
          try {
            const entry: CodexEntry = JSON.parse(line.toString("utf8"));
            if (entry && typeof entry === "object") applyEntry(nextState, entry, sessionId);
          } catch {
            // Ignore malformed/incomplete lines, preserving prior state.
          }
          offset += line.length + 1;
          from = end + 1;
        }
        if (from < bytes.length) fragments.push(bytes.subarray(from));
      }
    }

    nextState.offset = offset;
    if (snapshots.size >= 64) snapshots.delete(snapshots.keys().next().value!);
    snapshots.set(file, nextState);
    return nextState.usage.tokens !== null || nextState.usage.lastCompaction
      ? nextState.usage
      : null;
  } catch {
    return null;
  }
}
