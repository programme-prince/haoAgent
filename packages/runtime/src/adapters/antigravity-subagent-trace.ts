import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAgentHome } from "@haoagent/shared";
import { IncrementalJsonlReader } from "../shared/jsonl-tail.js";

export interface AntigravitySubagentStep {
  stepIndex?: number;
  toolName: string;
  summary?: string;
  status: "running" | "completed" | "error";
  durationMs?: number;
  thinking?: string;
}

export interface AntigravitySubagentTrace {
  available: boolean;
  reason?:
    | "invalid_conversation_id"
    | "path_out_of_bounds"
    | "transcript_not_found"
    | "read_error";
  conversationId: string;
  status: "running" | "completed" | "error" | "unknown";
  model?: string;
  steps: AntigravitySubagentStep[];
  thinkingSummary?: string;
  finalMessage?: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
  };
  updatedAt?: string;
  stepCount: number;
}

interface InternalTraceState {
  model?: string;
  steps: AntigravitySubagentStep[];
  pendingStepIndexes: number[];
  thinkingSummary?: string;
  lastFinalPlannerContent?: string;
  lastAnyPlannerContent?: string;
  lastSendMessage?: string;
  lastCompletedToolName?: string;
  lastType?: string;
  lastStatus?: string;
  lastCreatedAt?: string;
  lastHasToolCalls: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  stepCount: number;
}

const SAFE_CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const MAX_RETURNED_STEPS = 60;
const MAX_SUMMARY_CHARS = 180;
const MAX_THINKING_CHARS = 600;
const MAX_FINAL_MESSAGE_CHARS = 12_000;
const ACTIVE_MTIME_WINDOW_MS = 120_000;

function truncate(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}…`;
}

function summarizeToolArgs(args: unknown): string | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const record = args as Record<string, unknown>;
  const preferredKeys = [
    "Path",
    "path",
    "AbsolutePath",
    "file_path",
    "CommandLine",
    "command",
    "cmd",
    "pattern",
    "Pattern",
    "query",
    "Query",
    "url",
    "Url",
    "role",
    "Role",
    "Message",
    "message",
    "toolSummary",
    "Description",
    "Recipient",
  ];
  for (const key of preferredKeys) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) {
      const compact = val.replace(/\s+/g, " ").trim();
      return truncate(compact, MAX_SUMMARY_CHARS);
    }
  }
  const firstStr = Object.values(record).find((v): v is string => typeof v === "string" && v.trim().length > 0);
  if (firstStr) return truncate(firstStr.replace(/\s+/g, " "), MAX_SUMMARY_CHARS);
  return undefined;
}

function parseGenericDurationMs(content: string): number | undefined {
  let createdRaw: string | undefined;
  let completedRaw: string | undefined;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    const lower = line.toLowerCase();
    if (!createdRaw && lower.startsWith("created at:")) {
      createdRaw = line.slice("created at:".length).trim();
    } else if (!completedRaw && lower.startsWith("completed at:")) {
      completedRaw = line.slice("completed at:".length).trim();
    }
    if (createdRaw && completedRaw) break;
  }
  if (!createdRaw || !completedRaw) return undefined;
  const start = Date.parse(createdRaw);
  const end = Date.parse(completedRaw);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  return Math.round(end - start);
}

function isErrorContent(content: string, status: string): boolean {
  const upper = status.toUpperCase();
  if (upper === "ERROR" || upper === "FAILED") return true;
  if (/^[ \t]*(?:Encountered error|Error:|Command exited with code [1-9])/im.test(content)) return true;
  return false;
}

function createInitialState(): InternalTraceState {
  return {
    steps: [],
    pendingStepIndexes: [],
    lastHasToolCalls: false,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    stepCount: 0,
  };
}

function cloneState(state: InternalTraceState): InternalTraceState {
  return {
    ...state,
    steps: state.steps.map((s) => ({ ...s })),
    pendingStepIndexes: [...state.pendingStepIndexes],
  };
}

function applyEntry(state: InternalTraceState, entry: Record<string, unknown>): void {
  state.stepCount += 1;
  const type = typeof entry.type === "string" ? entry.type.toUpperCase() : "";
  const status = typeof entry.status === "string" ? entry.status.toUpperCase() : "";
  const stepIndex = typeof entry.step_index === "number" ? entry.step_index : undefined;
  state.lastType = type;
  state.lastStatus = status;
  if (typeof entry.created_at === "string" && entry.created_at.trim()) {
    state.lastCreatedAt = entry.created_at.trim();
  }

  if (type === "PLANNER_RESPONSE") {
    // Any earlier pending tool calls must have finished before the planner produced a new turn
    // (guards against tool result entries that use a type other than GENERIC).
    while (state.pendingStepIndexes.length > 0) {
      const staleIdx = state.pendingStepIndexes.shift();
      if (staleIdx !== undefined && state.steps[staleIdx]?.status === "running") {
        state.steps[staleIdx] = {
          ...state.steps[staleIdx],
          status: "completed",
        };
      }
    }

    if (typeof entry.model === "string" && entry.model.trim()) {
      state.model = entry.model.trim();
    }
    if (typeof entry.input_tokens === "number" && Number.isFinite(entry.input_tokens)) {
      state.inputTokens += entry.input_tokens;
    }
    if (typeof entry.output_tokens === "number" && Number.isFinite(entry.output_tokens)) {
      state.outputTokens += entry.output_tokens;
    }
    if (typeof entry.cache_read_tokens === "number" && Number.isFinite(entry.cache_read_tokens)) {
      state.cacheReadTokens += entry.cache_read_tokens;
    }

    const thinking = typeof entry.thinking === "string" ? entry.thinking.trim() : "";
    if (thinking) {
      state.thinkingSummary = truncate(thinking, MAX_THINKING_CHARS);
    }

    const plannerFailed = status === "ERROR" || status === "FAILED";
    const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
    state.lastHasToolCalls = toolCalls.length > 0;
    for (const rawTc of toolCalls) {
      if (!rawTc || typeof rawTc !== "object") continue;
      const tc = rawTc as Record<string, unknown>;
      const toolName = typeof tc.name === "string" && tc.name.trim() ? tc.name.trim() : "tool";
      const summary = summarizeToolArgs(tc.args);
      const step: AntigravitySubagentStep = {
        ...(stepIndex !== undefined ? { stepIndex } : {}),
        toolName,
        ...(summary ? { summary } : {}),
        status: plannerFailed ? "error" : "running",
        ...(thinking && toolCalls.length === 1 ? { thinking: truncate(thinking, MAX_THINKING_CHARS) } : {}),
      };
      if (!plannerFailed) {
        state.pendingStepIndexes.push(state.steps.length);
      }
      state.steps.push(step);

      if (toolName.toLowerCase() === "send_message" && tc.args && typeof tc.args === "object") {
        const msg = (tc.args as Record<string, unknown>).Message ?? (tc.args as Record<string, unknown>).message;
        if (typeof msg === "string" && msg.trim()) {
          state.lastSendMessage = truncate(msg, MAX_FINAL_MESSAGE_CHARS);
        }
      }
    }

    const content = typeof entry.content === "string" ? entry.content.trim() : "";
    if (content) {
      const truncated = truncate(content, MAX_FINAL_MESSAGE_CHARS);
      state.lastAnyPlannerContent = truncated;
      if (toolCalls.length === 0) {
        state.lastFinalPlannerContent = truncated;
      }
    }
  } else if (type === "GENERIC") {
    const content = typeof entry.content === "string" ? entry.content : "";
    const durationMs = parseGenericDurationMs(content);
    const failed = isErrorContent(content, status);
    const targetIdx = state.pendingStepIndexes.shift();
    if (targetIdx !== undefined && state.steps[targetIdx]) {
      state.lastCompletedToolName = state.steps[targetIdx].toolName.toLowerCase();
      state.steps[targetIdx] = {
        ...state.steps[targetIdx],
        status: failed ? "error" : "completed",
        ...(durationMs !== undefined ? { durationMs } : {}),
      };
    }
  }
}

const transcriptReader = new IncrementalJsonlReader<InternalTraceState, undefined>({
  maxEntries: 64,
  createInitial: createInitialState,
  cloneState,
  applyEntry,
});

function isInsideDir(baseRealDir: string, candidateRealPath: string): boolean {
  const normBase = process.platform === "win32" ? baseRealDir.toLowerCase() : baseRealDir;
  const normTarget = process.platform === "win32" ? candidateRealPath.toLowerCase() : candidateRealPath;
  const rel = path.relative(normBase, normTarget);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function emptyTrace(
  conversationId: string,
  reason: NonNullable<AntigravitySubagentTrace["reason"]>
): AntigravitySubagentTrace {
  return {
    available: false,
    reason,
    conversationId,
    status: "unknown",
    steps: [],
    stepCount: 0,
  };
}

export async function readAntigravitySubagentTrace(
  conversationId: string,
  options?: { logUri?: string; env?: NodeJS.ProcessEnv; home?: string; nowMs?: number }
): Promise<AntigravitySubagentTrace> {
  const trimmedId = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!SAFE_CONVERSATION_ID_RE.test(trimmedId)) {
    return emptyTrace(trimmedId, "invalid_conversation_id");
  }

  const agyHome = resolveAgentHome("antigravity", { env: options?.env, home: options?.home });
  const brainDir = path.join(agyHome, "brain");

  let candidateFile: string;
  if (options?.logUri && options.logUri.trim()) {
    try {
      candidateFile = fileURLToPath(options.logUri.trim());
    } catch {
      return emptyTrace(trimmedId, "path_out_of_bounds");
    }
  } else {
    candidateFile = path.join(brainDir, trimmedId, ".system_generated", "logs", "transcript.jsonl");
  }

  let realBrainDir: string;
  try {
    realBrainDir = await fs.promises.realpath(brainDir);
  } catch (error) {
    const code = (error as { code?: string })?.code;
    return emptyTrace(trimmedId, code === "ENOENT" ? "transcript_not_found" : "read_error");
  }

  const resolvedBrainDir = path.resolve(brainDir);
  const expectedConvDirResolved = path.join(resolvedBrainDir, trimmedId);
  const expectedConvDirReal = path.join(realBrainDir, trimmedId);
  const resolvedCandidate = path.resolve(candidateFile);
  if (
    !isInsideDir(expectedConvDirResolved, resolvedCandidate) &&
    !isInsideDir(expectedConvDirReal, resolvedCandidate)
  ) {
    return emptyTrace(trimmedId, "path_out_of_bounds");
  }
  if (!path.basename(resolvedCandidate).toLowerCase().endsWith(".jsonl")) {
    return emptyTrace(trimmedId, "path_out_of_bounds");
  }

  let realConvDir: string;
  let realFile: string;
  let stat: fs.Stats;
  try {
    realConvDir = await fs.promises.realpath(expectedConvDirReal);
    if (!isInsideDir(realBrainDir, realConvDir)) {
      return emptyTrace(trimmedId, "path_out_of_bounds");
    }
    realFile = await fs.promises.realpath(resolvedCandidate);
    if (!isInsideDir(realConvDir, realFile) || !path.basename(realFile).toLowerCase().endsWith(".jsonl")) {
      return emptyTrace(trimmedId, "path_out_of_bounds");
    }
    stat = await fs.promises.stat(realFile);
    if (!stat.isFile()) {
      return emptyTrace(trimmedId, "transcript_not_found");
    }
  } catch (error) {
    const code = (error as { code?: string })?.code;
    return emptyTrace(trimmedId, code === "ENOENT" ? "transcript_not_found" : "read_error");
  }

  const state = await transcriptReader.read(realFile, undefined);
  if (!state) {
    return emptyTrace(trimmedId, "read_error");
  }

  const authoritativeFinal =
    state.lastSendMessage &&
    (!state.lastFinalPlannerContent ||
      state.lastSendMessage.length >= state.lastFinalPlannerContent.length)
      ? state.lastSendMessage
      : state.lastFinalPlannerContent;

  const nowMs = options?.nowMs ?? Date.now();
  const isRecentlyModified = nowMs - stat.mtimeMs < ACTIVE_MTIME_WINDOW_MS;
  let status: AntigravitySubagentTrace["status"] = "unknown";
  if (state.lastStatus === "ERROR" || state.lastStatus === "FAILED") {
    status = "error";
  } else if (
    state.lastType === "PLANNER_RESPONSE" &&
    !state.lastHasToolCalls &&
    state.lastStatus === "DONE" &&
    (Boolean(state.lastFinalPlannerContent) || Boolean(state.lastSendMessage))
  ) {
    status = "completed";
  } else if (state.pendingStepIndexes.length > 0 && isRecentlyModified) {
    status = "running";
  } else if (
    isRecentlyModified &&
    state.lastType === "GENERIC" &&
    state.lastCompletedToolName !== "send_message"
  ) {
    status = "running";
  } else if (isRecentlyModified && !authoritativeFinal) {
    status = "running";
  } else if (authoritativeFinal || state.lastAnyPlannerContent) {
    status = "completed";
  } else if (state.stepCount > 0 && isRecentlyModified) {
    status = "running";
  }

  const finalMessage =
    authoritativeFinal ?? (status !== "running" ? state.lastAnyPlannerContent : undefined);

  const hasUsage =
    state.inputTokens > 0 || state.outputTokens > 0 || state.cacheReadTokens > 0;
  const steps =
    state.steps.length > MAX_RETURNED_STEPS
      ? state.steps.slice(state.steps.length - MAX_RETURNED_STEPS)
      : state.steps;

  return {
    available: true,
    conversationId: trimmedId,
    status,
    ...(state.model ? { model: state.model } : {}),
    steps,
    ...(state.thinkingSummary ? { thinkingSummary: state.thinkingSummary } : {}),
    ...(finalMessage ? { finalMessage } : {}),
    ...(hasUsage
      ? {
          usage: {
            inputTokens: state.inputTokens,
            outputTokens: state.outputTokens,
            cacheReadTokens: state.cacheReadTokens,
          },
        }
      : {}),
    updatedAt: state.lastCreatedAt || stat.mtime.toISOString(),
    stepCount: state.stepCount,
  };
}
