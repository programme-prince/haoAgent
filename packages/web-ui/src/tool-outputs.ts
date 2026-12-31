import type {
  ToolCallSnapshot,
  ToolOutputSnapshot,
  ToolOutputStatus,
  WsServerEnvelope,
} from "@haoagent/shared";
import { tr } from "./i18n/tr.js";

export const CLIENT_OUTPUT_MAX_CHARS = 64 * 1024;
export const CLIENT_OPEN_OUTPUT_MAX_CHARS = 256 * 1024;
export const CLIENT_TOOL_OUTPUT_LRU_LIMIT = 32;
const INLINE_PREVIEW_MAX_CHARS = 4000;
const INLINE_PREVIEW_MAX_LINES = 40;
const INLINE_PREVIEW_CACHE_LIMIT = 128;

export interface ToolOutputEntry extends ToolOutputSnapshot {
  key: string;
  /** Preview fallback from ToolCallSnapshot.resultPreview when live output is unavailable. */
  fallbackPreview?: string;
}

export function makeToolOutputKey(messageId: string, callId: string): string {
  return `${messageId}:${callId}`;
}

export function extractCommandFromToolCall(tc: ToolCallSnapshot): string {
  const args = tc.args ?? {};
  for (const key of ["command", "cmd", "CommandLine"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

export function isCommandToolSnapshot(tc: ToolCallSnapshot): boolean {
  const rawName = (tc.toolName || "").trim();
  const shortName = rawName.replace(/^mcp__[^_]+__/, "").replace(/^mcp__.*__/, "");
  const lower = shortName.toLowerCase();
  const itemType = typeof tc.args?.type === "string" ? tc.args.type.toLowerCase() : "";
  return (
    Boolean(tc.supportsLiveOutput) ||
    lower === "commandexecution" ||
    lower === "bash" ||
    lower === "powershell" ||
    lower === "shell" ||
    lower === "run_command" ||
    itemType === "commandexecution"
  );
}

export function unwrapCommandLabel(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let inner = trimmed;
  const psMatch = trimmed.match(
    /^["']?(?:[A-Za-z]:\\[^"']*\\)?(?:powershell|pwsh)(?:\.exe)?["']?\s+(?:-[A-Za-z]+\s+)*-(?:Command|EncodedCommand|c)\s+([\s\S]+)$/i
  );
  if (psMatch) {
    inner = psMatch[1].trim();
  } else {
    const cmdMatch = trimmed.match(
      /^["']?(?:[A-Za-z]:\\[^"']*\\)?cmd(?:\.exe)?["']?\s+\/[cCkK]\s+([\s\S]+)$/i
    );
    if (cmdMatch) {
      inner = cmdMatch[1].trim();
    } else {
      const shMatch = trimmed.match(
        /^["']?(?:\/[\w./-]*\/)?(?:bash|zsh|sh)["']?\s+-[a-z]*c\s+([\s\S]+)$/i
      );
      if (shMatch) inner = shMatch[1].trim();
    }
  }
  if (
    inner.length >= 2 &&
    ((inner.startsWith('"') && inner.endsWith('"')) ||
      (inner.startsWith("'") && inner.endsWith("'")))
  ) {
    inner = inner.slice(1, -1).trim();
  }
  return inner.replace(/\s+/g, " ");
}

export function shortCommandTitle(command: string, fallback?: string): string {
  const clean = unwrapCommandLabel(command) || command.replace(/\s+/g, " ").trim();
  if (!clean) return fallback ?? tr("inspector:toolOutputsLib.commandOutput");
  return clean.length > 26 ? `${clean.slice(0, 26)}…` : clean;
}

/**
 * Strips ANSI escape codes and resolves carriage-return (`\r`) progress bar overwrites
 * so compact inline chat previews remain readable without raw control sequences.
 */
export function stripAnsiForPreview(raw: string): string {
  const noAnsi = raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\r\n/g, "\n");
  return noAnsi
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const parts = line.split("\r");
      let resolved = "";
      for (const part of parts) {
        if (part.length > 0) resolved = part;
      }
      return resolved;
    })
    .join("\n");
}

export function formatInlineOutputPreview(raw: string): { text: string; clipped: boolean } {
  const cleaned = stripAnsiForPreview(raw);
  if (!cleaned) return { text: "", clipped: false };
  const lines = cleaned.split("\n");
  let clipped = false;
  let subset = lines;
  if (lines.length > INLINE_PREVIEW_MAX_LINES) {
    subset = lines.slice(-INLINE_PREVIEW_MAX_LINES);
    clipped = true;
  }
  let text = subset.join("\n");
  if (text.length > INLINE_PREVIEW_MAX_CHARS) {
    text = text.slice(-INLINE_PREVIEW_MAX_CHARS);
    clipped = true;
  }
  return { text, clipped };
}

interface CachedInlinePreview {
  length: number;
  seq: number;
  output: string;
  preview: { text: string; clipped: boolean };
}

const inlinePreviewCache = new Map<string, CachedInlinePreview>();

/**
 * Memoized wrapper around `formatInlineOutputPreview` keyed by entry key and
 * invalidated only when `(output.length, seq, output)` changes.
 */
export function getCachedInlineOutputPreview(entry: {
  key: string;
  output: string;
  seq: number;
}): { text: string; clipped: boolean } {
  const cached = inlinePreviewCache.get(entry.key);
  if (
    cached &&
    cached.length === entry.output.length &&
    cached.seq === entry.seq &&
    cached.output === entry.output
  ) {
    inlinePreviewCache.delete(entry.key);
    inlinePreviewCache.set(entry.key, cached);
    return cached.preview;
  }
  const preview = formatInlineOutputPreview(entry.output);
  inlinePreviewCache.set(entry.key, {
    length: entry.output.length,
    seq: entry.seq,
    output: entry.output,
    preview,
  });
  if (inlinePreviewCache.size > INLINE_PREVIEW_CACHE_LIMIT) {
    const oldestKey = inlinePreviewCache.keys().next().value;
    if (oldestKey !== undefined) inlinePreviewCache.delete(oldestKey);
  }
  return preview;
}

export function clearInlineOutputPreviewCache(key?: string): void {
  if (key === undefined) {
    inlinePreviewCache.clear();
  } else {
    inlinePreviewCache.delete(key);
  }
}

export function formatByteCount(chars: number): string {
  if (chars < 1024) return tr("inspector:toolOutputsLib.chars", { count: chars });
  if (chars < 1024 * 1024) return `${(chars / 1024).toFixed(1)} KB`;
  return `${(chars / (1024 * 1024)).toFixed(2)} MB`;
}

export function createEntryFromToolCall(params: {
  channelId: string;
  messageId: string;
  traceId: string;
  botId: string;
  toolCall: ToolCallSnapshot;
  timestamp?: string;
}): ToolOutputEntry {
  const key = makeToolOutputKey(params.messageId, params.toolCall.callId);
  const now = params.timestamp || new Date().toISOString();
  const status: ToolOutputStatus =
    params.toolCall.status === "error"
      ? "error"
      : params.toolCall.status === "completed"
        ? "completed"
        : "running";
  return {
    key,
    channelId: params.channelId,
    messageId: params.messageId,
    traceId: params.traceId,
    botId: params.botId,
    callId: params.toolCall.callId,
    toolName: params.toolCall.toolName,
    command: extractCommandFromToolCall(params.toolCall),
    cwd: typeof params.toolCall.args?.cwd === "string" ? params.toolCall.args.cwd : undefined,
    status,
    exitCode: params.toolCall.exitCode,
    output: "",
    droppedChars: 0,
    totalChars: 0,
    seq: 0,
    live: Boolean(params.toolCall.supportsLiveOutput),
    startedAt: now,
    updatedAt: now,
    ...(status !== "running" ? { finishedAt: now } : {}),
    ...(params.toolCall.resultPreview ? { fallbackPreview: params.toolCall.resultPreview } : {}),
  };
}

export function reduceToolOutputEnvelope(
  prev: Record<string, ToolOutputEntry>,
  env: WsServerEnvelope,
  options?: { openKeys?: ReadonlySet<string> }
): Record<string, ToolOutputEntry> {
  const ev = env.event;

  if (ev.type === "message.tool_output") {
    const key = makeToolOutputKey(ev.messageId, ev.callId);
    const existing = prev[key];
    if (existing && ev.seq <= existing.seq) return prev;
    const maxChars = options?.openKeys?.has(key)
      ? CLIENT_OPEN_OUTPUT_MAX_CHARS
      : CLIENT_OUTPUT_MAX_CHARS;
    let nextOutput = (existing?.output ?? "") + ev.delta;
    let nextDropped = ev.droppedChars;
    if (nextOutput.length > maxChars) {
      const overflow = nextOutput.length - maxChars;
      nextOutput = nextOutput.slice(overflow);
      nextDropped = Math.max(nextDropped, (existing?.droppedChars ?? 0) + overflow);
    }
    const updated: ToolOutputEntry = {
      key,
      channelId: existing?.channelId || env.channelId,
      messageId: ev.messageId,
      traceId: existing?.traceId || env.traceId,
      botId: ev.botId || existing?.botId || "",
      callId: ev.callId,
      toolName: existing?.toolName || "commandExecution",
      command: existing?.command || "",
      cwd: existing?.cwd,
      status: existing?.status ?? "running",
      exitCode: existing?.exitCode,
      output: nextOutput,
      droppedChars: nextDropped,
      totalChars: Math.max(ev.totalChars, (existing?.totalChars ?? 0) + ev.delta.length),
      seq: ev.seq,
      live: true,
      startedAt: existing?.startedAt || env.timestamp,
      updatedAt: env.timestamp,
      finishedAt: existing?.finishedAt,
      fallbackPreview: existing?.fallbackPreview,
    };
    return { ...prev, [key]: updated };
  }

  if (ev.type === "message.tool") {
    const key = makeToolOutputKey(ev.messageId, ev.toolCall.callId);
    const existing = prev[key];
    if (!existing && !isCommandToolSnapshot(ev.toolCall)) return prev;
    const status: ToolOutputStatus =
      ev.toolCall.status === "error"
        ? "error"
        : ev.toolCall.status === "completed"
          ? "completed"
          : "running";
    const command = extractCommandFromToolCall(ev.toolCall) || existing?.command || "";
    const cwd =
      typeof ev.toolCall.args?.cwd === "string"
        ? ev.toolCall.args.cwd
        : existing?.cwd;
    const updated: ToolOutputEntry = {
      key,
      channelId: existing?.channelId || env.channelId,
      messageId: ev.messageId,
      traceId: existing?.traceId || env.traceId,
      botId: ev.botId || existing?.botId || "",
      callId: ev.toolCall.callId,
      toolName: ev.toolCall.toolName || existing?.toolName || "commandExecution",
      command,
      cwd,
      status,
      exitCode: ev.toolCall.exitCode !== undefined ? ev.toolCall.exitCode : existing?.exitCode,
      output: existing?.output ?? "",
      droppedChars: existing?.droppedChars ?? 0,
      totalChars: existing?.totalChars ?? 0,
      seq: existing?.seq ?? 0,
      live: Boolean(existing?.live || ev.toolCall.supportsLiveOutput),
      startedAt: existing?.startedAt || env.timestamp,
      updatedAt: env.timestamp,
      finishedAt: status !== "running" ? existing?.finishedAt || env.timestamp : undefined,
      fallbackPreview: ev.toolCall.resultPreview ?? existing?.fallbackPreview,
    };
    return { ...prev, [key]: updated };
  }

  if (ev.type === "message.done") {
    const prefix = `${ev.messageId}:`;
    let changed = false;
    const next: Record<string, ToolOutputEntry> = { ...prev };
    const settledStatus: ToolOutputStatus =
      ev.status === "cancelled" ? "cancelled" : ev.status === "error" ? "error" : "completed";
    for (const [key, entry] of Object.entries(prev)) {
      if (!key.startsWith(prefix)) continue;
      const shouldCancelSettledError =
        settledStatus === "cancelled" &&
        entry.status === "error" &&
        entry.exitCode === undefined;
      if (entry.status !== "running" && !shouldCancelSettledError) continue;
      changed = true;
      next[key] = {
        ...entry,
        status: settledStatus,
        updatedAt: ev.finishedAt || env.timestamp,
        finishedAt: ev.finishedAt || env.timestamp,
      };
    }
    return changed ? next : prev;
  }

  return prev;
}

export function mergeToolOutputSnapshots(
  prev: Record<string, ToolOutputEntry>,
  snapshots: ToolOutputSnapshot[],
  options?: { maxChars?: number }
): Record<string, ToolOutputEntry> {
  if (snapshots.length === 0) return prev;
  const maxChars = options?.maxChars ?? CLIENT_OUTPUT_MAX_CHARS;
  const clampOutput = (output: string, droppedChars: number): { output: string; droppedChars: number } => {
    if (!Number.isFinite(maxChars) || output.length <= maxChars) {
      return { output, droppedChars };
    }
    const overflow = output.length - maxChars;
    return {
      output: output.slice(overflow),
      droppedChars: droppedChars + overflow,
    };
  };
  let changed = false;
  const next: Record<string, ToolOutputEntry> = { ...prev };
  for (const snap of snapshots) {
    const key = makeToolOutputKey(snap.messageId, snap.callId);
    const existing = next[key];
    if (!existing) {
      changed = true;
      const clamped = clampOutput(snap.output, snap.droppedChars);
      next[key] = { ...snap, ...clamped, key };
      continue;
    }
    const useServerOutput = snap.seq > existing.seq || (snap.seq === existing.seq && snap.output.length > existing.output.length);
    const preferCancelled = snap.status === "cancelled" && existing.status === "error" && existing.exitCode === undefined;
    const statusChanged = (existing.status !== snap.status && existing.status === "running") || preferCancelled;
    const metaChanged =
      (!existing.command && Boolean(snap.command)) ||
      (existing.exitCode === undefined && snap.exitCode !== undefined) ||
      (!existing.live && snap.live);
    if (!useServerOutput && !statusChanged && !metaChanged) continue;
    changed = true;
    const clamped = useServerOutput ? clampOutput(snap.output, snap.droppedChars) : null;
    next[key] = {
      ...existing,
      command: snap.command || existing.command,
      cwd: snap.cwd ?? existing.cwd,
      status: existing.status === "running" || preferCancelled ? snap.status : existing.status,
      exitCode: snap.exitCode !== undefined ? snap.exitCode : existing.exitCode,
      live: Boolean(existing.live || snap.live),
      finishedAt: snap.finishedAt ?? existing.finishedAt,
      ...(clamped
        ? {
            output: clamped.output,
            droppedChars: clamped.droppedChars,
            totalChars: snap.totalChars,
            seq: snap.seq,
            updatedAt: snap.updatedAt,
          }
        : {}),
    };
  }
  return changed ? next : prev;
}
