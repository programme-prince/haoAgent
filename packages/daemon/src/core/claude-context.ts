import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ClaudeContextUsage } from "@haoagent/shared";

type Entry = {
  type?: string;
  subtype?: string;
  isSidechain?: boolean;
  sessionId?: string;
  requestedModel?: string;
  message?: { model?: string; usage?: Record<string, number> };
  compactMetadata?: { trigger?: string; postTokens?: number };
};

const initial = (): ClaudeContextUsage => ({ tokens: null, window: null, lastCompaction: null });

function applyEntry(state: ClaudeContextUsage, entry: Entry) {
  if (entry.type === "system" && entry.subtype === "compact_boundary") {
    const post = entry.compactMetadata?.postTokens;
    state.tokens = typeof post === "number" && Number.isSafeInteger(post) && post >= 0 ? post : null;
    state.lastCompaction = { automatic: entry.compactMetadata?.trigger === "auto", tokens: state.tokens };
  } else if (entry.type === "assistant") {
    const usage = entry.message?.usage;
    if (!usage || entry.message?.model === "<synthetic>") return;
    const input = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
    const total = input + (usage.output_tokens ?? 0);
    if (input <= 0 || !Number.isSafeInteger(total) || total <= 0) return;
    state.tokens = total;
    const model = entry.requestedModel || entry.message?.model || "";
    state.window = /\[1m\]$/i.test(model) ? 1_000_000 : null;
  }
}

// Keep only counters and a complete-line offset, never prompt or tool contents.
const snapshots = new Map<string, { offset: number; size: number; mtime: number; ino: number; usage: ClaudeContextUsage }>();

export async function readClaudeContext(cwd: string, sessionId: string, configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude")): Promise<ClaudeContextUsage | null> {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(sessionId)) return null;
  const project = cwd.replace(/[^a-z0-9]/gi, "-");
  const file = path.join(configDir, "projects", project, `${sessionId}.jsonl`);
  try {
    const stat = await fs.promises.stat(file);
    const cached = snapshots.get(file);
    if (cached?.ino === stat.ino && cached.size === stat.size && cached.mtime === stat.mtimeMs) return cached.usage;
    const append = cached && cached.ino === stat.ino && stat.size > cached.size;
    const start = append ? cached.offset : 0;
    const usage = append ? { ...cached.usage } : initial();
    // Only consume newline-terminated records. The writer may be halfway through a UTF-8 line.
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
            const entry: Entry = JSON.parse(line.toString("utf8"));
            if (entry && entry.sessionId === sessionId && !entry.isSidechain) applyEntry(usage, entry);
          } catch { /* Ignore malformed records, preserving the previous measurement. */ }
          offset += line.length + 1;
          from = end + 1;
        }
        if (from < bytes.length) fragments.push(bytes.subarray(from));
      }
    }
    if (snapshots.size >= 64) snapshots.delete(snapshots.keys().next().value!);
    snapshots.set(file, { offset, size: stat.size, mtime: stat.mtimeMs, ino: stat.ino, usage });
    return usage;
  } catch {
    return null;
  }
}
