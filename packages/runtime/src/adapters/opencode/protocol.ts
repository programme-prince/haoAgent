import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  resolveOpenCodeDirs,
  type ApprovalActionType,
  ApprovalPolicy,
  AttachmentRecord,
  McpServerConfig,
  ToolCallSnapshot,
  UserQuestion,
} from "@haoagent/shared";
import { classifyApprovalActionType } from "../../shared/approval.js";
import { truncateToolPreview } from "../../preview.js";
import type { StreamedCommandOutputState } from "../../shared/command-output.js";

export interface OpenCodePermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

export interface OpenCodeMcpConfig {
  type: "local" | "remote";
  command?: string[];
  cwd?: string;
  environment?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  oauth?: false;
}

export interface OpenCodeFormOption {
  value?: string;
  label?: string;
  description?: string;
}

export interface OpenCodeFormField {
  key: string;
  title?: string;
  description?: string;
  required?: boolean;
  hidden?: boolean;
  type: "string" | "number" | "integer" | "boolean" | "multiselect" | "external";
  placeholder?: string;
  default?: unknown;
  options?: Array<string | OpenCodeFormOption>;
  custom?: boolean;
}

export interface OpenCodeFormInfo {
  id: string;
  sessionID: string;
  title: string;
  metadata?: Record<string, unknown>;
  fields: OpenCodeFormField[];
}

export interface OpenCodeFileDiff {
  file: string;
  patch: string;
  additions: number;
  deletions: number;
  status: "added" | "deleted" | "modified";
}

export function buildOpenCodeSessionPermissions(policy: ApprovalPolicy): OpenCodePermissionRule[] {
  if (policy === "full-auto") {
    return [{ action: "*", resource: "*", effect: "allow" }];
  }
  // OpenCode's default `build` agent allows `*`. Override mutating actions to `ask`
  // so `ask-all` reliably prompts the host via `permission.asked`.
  return [
    { action: "edit", resource: "*", effect: "ask" },
    { action: "write", resource: "*", effect: "ask" },
    { action: "patch", resource: "*", effect: "ask" },
    { action: "bash", resource: "*", effect: "ask" },
    { action: "shell", resource: "*", effect: "ask" },
    { action: "external_directory", resource: "*", effect: "ask" },
    { action: "webfetch", resource: "*", effect: "ask" },
  ];
}

export function buildOpenCodeMcpConfigs(
  mcpServers: McpServerConfig[]
): Array<{ name: string; config: OpenCodeMcpConfig }> {
  const entries: Array<{ name: string; config: OpenCodeMcpConfig }> = [];
  for (const srv of mcpServers) {
    const name = srv.name?.trim();
    if (!name) continue;
    if (srv.transport === "http") {
      const url = srv.url?.trim();
      if (!url) continue;
      entries.push({
        name,
        config: {
          type: "remote",
          url,
          ...(srv.headers && Object.keys(srv.headers).length > 0 ? { headers: srv.headers } : {}),
          oauth: false,
        },
      });
    } else if (srv.command?.trim()) {
      entries.push({
        name,
        config: {
          type: "local",
          command: [srv.command.trim(), ...(srv.args ?? [])],
          ...(srv.env && Object.keys(srv.env).length > 0 ? { environment: srv.env } : {}),
        },
      });
    }
  }
  return entries;
}

export function buildOpenCodePromptFiles(
  attachments?: AttachmentRecord[],
  cwd?: string
): Array<{ uri: string; name?: string }> {
  if (!attachments || attachments.length === 0) return [];
  const files: Array<{ uri: string; name?: string }> = [];
  const seen = new Set<string>();
  for (const att of attachments) {
    if (!att.path) continue;
    const absPath = path.isAbsolute(att.path)
      ? att.path
      : cwd
        ? path.resolve(cwd, att.path)
        : "";
    if (!absPath || seen.has(absPath)) continue;
    try {
      const stat = fs.statSync(absPath);
      // OpenCode prompt attachments accept up to 20 MB
      if (!stat.isFile() || stat.size > 20 * 1024 * 1024) continue;
      seen.add(absPath);
      files.push({
        uri: pathToFileURL(absPath).href,
        ...(att.name ? { name: att.name } : {}),
      });
    } catch {
      // ignore missing/inaccessible attachment paths (prompt text still mentions path)
    }
  }
  return files;
}

export function parseUnifiedDiffLines(patch: string): string[] {
  const out: string[] = [];
  for (const rawLine of patch.replace(/\r\n/g, "\n").split("\n")) {
    if (
      rawLine.startsWith("diff --git ") ||
      rawLine.startsWith("index ") ||
      rawLine.startsWith("--- ") ||
      rawLine.startsWith("+++ ") ||
      rawLine.startsWith("new file mode ") ||
      rawLine.startsWith("deleted file mode ") ||
      rawLine.startsWith("\\ No newline")
    ) {
      continue;
    }
    if (
      rawLine.startsWith("@@") ||
      rawLine.startsWith("+") ||
      rawLine.startsWith("-") ||
      rawLine.startsWith(" ")
    ) {
      out.push(rawLine);
    }
  }
  return out;
}

export function mapOpenCodeFormToUserQuestions(form: OpenCodeFormInfo): {
  questions: UserQuestion[];
  fieldByQuestion: Map<string, OpenCodeFormField>;
} {
  const questions: UserQuestion[] = [];
  const fieldByQuestion = new Map<string, OpenCodeFormField>();
  const usedPrompts = new Set<string>();

  for (const field of form.fields ?? []) {
    if (field.hidden) continue;
    let prompt = (field.title || field.description || field.key || form.title || "请补充信息").trim();
    if (!prompt) prompt = field.key || "请补充信息";
    if (usedPrompts.has(prompt)) {
      prompt = `${prompt} (${field.key})`;
    }
    usedPrompts.add(prompt);

    const header = field.title && field.description ? field.key.slice(0, 24) : undefined;
    let multiSelect = false;
    let options: UserQuestion["options"] = [];

    if (field.type === "boolean") {
      options = [
        { label: "是", description: "启用 / 同意" },
        { label: "否", description: "关闭 / 跳过" },
      ];
    } else if (Array.isArray(field.options) && field.options.length > 0) {
      multiSelect = field.type === "multiselect";
      options = field.options
        .map((opt) => {
          if (typeof opt === "string") return { label: opt };
          const label = (opt.label || opt.value || "").trim();
          return label ? { label, ...(opt.description ? { description: opt.description } : {}) } : null;
        })
        .filter((x): x is { label: string; description?: string } => Boolean(x));
    }

    if (options.length === 0) {
      const defLabel =
        field.default !== undefined && field.default !== null && String(field.default).trim()
          ? String(field.default).trim()
          : field.placeholder?.trim() || "使用默认";
      options = [{ label: defLabel, ...(field.description ? { description: field.description } : {}) }];
    }

    questions.push({ question: prompt, ...(header ? { header } : {}), multiSelect, options });
    fieldByQuestion.set(prompt, field);
  }

  return { questions, fieldByQuestion };
}

export function mapUserQuestionAnswersToFormAnswer(
  fieldByQuestion: Map<string, OpenCodeFormField>,
  answers: Record<string, string>
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [questionText, field] of fieldByQuestion.entries()) {
    const raw = (answers[questionText] ?? "").trim();
    if (!raw) continue;
    if (field.type === "boolean") {
      result[field.key] = /^(true|yes|y|1|是)$/i.test(raw);
    } else if (field.type === "integer") {
      const n = Number.parseInt(raw, 10);
      result[field.key] = Number.isFinite(n) ? n : raw;
    } else if (field.type === "number") {
      const n = Number(raw);
      result[field.key] = Number.isFinite(n) ? n : raw;
    } else if (field.type === "multiselect") {
      const labels = raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const mapOptionValue = (label: string): string => {
        if (!Array.isArray(field.options)) return label;
        for (const opt of field.options) {
          if (typeof opt !== "string" && (opt.label === label || opt.value === label)) {
            return opt.value ?? opt.label ?? label;
          }
        }
        return label;
      };
      result[field.key] = labels.map(mapOptionValue);
    } else {
      let mapped = raw;
      if (Array.isArray(field.options)) {
        for (const opt of field.options) {
          if (typeof opt !== "string" && (opt.label === raw || opt.value === raw)) {
            mapped = opt.value ?? opt.label ?? raw;
            break;
          }
        }
      }
      result[field.key] = mapped;
    }
  }
  return result;
}

export class SseEventParser {
  private buffer = "";

  feed(chunk: string): Array<{ event: string; data: string }> {
    this.buffer += chunk.replace(/\r\n/g, "\n");
    const events: Array<{ event: string; data: string }> = [];
    let sepIdx: number;
    while ((sepIdx = this.buffer.indexOf("\n\n")) !== -1) {
      const frame = this.buffer.slice(0, sepIdx);
      this.buffer = this.buffer.slice(sepIdx + 2);
      let event = "message";
      const dataLines: string[] = [];
      for (const line of frame.split("\n")) {
        if (!line || line.startsWith(":")) continue;
        if (line.startsWith("event:")) {
          event = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length > 0) {
        events.push({ event, data: dataLines.join("\n") });
      }
    }
    return events;
  }
}

export function buildOpenCodeRunArgs(params: {
  extraArgs?: string[];
  modelArg?: string;
  externalSessionId?: string;
  approvalPolicy?: ApprovalPolicy;
}): string[] {
  const args: string[] = [
    "run",
    "--format",
    "json",
    "--thinking",
    ...(params.extraArgs ?? []),
  ];
  if (params.approvalPolicy === "full-auto" || params.approvalPolicy === "auto-safe") {
    args.push("--auto");
  }
  if (params.modelArg) {
    args.push("--model", params.modelArg);
  }
  if (params.externalSessionId) {
    args.push("--session", params.externalSessionId);
  }
  return args;
}

export function buildOpenCodeStdinPrompt(
  prompt: string,
  systemPrompt?: string,
  isResumingSession = false
): string {
  if (!isResumingSession && systemPrompt?.trim()) {
    return `${systemPrompt.trim()}\n\n---\n\n${prompt}`;
  }
  return prompt;
}

export function getOpenCodeDbPath(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = homeDir === os.homedir() ? process.env : {}
): string {
  const { dataDirCandidates } = resolveOpenCodeDirs({ home: homeDir, env });
  const found = dataDirCandidates.find((dir) => fs.existsSync(path.join(dir, "opencode.db")));
  return path.join(found ?? dataDirCandidates[0], "opencode.db");
}

// streamed is the end of the model stream. completed can include tool execution.
export function openCodeGenerationMs(time: unknown): number | undefined {
  const { firstToken, streamed } = (time ?? {}) as { firstToken?: number; streamed?: number };
  if (firstToken && streamed && Number.isSafeInteger(firstToken) && Number.isSafeInteger(streamed)
      && firstToken > 0 && streamed > firstToken) return streamed - firstToken;
}

export function readOpenCodeTimings(requests: { sessionId: string; messageId: string; output: number }[],
  dbPath = getOpenCodeDbPath()): Map<string, number> {
  const timings = new Map<string, number>();
  if (!requests.length || !fs.existsSync(dbPath)) return timings;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const query = db.prepare(`SELECT json_extract(data,'$.time.firstToken') AS firstToken,
      json_extract(data,'$.time.streamed') AS streamed FROM session_message
      WHERE id=? AND session_id=? AND type='assistant'
      AND json_extract(data,'$.tokens.output') + coalesce(json_extract(data,'$.tokens.reasoning'),0) = ?`);
    for (const { messageId, sessionId, output } of requests) {
      const ms = openCodeGenerationMs(query.get(messageId, sessionId, output));
      if (ms) timings.set(messageId, ms);
    }
  } catch {
    // Older or remote servers may not expose a local v2 database.
  } finally { db?.close(); }
  return timings;
}

export function readOpenCodeModelFromDb(
  params: { messageId?: string; sessionId?: string },
  dbPath = getOpenCodeDbPath()
): string | undefined {
  if (!params.messageId && !params.sessionId) return undefined;
  if (!fs.existsSync(dbPath)) return undefined;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    let row: { providerID?: unknown; modelID?: unknown } | undefined;

    // 1. OpenCode v2 (`session_message`: data.model.providerID / data.model.id)
    const tryV2 = () => {
      if (params.messageId) {
        row = db!
          .prepare(
            `SELECT json_extract(data,'$.model.providerID') AS providerID, json_extract(data,'$.model.id') AS modelID
             FROM session_message WHERE id = ? LIMIT 1`
          )
          .get(params.messageId) as { providerID?: unknown; modelID?: unknown } | undefined;
      }
      if ((!row || typeof row.modelID !== "string" || !row.modelID.trim()) && params.sessionId) {
        row = db!
          .prepare(
            `SELECT json_extract(data,'$.model.providerID') AS providerID, json_extract(data,'$.model.id') AS modelID
             FROM session_message WHERE session_id = ? AND type = 'assistant'
               AND json_extract(data,'$.model.id') IS NOT NULL
             ORDER BY time_created DESC LIMIT 1`
          )
          .get(params.sessionId) as { providerID?: unknown; modelID?: unknown } | undefined;
      }
    };
    try {
      tryV2();
    } catch {
      // table may not exist on older OpenCode DBs
    }

    // 2. OpenCode v1 (`message`: data.providerID / data.modelID)
    if (!row || typeof row.modelID !== "string" || !row.modelID.trim()) {
      try {
        if (params.messageId) {
          row = db
            .prepare(
              `SELECT json_extract(data,'$.providerID') AS providerID, json_extract(data,'$.modelID') AS modelID
               FROM message WHERE id = ? LIMIT 1`
            )
            .get(params.messageId) as { providerID?: unknown; modelID?: unknown } | undefined;
        }
        if ((!row || typeof row.modelID !== "string" || !row.modelID.trim()) && params.sessionId) {
          row = db
            .prepare(
              `SELECT json_extract(data,'$.providerID') AS providerID, json_extract(data,'$.modelID') AS modelID
               FROM message WHERE session_id = ? AND json_extract(data,'$.role') = 'assistant'
               ORDER BY time_created DESC LIMIT 1`
            )
            .get(params.sessionId) as { providerID?: unknown; modelID?: unknown } | undefined;
        }
      } catch {
        // ignore missing legacy table
      }
    }

    const modelId = typeof row?.modelID === "string" ? row.modelID.trim() : "";
    if (!modelId) return undefined;
    const providerId = typeof row?.providerID === "string" ? row.providerID.trim() : "";
    return providerId && !modelId.includes("/") ? `${providerId}/${modelId}` : modelId;
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

export function resolveOpenCodeUsageModel(params: {
  parsed: Record<string, unknown>;
  part: Record<string, unknown>;
  sessionId?: string;
  fallbackModel?: string;
  cache?: Map<string, string>;
  dbPath?: string;
}): string | undefined {
  const rawModel =
    (typeof params.part.modelID === "string" && params.part.modelID.trim()) ||
    (typeof params.parsed.modelID === "string" && params.parsed.modelID.trim()) ||
    (typeof params.part.model === "string" && params.part.model.trim()) ||
    (typeof params.parsed.model === "string" && params.parsed.model.trim()) ||
    "";
  const rawProvider =
    (typeof params.part.providerID === "string" && params.part.providerID.trim()) ||
    (typeof params.parsed.providerID === "string" && params.parsed.providerID.trim()) ||
    "";
  if (rawModel) {
    return rawProvider && !rawModel.includes("/") ? `${rawProvider}/${rawModel}` : rawModel;
  }
  const messageId =
    (typeof params.part.messageID === "string" && params.part.messageID.trim()) ||
    (typeof params.parsed.messageID === "string" && params.parsed.messageID.trim()) ||
    undefined;
  if (messageId && params.cache?.has(messageId)) {
    return params.cache.get(messageId);
  }
  const fromDb = readOpenCodeModelFromDb(
    { messageId, sessionId: params.sessionId },
    params.dbPath
  );
  if (fromDb) {
    if (messageId) params.cache?.set(messageId, fromDb);
    return fromDb;
  }
  return params.fallbackModel?.trim() || undefined;
}

export function classifyPermissionAction(action: string): ApprovalActionType {
  return classifyApprovalActionType(action);
}

export type CommandOutput = StreamedCommandOutputState & {
  shell?: { id: string; cursor: number; controller: AbortController };
};

export function isCommandTool(name: string, args?: Record<string, unknown>): boolean {
  const shortName = name.trim().replace(/^mcp__.*__/, "");
  return (
    /^(shell|bash|powershell|command|run_command|commandexecution)$/i.test(shortName) ||
    (typeof args?.type === "string" && args.type.toLowerCase() === "commandexecution")
  );
}

export function commandText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => part?.type === "text" && typeof part.text === "string" ? part.text : "").join("");
}

export function progressDelta(state: CommandOutput, text: string): string {
  // Progress may be a cumulative snapshot or an independent chunk. Once the
  // full prefix is evicted, check the retained tail at its original offset.
  const prefix = state.fullText ?? state.tail;
  return text.startsWith(prefix, state.emittedChars - prefix.length)
    ? text.slice(state.emittedChars)
    : text;
}

export function extractToolContentPreview(content: unknown, fallback?: string): string | undefined {
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const part of content) {
      if (typeof part === "string") {
        texts.push(part);
      } else if (part && typeof part === "object") {
        const obj = part as Record<string, unknown>;
        if (typeof obj.text === "string" && obj.text.trim()) {
          texts.push(obj.text);
        } else if (typeof obj.uri === "string") {
          texts.push(`[file: ${obj.name || obj.uri}]`);
        }
      }
    }
    const joined = texts.join("\n").trim();
    if (joined) return truncateToolPreview(joined);
  }
  if (typeof content === "string" && content.trim()) {
    return truncateToolPreview(content);
  }
  return fallback?.trim() ? truncateToolPreview(fallback) : undefined;
}

export function isFileEditToolName(toolName: string): boolean {
  return /^(edit|write|patch|apply_patch|multiedit|str_replace|create_file|file_edit|file_write)$/i.test(
    toolName.trim()
  );
}

export function extractToolFilePath(input: Record<string, unknown>, metadata?: Record<string, unknown>): string | undefined {
  for (const candidate of [
    metadata?.filePath,
    metadata?.path,
    metadata?.file,
    input.filePath,
    input.file_path,
    input.path,
    input.file,
  ]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

export function extractMetadataFilePatch(
  toolName: string,
  input: Record<string, unknown>,
  metadata?: Record<string, unknown>
): ToolCallSnapshot["filePatch"] | undefined {
  if (!metadata || typeof metadata !== "object") return undefined;
  const rawDiff =
    typeof metadata.diff === "string"
      ? metadata.diff
      : typeof metadata.patch === "string"
        ? metadata.patch
        : typeof (metadata.filediff as { patch?: unknown } | undefined)?.patch === "string"
          ? String((metadata.filediff as { patch: string }).patch)
          : undefined;
  if (!rawDiff) return undefined;
  const lines = parseUnifiedDiffLines(rawDiff);
  if (lines.length === 0) return undefined;
  const filePath =
    extractToolFilePath(input, metadata) ||
    (typeof (metadata.filediff as { file?: unknown } | undefined)?.file === "string"
      ? String((metadata.filediff as { file: string }).file)
      : undefined);
  if (!filePath) return undefined;
  const isCreate =
    /^write$/i.test(toolName) ||
    metadata.status === "added" ||
    (metadata.filediff as { status?: unknown } | undefined)?.status === "added";
  return {
    path: filePath,
    kind: isCreate ? "create" : "update",
    lines,
  };
}

export function normalizePathForMatch(p: string, cwd: string): string {
  const abs = path.isAbsolute(p) ? p : path.resolve(cwd, p);
  return abs.replace(/\\/g, "/").toLowerCase();
}
