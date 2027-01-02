import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import type { DatabaseSync as SqliteDatabase } from "node:sqlite";
import { zstdDecompressSync } from "node:zlib";
import { redactSensitiveText } from "@haoagent/memory";
import { resolveAgentHome, resolveAntigravityDataDirs } from "@haoagent/shared";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: typeof SqliteDatabase };
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_MESSAGE_CHARS = 24_000;
const MAX_PREVIEW_CHARS = 320;
const MAX_BASENAME_CHARS = 255;
const MAX_DSH_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_DSH_DECOMPRESSED_BYTES = 256 * 1024 * 1024;
const MAX_ANTIGRAVITY_TRANSCRIPT_BYTES = 128 * 1024 * 1024;

export type SourceAgent = "codex" | "claude" | "opencode" | "pi" | "dsh" | "antigravity";
export type JsonlHistoryAgent = Exclude<SourceAgent, "opencode" | "antigravity">;

export interface HistorySource {
  agent: SourceAgent;
  path: string;
  key: string;
  fingerprint: string;
}

export interface SourceSession {
  providerSessionId: string;
  title: string;
  firstPrompt?: string;
  lastMessagePreview?: string;
  cwd?: string;
  createdAt?: string;
  updatedAt: string;
  messageCount: number;
  totalTokens?: number;
  nativeResumeSupported?: boolean;
}

export interface SourceMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  createdAt?: string;
}

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function json(value: string): JsonObject | undefined {
  try {
    return object(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function tokenCount(...values: unknown[]): number | undefined {
  const counts = values.filter((value): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  const total = counts.reduce((sum, value) => sum + value, 0);
  return counts.length && Number.isSafeInteger(total) ? total : undefined;
}

function timestamp(value: unknown): string | undefined {
  const ms = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : undefined;
}

function redact(text: string): string {
  return redactSensitiveText(text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, "[Private key redacted]")
    .replace(/\bBearer[ \t]+[a-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^:/@\s]+:)[^/@\s]+(@)/gi, "$1[redacted]$2")
    .replace(/(?:password|api[_ -]?key|secret|access[_ -]?token)\s*[:=]\s*["'][^"'\r\n]+["']/gi, "[Credential redacted]")).text;
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;
}

function preview(text: string): string {
  return clip(text.trim().replace(/\s+/g, " "), MAX_PREVIEW_CHARS);
}

function historyMessage(role: SourceMessage["role"], content: unknown, time: unknown): SourceMessage | undefined {
  const text = string(content);
  if (text) return { role, content: clip(redact(text.trim()), MAX_MESSAGE_CHARS), createdAt: timestamp(time) };
  return undefined;
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

function unsafeSource(): Error {
  return Object.assign(new Error("History source is outside its configured directory or is a symbolic link"), { code: "EACCES" });
}

const ANTIGRAVITY_DIR_ENV_KEYS = new Set([
  "ANTIGRAVITY_CLI_HOME",
  "ANTIGRAVITY_CLI_DATA_DIR",
  "ANTIGRAVITY_APP_DATA_DIR",
  "ANTIGRAVITY_DATA_DIR",
]);

function mergeEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!env || env === process.env) return process.env;
  const merged: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

/**
 * When a caller explicitly supplies any Antigravity storage override env var,
 * do not inherit unrelated ANTIGRAVITY_* directory vars from the host process
 * (for example, `ANTIGRAVITY_APP_DATA_DIR` injected by an Antigravity CLI parent).
 */
function mergeAntigravityEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!env || env === process.env) return process.env;
  const overridesAntigravityDir = Object.keys(env).some((key) =>
    env[key] !== undefined && ANTIGRAVITY_DIR_ENV_KEYS.has(key.toUpperCase()));
  if (!overridesAntigravityDir) return mergeEnv(env);
  const merged: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!ANTIGRAVITY_DIR_ENV_KEYS.has(key.toUpperCase())) merged[key] = value;
  }
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

interface ResolvedHistoryHome {
  home: string;
  key: string;
  kind?: "app" | "cli";
}

function sourceHome(agent: SourceAgent, env: NodeJS.ProcessEnv = process.env): string {
  return resolveAgentHome(agent, { env: agent === "antigravity" ? mergeAntigravityEnv(env) : mergeEnv(env) });
}

async function allowedHistoryHomes(agent: SourceAgent, env?: NodeJS.ProcessEnv): Promise<ResolvedHistoryHome[]> {
  if (agent !== "antigravity") {
    try {
      const home = await realpath(sourceHome(agent, env));
      return [{ home, key: pathKey(home) }];
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      return [];
    }
  }
  const resolved: ResolvedHistoryHome[] = [];
  const seen = new Set<string>();
  for (const entry of resolveAntigravityDataDirs({ env: mergeAntigravityEnv(env) })) {
    try {
      const home = await realpath(entry.dir);
      const key = pathKey(home);
      if (seen.has(key)) continue;
      seen.add(key);
      resolved.push({ home, key, kind: entry.kind });
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
  }
  return resolved;
}

export async function resolveHistoryHomes(agent: SourceAgent, env?: NodeJS.ProcessEnv): Promise<string[]> {
  return (await allowedHistoryHomes(agent, env)).map((entry) => entry.key);
}

export async function resolveHistoryHome(agent: SourceAgent, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (agent === "antigravity") {
    const homes = await allowedHistoryHomes(agent, env);
    return homes.find((entry) => entry.kind === "cli")?.key;
  }
  try {
    return pathKey(await realpath(sourceHome(agent, env)));
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    return undefined;
  }
}

function pathKey(name: string): string {
  const canonical = path.normalize(name);
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function sourceParts(home: string, name: string, agent: SourceAgent): string[] {
  const rel = path.relative(pathKey(home), pathKey(name));
  const parts = rel.split(path.sep);
  if (path.isAbsolute(rel) || parts.includes("..")) throw unsafeSource();
  const basename = parts.at(-1) ?? "";
  if (agent === "opencode") {
    if (parts.length === 2 && parts[0] === "opencode" && basename === "opencode.db") return parts;
    throw unsafeSource();
  }
  if (agent === "antigravity") {
    if (parts.length === 1 && basename === "conversation_summaries.db") return parts;
    throw unsafeSource();
  }
  if (agent === "dsh") {
    if (parts[0] === "sessions" && parts.length === 4 &&
      /^session(?:\.[\w-]+)?\.jsonl(?:\.zstd)?$/i.test(basename)) return parts;
    throw unsafeSource();
  }
  if (agent === "pi") {
    if (parts[0] === "sessions" && parts.length === 3 && basename.toLowerCase().endsWith(".jsonl")) return parts;
    throw unsafeSource();
  }
  if (!basename.toLowerCase().endsWith(".jsonl") || basename.length > MAX_BASENAME_CHARS) throw unsafeSource();
  if (agent === "claude" && parts[0] === "projects" && parts.length === 3) return parts;
  if (agent === "codex") {
    if (parts[0] === "archived_sessions" && parts.length === 2) return parts;
    if (parts[0] === "sessions" && parts.length === 5 &&
      /^\d{4}$/.test(parts[1]) && /^\d{2}$/.test(parts[2]) && /^\d{2}$/.test(parts[3])) return parts;
  }
  throw unsafeSource();
}

/** Verify each path component so a junction inside a native location cannot redirect a scan. */
async function assertPhysicalPath(home: string, filename: string, agent: SourceAgent) {
  sourceParts(home, filename, agent);
  const parts = path.relative(home, filename).split(path.sep);
  let candidate = home;
  for (const [index, part] of parts.entries()) {
    candidate = path.join(candidate, part);
    const stat = await lstat(candidate);
    const isFile = index === parts.length - 1;
    if (stat.isSymbolicLink() || (isFile ? !stat.isFile() : !stat.isDirectory())) throw unsafeSource();
    if (isFile) {
      if (pathKey(await realpath(candidate)) !== pathKey(candidate)) throw unsafeSource();
      return stat;
    }
  }
  throw unsafeSource();
}

async function assertSidecar(filename: string) {
  try {
    const stat = await lstat(filename);
    if (stat.isSymbolicLink() || !stat.isFile() || pathKey(await realpath(filename)) !== pathKey(filename)) throw unsafeSource();
    return stat;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

function statKey(stat: Awaited<ReturnType<typeof assertPhysicalPath>>): string {
  return [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

async function currentFingerprint(agent: SourceAgent, filename: string, home: string) {
  const main = await assertPhysicalPath(home, filename, agent);
  if (agent !== "opencode" && agent !== "antigravity") return statKey(main);
  const wal = await assertSidecar(filename + "-wal");
  await assertSidecar(filename + "-shm");
  return statKey(main) + ":" + (wal ? statKey(wal) : "");
}

async function checkedFingerprint(source: HistorySource, env?: NodeJS.ProcessEnv) {
  const matched = (await allowedHistoryHomes(source.agent, env)).find((entry) => entry.key === source.key);
  if (!matched) throw unsafeSource();
  return {
    fingerprint: await currentFingerprint(source.agent, path.resolve(source.path), matched.home),
    home: matched.home,
    kind: matched.kind,
  };
}

export async function assertHistorySource(source: HistorySource, env?: NodeJS.ProcessEnv): Promise<void> {
  await checkedFingerprint(source, env);
}

async function directory(directoryPath: string) {
  try {
    const stat = await lstat(directoryPath);
    return stat.isDirectory() && !stat.isSymbolicLink() ? await readdir(directoryPath, { withFileTypes: true }) : [];
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
}

async function* jsonlPaths(directoryPath: string, folders: readonly RegExp[]): AsyncIterable<string> {
  for (const entry of await directory(directoryPath)) {
    const filename = path.join(directoryPath, entry.name);
    if (folders.length && entry.isDirectory() && folders[0].test(entry.name)) {
      yield* jsonlPaths(filename, folders.slice(1));
    } else if (!folders.length && entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl") &&
      !entry.name.startsWith("agent-")) {
      yield filename;
    }
  }
}

async function* dshSessionFiles(sessionsDir: string): AsyncIterable<string> {
  for (const project of await directory(sessionsDir)) {
    if (!project.isDirectory()) continue;
    for (const session of await directory(path.join(sessionsDir, project.name))) {
      if (!session.isDirectory()) continue;
      for (const file of await directory(path.join(sessionsDir, project.name, session.name))) {
        if (file.isFile() && /^session(?:\.[\w-]+)?\.jsonl(?:\.zstd)?$/i.test(file.name)) {
          yield path.join(sessionsDir, project.name, session.name, file.name);
        }
      }
    }
  }
}

export async function* discoverHistorySources(agent: SourceAgent, env?: NodeJS.ProcessEnv): AsyncIterable<HistorySource> {
  if (agent === "antigravity") {
    for (const entry of await allowedHistoryHomes(agent, env)) {
      const filename = path.join(entry.home, "conversation_summaries.db");
      try {
        yield {
          agent,
          path: filename,
          key: entry.key,
          fingerprint: await currentFingerprint(agent, filename, entry.home),
        };
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
      }
    }
    return;
  }
  let home: string;
  try {
    home = await realpath(sourceHome(agent, env));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  if (agent === "opencode") {
    const filename = path.join(home, "opencode", "opencode.db");
    try {
      yield { agent, path: filename, key: pathKey(home), fingerprint: await currentFingerprint(agent, filename, home) };
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    return;
  }
  const roots = agent === "claude"
    ? [jsonlPaths(path.join(home, "projects"), [/^.+$/])]
    : agent === "pi"
      ? [(async function* () {
          for (const folder of await directory(path.join(home, "sessions"))) {
            if (!folder.isDirectory()) continue;
            for (const file of await directory(path.join(home, "sessions", folder.name))) {
              if (file.isFile() && file.name.toLowerCase().endsWith(".jsonl")) {
                yield path.join(home, "sessions", folder.name, file.name);
              }
            }
          }
        })()]
      : agent === "dsh"
        ? [dshSessionFiles(path.join(home, "sessions"))]
        : [
          jsonlPaths(path.join(home, "sessions"), [/^\d{4}$/, /^\d{2}$/, /^\d{2}$/]),
          jsonlPaths(path.join(home, "archived_sessions"), []),
        ];
  for (const root of roots) {
    for await (const filename of root) {
      try {
        yield { agent, path: filename, key: pathKey(home), fingerprint: await currentFingerprint(agent, filename, home) };
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
      }
    }
  }
}

function parseLine(line: Buffer): JsonObject | undefined {
  return json(line.toString("utf8").replace(/^\uFEFF/, ""));
}

/** Keep at most one bounded line and defer a partially written trailing record. */
async function* jsonlEntries(source: HistorySource, env?: NodeJS.ProcessEnv): AsyncIterable<JsonObject> {
  const handle = await open(source.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    const home = await realpath(sourceHome(source.agent, env));
    if (source.key !== pathKey(home)) throw unsafeSource();
    const selected = await assertPhysicalPath(home, source.path, source.agent);
    if (!stat.isFile() || stat.dev !== selected.dev || stat.ino !== selected.ino) throw unsafeSource();
    if (!stat.size) return;
    const stream = handle.createReadStream({ end: stat.size - 1, autoClose: false });
    let fragments: Buffer[] = [];
    let length = 0;
    let tooLong = false;
    for await (const chunk of stream) {
      const bytes: Buffer = chunk;
      let from = 0;
      while (from < bytes.length) {
        const end = bytes.indexOf(10, from);
        const piece = bytes.subarray(from, end < 0 ? bytes.length : end);
        length += piece.length;
        if (length > MAX_LINE_BYTES) tooLong = true;
        if (!tooLong) fragments.push(piece);
        if (end < 0) break;
        if (!tooLong) {
          const record = parseLine(fragments.length === 1 ? fragments[0] : Buffer.concat(fragments, length));
          if (record) yield record;
        }
        fragments = [];
        length = 0;
        tooLong = false;
        from = end + 1;
      }
    }
    if (!tooLong && length) {
      const record = parseLine(Buffer.concat(fragments, length));
      if (record) yield record;
    }
  } finally {
    await handle.close();
  }
}

const ZSTD_MAGIC = 0xFD2FB528;
const ZSTD_SKIPPABLE_MASK = 0xFFFFFFF0;
const ZSTD_SKIPPABLE_MAGIC = 0x184D2A50;

/** DSH appends one zstd frame per write; Node's zstd API decodes a single frame, so slice frames first. */
export function zstdFrames(buffer: Buffer): Buffer[] {
  const frames: Buffer[] = [];
  let offset = 0;
  while (offset + 4 <= buffer.length) {
    const magic = buffer.readUInt32LE(offset);
    if ((magic & ZSTD_SKIPPABLE_MASK) === ZSTD_SKIPPABLE_MAGIC) {
      if (offset + 8 > buffer.length) break;
      const skipSize = buffer.readUInt32LE(offset + 4);
      const next = offset + 8 + skipSize;
      if (next > buffer.length) break;
      offset = next;
      continue;
    }
    if (magic !== ZSTD_MAGIC) {
      offset++;
      continue;
    }
    const start = offset;
    offset += 4;
    if (offset >= buffer.length) break;
    const descriptor = buffer[offset++];
    const contentSizeFlag = descriptor >> 6;
    const singleSegment = (descriptor >> 5) & 1;
    const hasChecksum = (descriptor >> 2) & 1;
    const dictFlag = descriptor & 3;
    if (!singleSegment) offset++;
    offset += dictFlag === 0 ? 0 : dictFlag === 1 ? 1 : dictFlag === 2 ? 2 : 4;
    offset += contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : contentSizeFlag === 1 ? 2 : contentSizeFlag === 2 ? 4 : 8;
    let valid = offset <= buffer.length;
    while (valid) {
      if (offset + 3 > buffer.length) { valid = false; break; }
      const header = buffer[offset] | (buffer[offset + 1] << 8) | (buffer[offset + 2] << 16);
      offset += 3;
      const last = header & 1;
      const type = (header >> 1) & 3;
      const size = header >> 3;
      offset += type === 0 || type === 2 ? size : type === 1 ? 1 : 0;
      if (type === 3 || offset > buffer.length) { valid = false; break; }
      if (last) break;
    }
    if (!valid) break;
    if (hasChecksum) offset += 4;
    if (offset > buffer.length) break;
    frames.push(buffer.subarray(start, offset));
  }
  return frames;
}

function* yieldJsonlLines(chunks: Iterable<Buffer>): Generator<JsonObject> {
  let carry: Buffer = Buffer.alloc(0);
  let carryOverflow = false;
  for (const chunk of chunks) {
    let from = 0;
    while (from < chunk.length) {
      const end = chunk.indexOf(10, from);
      const part = chunk.subarray(from, end < 0 ? chunk.length : end);
      if (end < 0) {
        if (!carryOverflow) {
          if (carry.length + part.length > MAX_LINE_BYTES) {
            carry = Buffer.alloc(0);
            carryOverflow = true;
          } else {
            carry = carry.length ? Buffer.concat([carry, part]) : Buffer.from(part);
          }
        }
        break;
      }
      if (!carryOverflow && carry.length + part.length <= MAX_LINE_BYTES) {
        const line = carry.length ? Buffer.concat([carry, part]) : part;
        const record = parseLine(line);
        if (record) yield record;
      }
      carry = Buffer.alloc(0);
      carryOverflow = false;
      from = end + 1;
    }
  }
  if (!carryOverflow && carry.length > 0 && carry.length <= MAX_LINE_BYTES) {
    const record = parseLine(carry);
    if (record) yield record;
  }
}

async function* dshEntries(source: HistorySource, env?: NodeJS.ProcessEnv): AsyncIterable<JsonObject> {
  const handle = await open(source.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    const home = await realpath(sourceHome(source.agent, env));
    if (source.key !== pathKey(home)) throw unsafeSource();
    const selected = await assertPhysicalPath(home, source.path, source.agent);
    if (!stat.isFile() || stat.dev !== selected.dev || stat.ino !== selected.ino) throw unsafeSource();
    if (!stat.size) return;
    if (stat.size > MAX_DSH_ARCHIVE_BYTES) throw new Error("DSH session archive is too large to scan");
    const raw = await handle.readFile();
    const isCompressed = source.path.toLowerCase().endsWith(".zstd");
    function* decodedChunks(): Generator<Buffer> {
      if (!isCompressed) {
        yield raw;
        return;
      }
      let decodedBytes = 0;
      for (const frame of zstdFrames(raw)) {
        const remaining = MAX_DSH_DECOMPRESSED_BYTES - decodedBytes;
        if (remaining <= 0) throw new Error("DSH session archive exceeds maximum decoded size");
        let chunk: Buffer;
        try {
          chunk = zstdDecompressSync(frame, { maxOutputLength: remaining });
        } catch (error) {
          if (errorCode(error) === "ERR_BUFFER_TOO_LARGE") {
            throw new Error("DSH session archive exceeds maximum decoded size");
          }
          throw error;
        }
        decodedBytes += chunk.length;
        yield chunk;
      }
    }
    yield* yieldJsonlLines(decodedChunks());
  } finally {
    await handle.close();
  }
}

function contentText(value: unknown): string | undefined {
  if (!Array.isArray(value)) return string(value);
  return string(value.flatMap((item: unknown) => {
    const block = object(item);
    return ["text", "input_text", "output_text"].includes(String(block.type)) && typeof block.text === "string"
      ? [block.text] : [];
  }).join("\n"));
}

function toolLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    const block = object(item);
    if (block.type === "tool_result") return ["Tool result"];
    if (block.type !== "tool_use" && block.type !== "tool") return [];
    return [toolLabel(block.name ?? block.tool)];
  });
}

function toolLabel(raw: unknown): string {
  const name = string(raw);
  return name && /^[A-Za-z0-9_.:-]{1,120}$/.test(name) ? "Tool: " + name : "Tool call";
}

interface NativeEntry {
  providerSessionId?: string;
  cwd?: string;
  timestamp?: string;
  createdAt?: string;
  title?: string;
  tokens?: number;
  usageId?: string;
  message?: SourceMessage;
  mirrorKind?: "event" | "response";
}

function codexEntry(entry: JsonObject): NativeEntry {
  const payload = object(entry.payload);
  const time = timestamp(entry.timestamp);
  if (entry.type === "session_meta") {
    return {
      providerSessionId: string(payload.id) ?? string(payload.session_id),
      cwd: string(payload.cwd),
      createdAt: timestamp(payload.timestamp) ?? time,
      timestamp: time,
      title: string(payload.title),
    };
  }
  if (entry.type === "event_msg") {
    if (payload.type === "token_count") {
      const usage = object(object(payload.info).total_token_usage);
      return { tokens: tokenCount(usage.total_tokens) ?? tokenCount(usage.input_tokens, usage.output_tokens), timestamp: time };
    }
    if (payload.type === "user_message" || payload.type === "agent_message") {
      const role = payload.type === "user_message" ? "user" : "assistant";
      return { timestamp: time, mirrorKind: "event", message: historyMessage(role, payload.message, time) };
    }
  }
  if (entry.type === "response_item") {
    if (payload.type === "message" && (payload.role === "user" || payload.role === "assistant")) {
      const text = contentText(payload.content);
      // Codex stores injected environment turns with the user role in response_item.
      if (payload.role === "user" && text && /^(?:#\s+AGENTS\.md instructions\b|<environment_context>|<user_instructions>|<permissions instructions>)/i.test(text.trim())) {
        return { timestamp: time };
      }
      return { timestamp: time, mirrorKind: "response", message: historyMessage(payload.role, text, time) };
    }
    if (["function_call", "custom_tool_call", "web_search_call"].includes(String(payload.type))) {
      return { timestamp: time, message: historyMessage("tool", toolLabel(payload.name ?? payload.type), time) };
    }
  }
  return { timestamp: time };
}

function claudeEntry(entry: JsonObject): NativeEntry {
  if (entry.isSidechain || entry.isMeta || entry.isCompactSummary) return {};
  const time = timestamp(entry.timestamp);
  const message = object(entry.message);
  const result: NativeEntry = { providerSessionId: string(entry.sessionId), cwd: string(entry.cwd), timestamp: time };
  if (entry.type === "custom-title") result.title = string(entry.customTitle);
  if (entry.type === "user" || entry.type === "assistant") {
    const text = contentText(message.content);
    const tools = toolLabels(message.content);
    if (text) result.message = historyMessage(entry.type, text, time);
    else if (tools.length) result.message = historyMessage("tool", tools.join("\n"), time);
  }
  if (entry.type === "assistant" && message.model !== "<synthetic>") {
    const usage = object(message.usage);
    result.tokens = tokenCount(
      usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens,
    );
    result.usageId = string(message.id);
  }
  return result;
}

function piEntry(entry: JsonObject): NativeEntry {
  const time = timestamp(entry.timestamp);
  if (entry.type === "session") {
    return {
      providerSessionId: string(entry.id),
      cwd: string(entry.cwd),
      createdAt: time ?? timestamp(entry.createdAt),
      timestamp: time,
    };
  }
  if (entry.type !== "message") return { timestamp: time };
  const message = object(entry.message);
  const role = message.role;
  const result: NativeEntry = { timestamp: time };
  if (role === "user" || role === "assistant") {
    const text = contentText(message.content);
    const tools = Array.isArray(message.content) ? message.content.flatMap((item: unknown) => {
      const block = object(item);
      return block.type === "toolCall" || block.type === "tool_use" || block.type === "tool"
        ? [toolLabel(block.name ?? block.tool)] : [];
    }) : [];
    if (text) result.message = historyMessage(role, text, time);
    else if (tools.length) result.message = historyMessage("tool", tools.join("\n"), time);
    if (role === "assistant") {
      const usage = object(message.usage);
      result.tokens = tokenCount(usage.input, usage.output, usage.cacheRead, usage.cacheWrite)
        ?? tokenCount(usage.inputTokens, usage.outputTokens, usage.cacheRead, usage.cacheWrite)
        ?? tokenCount(usage.totalTokens);
      result.usageId = string(message.id);
    }
  } else if (role === "toolResult" || role === "tool") {
    const text = contentText(message.content);
    if (text) result.message = historyMessage("tool", toolLabel(message.toolName ?? message.name ?? "tool") + "\n" + text, time);
  }
  return result;
}

function dshEntry(entry: JsonObject): NativeEntry {
  const time = timestamp(entry.time);
  const data = object(entry.data);
  if (entry.type === "session") {
    return {
      providerSessionId: string(entry.id),
      cwd: string(entry.cwd),
      createdAt: time ?? timestamp(entry.createdAt),
      timestamp: time,
    };
  }
  if (entry.type === "session/title") return { title: string(data.title), timestamp: time };
  if (entry.type === "user/message") {
    const kind = string(object(data.source).kind);
    // Runtime context, approvals and memory snapshots are injected, not typed by the user.
    if (kind && kind !== "user") return { timestamp: time };
    const text = contentText(data.content);
    return { timestamp: time, message: text ? historyMessage("user", text, time) : undefined };
  }
  if (entry.type === "assistant/message") {
    const message = object(data.message);
    const text = contentText(message.content);
    const tools = Array.isArray(message.content) ? message.content.flatMap((item: unknown) => {
      const block = object(item);
      return block.type === "tool-call" || block.type === "toolCall" || block.type === "tool_use"
        ? [toolLabel(block.name ?? block.tool)] : [];
    }) : [];
    if (text) return { timestamp: time, message: historyMessage("assistant", text, time) };
    if (tools.length) return { timestamp: time, message: historyMessage("tool", tools.join("\n"), time) };
  }
  return { timestamp: time };
}

function messagePage(messages: SourceMessage[], total: number, limit: number) {
  const nextBefore = total - limit;
  return { messages, nextBefore: nextBefore > 0 ? nextBefore : undefined, totalCount: total };
}

function jsonlParser(agent: JsonlHistoryAgent) {
  return agent === "codex" ? codexEntry : agent === "claude" ? claudeEntry : agent === "pi" ? piEntry : dshEntry;
}

function jsonlFilenameId(agent: JsonlHistoryAgent, basename: string) {
  // Claude rows can reference another session. The native filename is the main session ID.
  if (agent === "claude") return basename;
  if (agent === "codex" || agent === "pi") return basename.match(/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i)?.[1];
}

export function readRemoteJsonlMetadata(agent: JsonlHistoryAgent, basename: string, content: Buffer) {
  const parse = jsonlParser(agent);
  const filenameId = jsonlFilenameId(agent, basename);
  let providerSessionId: string | undefined;
  let cwd: string | undefined;
  let title: string | undefined;
  let firstPrompt: string | undefined;
  for (const raw of yieldJsonlLines([content])) {
    const entry = parse(raw);
    if (entry.providerSessionId && filenameId && entry.providerSessionId.toLowerCase() !== filenameId.toLowerCase()) continue;
    if (providerSessionId && entry.providerSessionId && entry.providerSessionId !== providerSessionId) continue;
    providerSessionId ??= entry.providerSessionId;
    if (!providerSessionId) continue;
    cwd ??= entry.cwd;
    if (entry.title) title = preview(redact(entry.title));
    if (entry.message?.role === "user") firstPrompt ??= preview(entry.message.content);
  }
  return { providerSessionId: providerSessionId ?? filenameId ?? basename, cwd, title: title ?? firstPrompt, firstPrompt };
}

async function readJsonl(
  agent: JsonlHistoryAgent,
  basename: string,
  entries: AsyncIterable<JsonObject> | Iterable<JsonObject>,
  updatedAt: string,
  page?: { providerSessionId: string; before?: number; limit: number },
) {
  let providerSessionId: string | undefined;
  let title: string | undefined;
  let cwd: string | undefined;
  let createdAt: string | undefined;
  let mostRecentAt: string | undefined;
  let firstPrompt: string | undefined;
  let lastMessagePreview: string | undefined;
  let messageCount = 0;
  let totalTokens: number | undefined;
  const claudeUsage = new Map<string, number>();
  const messages: SourceMessage[] = [];
  let previous: NativeEntry | undefined;
  const parse = jsonlParser(agent);
  const filenameId = jsonlFilenameId(agent, basename);
  for await (const raw of entries) {
    const entry = parse(raw);
    if (entry.providerSessionId && filenameId && entry.providerSessionId.toLowerCase() !== filenameId.toLowerCase()) continue;
    if (providerSessionId && entry.providerSessionId && entry.providerSessionId !== providerSessionId) continue;
    providerSessionId ??= entry.providerSessionId;
    if (page && providerSessionId && providerSessionId !== page.providerSessionId) break;
    if (!providerSessionId) continue;
    cwd ??= entry.cwd;
    if (entry.title) title = preview(redact(entry.title));
    createdAt ??= entry.createdAt ?? entry.timestamp;
    if (entry.timestamp && (!mostRecentAt || entry.timestamp > mostRecentAt)) mostRecentAt = entry.timestamp;
    if (!page && entry.tokens !== undefined) {
      if (agent === "codex") totalTokens = entry.tokens;
      else {
        const prior = entry.usageId ? claudeUsage.get(entry.usageId) ?? 0 : 0;
        if (entry.usageId) claudeUsage.set(entry.usageId, Math.max(prior, entry.tokens));
        totalTokens = (totalTokens ?? 0) + Math.max(0, entry.tokens - prior);
      }
    }
    if (!entry.message) continue;
    if (entry.mirrorKind && previous?.mirrorKind && entry.mirrorKind !== previous.mirrorKind &&
      entry.message.role === previous.message?.role && entry.message.content === previous.message.content) {
      // A response_item and event_msg often mirror the same Codex conversation turn.
      previous = undefined;
      continue;
    }
    if (entry.message.role !== "tool") previous = entry;
    if (page?.before !== undefined && messageCount >= page.before) break;
    messageCount += 1;
    if (page) {
      messages.push(entry.message);
      if (messages.length > page.limit) messages.shift();
    } else {
      if (entry.message.role === "user") firstPrompt ??= preview(entry.message.content);
      if (entry.message.role !== "tool") lastMessagePreview = preview(entry.message.content);
    }
  }
  if (!providerSessionId || (page && providerSessionId !== page.providerSessionId)) throw new Error("Session metadata missing from native transcript");
  const session: SourceSession = {
    providerSessionId, title: title ?? firstPrompt ?? providerSessionId, firstPrompt, lastMessagePreview,
    cwd, createdAt, updatedAt: mostRecentAt ?? updatedAt, messageCount, totalTokens,
  };
  return { session, messages };
}

function localJsonlEntries(source: HistorySource, env?: NodeJS.ProcessEnv) {
  return source.agent === "dsh" ? dshEntries(source, env) : jsonlEntries(source, env);
}

export async function readRemoteJsonlMessages(
  agent: JsonlHistoryAgent,
  basename: string,
  content: Uint8Array,
  providerSessionId: string,
  cwd: string | undefined,
  before: number | undefined,
  limit: number,
) {
  const bytes = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  const { session, messages } = await readJsonl(agent, basename, yieldJsonlLines([bytes]), "", {
    providerSessionId, before, limit,
  });
  const parsedCwd = session.cwd ?? readRemoteJsonlMetadata(agent, basename, bytes.subarray(0, 16384)).cwd;
  if (cwd !== undefined && parsedCwd !== cwd) throw new Error("History source changed since the last scan");
  return messagePage(messages, session.messageCount, limit);
}

type SqliteRow = Record<string, unknown>;

function hasTable(db: SqliteDatabase, table: string) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function tableColumns(db: SqliteDatabase, table: "session" | "session_message" | "message") {
  return new Set(db.prepare("PRAGMA table_info(" + table + ")").all().map((column) => String(column.name)));
}

function sqliteReader(db: SqliteDatabase) {
  const v2Columns = tableColumns(db, "session_message");
  const v1Columns = tableColumns(db, "message");
  const canRead = (columns: Set<string>) => ["id", "session_id", "time_created", "data"].every((name) => columns.has(name));
  const modern = canRead(v2Columns) && v2Columns.has("type") ? db.prepare(
    "SELECT id, type AS role, time_created, CASE WHEN length(data) <= ? THEN data END AS data FROM session_message " +
    "WHERE session_id = ? AND type IN ('user','assistant','tool') ORDER BY " +
    (v2Columns.has("seq") ? "seq, " : "") + "time_created, id",
  ) : undefined;
  const legacy = canRead(v1Columns) ? db.prepare(
    "SELECT id, time_created, CASE WHEN json_valid(data) THEN json_extract(data, '$.role') END AS role, " +
    "CASE WHEN length(data) <= ? THEN data END AS data FROM message WHERE session_id = ? ORDER BY time_created, id",
  ) : undefined;
  const modernParts = hasTable(db, "session_part") ? db.prepare(
    "SELECT type, CASE WHEN length(data) <= ? THEN data END AS data FROM session_part " +
    "WHERE session_id = ? AND message_id = ? AND type IN ('text','tool') ORDER BY ordinal",
  ) : undefined;
  const legacyParts = hasTable(db, "part") ? db.prepare(
    "SELECT CASE WHEN length(data) <= ? THEN data END AS data FROM part WHERE message_id = ? ORDER BY id",
  ) : undefined;

  function* messages(sessionId: string) {
    let found = false;
    for (const row of modern?.iterate(MAX_LINE_BYTES, sessionId) ?? []) {
      found = true;
      yield { row, parts: () => modernParts?.iterate(MAX_LINE_BYTES, sessionId, String(row.id)) };
    }
    if (!found) {
      for (const row of legacy?.iterate(MAX_LINE_BYTES, sessionId) ?? []) {
        yield { row, parts: () => legacyParts?.iterate(MAX_LINE_BYTES, String(row.id)) };
      }
    }
  }
  return messages;
}

function openCodeMessage(row: SqliteRow, parts: () => Iterable<SqliteRow> | undefined) {
  if (row.role !== "user" && row.role !== "assistant" && row.role !== "tool") return {};
  const data = typeof row.data === "string" ? json(row.data) : undefined;
  const content = data?.content;
  let text = string(data?.text) ?? contentText(content);
  const tools = toolLabels(content);
  if (!text && !tools.length) {
    for (const part of parts() ?? []) {
      if (typeof part.data !== "string") continue;
      const block = json(part.data);
      if (!block) continue;
      const kind = part.type ?? block.type;
      if (kind === "text" && typeof block.text === "string") {
        text = text ? text + "\n" + block.text : block.text;
        if (text.length > MAX_LINE_BYTES) break;
      }
      if (kind === "tool" && tools.length < 20) tools.push(toolLabel(block.tool ?? block.name));
    }
  }
  const tokens = object(data?.tokens);
  const count = tokenCount(tokens.total) ?? tokenCount(tokens.input, tokens.output, tokens.reasoning);
  return {
    message: text ? historyMessage(row.role, text, row.time_created)
      : tools.length ? historyMessage("tool", tools.join("\n"), row.time_created) : undefined,
    tokens: count,
  };
}

function openCodeSessions(db: SqliteDatabase, updatedAt: string): SourceSession[] {
  const columns = tableColumns(db, "session");
  if (!columns.has("id") || !columns.has("directory")) throw new Error("Unsupported OpenCode session database schema");
  const optionalColumns = ["title", "time_created", "time_updated", "tokens_input", "tokens_output", "tokens_reasoning"]
    .filter((name) => columns.has(name));
  const select = ["id", "directory", ...optionalColumns].join(", ");
  const messages = sqliteReader(db);
  const sessions: SourceSession[] = [];
  for (const row of db.prepare("SELECT " + select + " FROM session").iterate()) {
    const providerSessionId = string(row.id);
    if (!providerSessionId) continue;
    let firstPrompt: string | undefined;
    let lastMessagePreview: string | undefined;
    let messageCount = 0;
    let transcriptTokens: number | undefined;
    const totalTokens = tokenCount(row.tokens_input, row.tokens_output, row.tokens_reasoning);
    for (const { row: event, parts } of messages(providerSessionId)) {
      const decoded = openCodeMessage(event, parts);
      if (totalTokens === undefined && decoded.tokens !== undefined) transcriptTokens = (transcriptTokens ?? 0) + decoded.tokens;
      if (!decoded.message) continue;
      messageCount++;
      if (decoded.message.role === "user") firstPrompt ??= preview(decoded.message.content);
      if (decoded.message.role !== "tool") lastMessagePreview = preview(decoded.message.content);
    }
    const title = string(row.title);
    sessions.push({
      providerSessionId, title: title ? preview(redact(title)) : firstPrompt ?? providerSessionId,
      cwd: string(row.directory), createdAt: timestamp(row.time_created), updatedAt: timestamp(row.time_updated) ?? updatedAt,
      messageCount, totalTokens: totalTokens ?? transcriptTokens, firstPrompt, lastMessagePreview,
    });
  }
  return sessions;
}

function fileUriPath(uri: unknown): string | undefined {
  if (typeof uri !== "string" || !uri.startsWith("file:")) return undefined;
  try {
    const parsed = new URL(uri);
    const decoded = decodeURIComponent(parsed.pathname);
    const pathname = process.platform === "win32" && /^\/[A-Za-z]:/.test(decoded)
      ? decoded.slice(1) : decoded;
    return path.normalize(pathname);
  } catch {
    return undefined;
  }
}

function antigravityTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string") return timestamp(value);
  const normalized = value.trim().replace(/^(\d{4}-\d{2}-\d{2}) /, "$1T").replace(/(\.\d{3})\d+/, "$1");
  return timestamp(normalized);
}

function antigravityAppDataDir(kind?: "app" | "cli"): "antigravity" | "antigravity-cli" {
  return kind === "app" ? "antigravity" : "antigravity-cli";
}

function isSafeAntigravitySessionId(id: string): boolean {
  return id.length > 0 && id.length <= MAX_BASENAME_CHARS && id !== "." && id !== ".." && /^[A-Za-z0-9._-]+$/.test(id);
}

function extractAntigravityUserText(raw: string): string {
  const trimmed = raw.trim();
  const startTag = "<USER_REQUEST>";
  const endTag = "</USER_REQUEST>";
  if (trimmed.startsWith(startTag)) {
    const end = trimmed.lastIndexOf(endTag);
    if (end > startTag.length) {
      const inner = trimmed.slice(startTag.length, end).trim();
      if (inner) return inner;
    }
  }
  return trimmed;
}

async function resolveAntigravityTranscriptPath(
  home: string,
  providerSessionId: string,
): Promise<{ filename: string; stat: Awaited<ReturnType<typeof lstat>> } | undefined> {
  if (!isSafeAntigravitySessionId(providerSessionId)) return undefined;
  const parts = ["brain", providerSessionId, ".system_generated", "logs", "transcript.jsonl"];
  let candidate = home;
  try {
    let fileStat: Awaited<ReturnType<typeof lstat>> | undefined;
    for (const [index, part] of parts.entries()) {
      candidate = path.join(candidate, part);
      const stat = await lstat(candidate);
      const isFile = index === parts.length - 1;
      if (stat.isSymbolicLink() || (isFile ? !stat.isFile() : !stat.isDirectory())) return undefined;
      if (isFile) fileStat = stat;
    }
    if (!fileStat) return undefined;
    const brainPrefix = pathKey(path.join(home, "brain")) + path.sep;
    const resolved = pathKey(await realpath(candidate));
    if (resolved !== pathKey(candidate) || !resolved.startsWith(brainPrefix)) return undefined;
    return { filename: candidate, stat: fileStat };
  } catch {
    return undefined;
  }
}

async function readAntigravityTranscript(
  home: string,
  providerSessionId: string,
  before: number | undefined,
  limit: number,
): Promise<{ messages: SourceMessage[]; nextBefore?: number; totalCount: number } | undefined> {
  const initial = await resolveAntigravityTranscriptPath(home, providerSessionId);
  if (!initial) return undefined;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(initial.filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = await handle.stat();
    const verified = await resolveAntigravityTranscriptPath(home, providerSessionId);
    if (
      !stat.isFile() ||
      !verified ||
      stat.dev !== verified.stat.dev ||
      stat.ino !== verified.stat.ino ||
      stat.size === 0 ||
      stat.size > MAX_ANTIGRAVITY_TRANSCRIPT_BYTES
    ) {
      return undefined;
    }
    const messages: SourceMessage[] = [];
    let total = 0;
    let foundAny = false;
    let stopped = false;
    let remaining = stat.size;
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let fragments: Buffer[] = [];
    let lineLength = 0;
    let skipping = false;
    const processLine = (line: Buffer) => {
      const entry = parseLine(line);
      if (!entry) return;
      let msg: SourceMessage | undefined;
      if (entry.source === "USER_EXPLICIT" && entry.type === "USER_INPUT") {
        const raw = string(entry.content);
        if (raw) msg = historyMessage("user", extractAntigravityUserText(raw), antigravityTimestamp(entry.created_at));
      } else if (entry.source === "MODEL" && entry.type === "PLANNER_RESPONSE") {
        msg = historyMessage("assistant", entry.content, antigravityTimestamp(entry.created_at));
      }
      if (!msg) return;
      foundAny = true;
      if (before !== undefined && total >= before) {
        stopped = true;
        return;
      }
      total += 1;
      if (limit > 0) {
        messages.push(msg);
        if (messages.length > limit) messages.shift();
      }
    };
    while (!stopped && remaining > 0) {
      const toRead = Math.min(chunk.length, remaining);
      const { bytesRead } = await handle.read(chunk, 0, toRead, null);
      if (bytesRead === 0) break;
      remaining -= bytesRead;
      let start = 0;
      while (!stopped && start < bytesRead) {
        const newline = chunk.indexOf(10, start);
        const hasNewline = newline !== -1 && newline < bytesRead;
        const end = hasNewline ? newline : bytesRead;
        const slice = chunk.subarray(start, end);
        if (skipping) {
          if (hasNewline) skipping = false;
        } else if (lineLength + slice.length > MAX_LINE_BYTES) {
          fragments = [];
          lineLength = 0;
          if (!hasNewline) skipping = true;
        } else if (hasNewline) {
          const line = fragments.length === 0 ? slice : Buffer.concat([...fragments, slice], lineLength + slice.length);
          fragments = [];
          lineLength = 0;
          processLine(line);
        } else if (slice.length > 0) {
          fragments.push(Buffer.from(slice));
          lineLength += slice.length;
        }
        start = hasNewline ? newline + 1 : bytesRead;
      }
    }
    if (!stopped && !skipping && lineLength > 0) {
      const line = fragments.length === 1 ? fragments[0]! : Buffer.concat(fragments, lineLength);
      processLine(line);
    }
    return foundAny ? messagePage(messages, total, limit) : undefined;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function antigravitySessions(db: SqliteDatabase, updatedAt: string, kind?: "app" | "cli"): SourceSession[] {
  if (!hasTable(db, "conversation_summaries")) throw new Error("Unsupported Antigravity session database schema");
  const columns = new Set(db.prepare("PRAGMA table_info(conversation_summaries)").all().map((column) => String(column.name)));
  if (!columns.has("conversation_id") || !columns.has("workspace_uris")) {
    throw new Error("Unsupported Antigravity session database schema");
  }
  const optional = [
    "title", "preview", "step_count", "last_modified_time", "last_user_input_time",
    "app_data_dir", "non_top_level", "nesting_depth", "parent_conversation_id",
  ].filter((name) => columns.has(name));
  const select = ["conversation_id", "workspace_uris", ...optional].join(", ");
  const expectedAppDataDir = antigravityAppDataDir(kind);
  const sessions: SourceSession[] = [];
  for (const row of db.prepare("SELECT " + select + " FROM conversation_summaries").iterate()) {
    if (columns.has("app_data_dir") && row.app_data_dir !== expectedAppDataDir) continue;
    if (columns.has("non_top_level") && row.non_top_level != null && Number(row.non_top_level) !== 0) continue;
    if (columns.has("nesting_depth") && row.nesting_depth != null && Number(row.nesting_depth) > 0) continue;
    if (columns.has("parent_conversation_id") && string(row.parent_conversation_id)) continue;
    const providerSessionId = string(row.conversation_id);
    if (!providerSessionId) continue;
    let cwd: string | undefined;
    if (typeof row.workspace_uris === "string") {
      try {
        const uris = JSON.parse(row.workspace_uris) as unknown;
        if (Array.isArray(uris)) cwd = uris.map(fileUriPath).find(Boolean);
      } catch { /* ignore malformed workspace list */ }
    }
    const previewText = string(row.preview);
    const title = string(row.title);
    const updated = antigravityTimestamp(row.last_modified_time) ?? antigravityTimestamp(row.last_user_input_time) ?? updatedAt;
    sessions.push({
      providerSessionId,
      title: title ? preview(redact(title)) : previewText ? preview(redact(previewText)) : providerSessionId,
      cwd,
      createdAt: antigravityTimestamp(row.last_user_input_time),
      updatedAt: updated,
      firstPrompt: previewText ? preview(redact(previewText)) : undefined,
      lastMessagePreview: previewText ? preview(redact(previewText)) : undefined,
      messageCount: typeof row.step_count === "number" && row.step_count >= 0 ? row.step_count : 0,
      ...(kind === "app" ? { nativeResumeSupported: false } : {}),
    });
  }
  return sessions;
}

function assertAntigravitySession(db: SqliteDatabase, providerSessionId: string, kind?: "app" | "cli"): Record<string, unknown> {
  if (!hasTable(db, "conversation_summaries")) throw new Error("Unsupported Antigravity session database schema");
  const columns = new Set(db.prepare("PRAGMA table_info(conversation_summaries)").all().map((column) => String(column.name)));
  const select = columns.has("app_data_dir")
    ? "conversation_id, last_modified_time, app_data_dir"
    : "conversation_id, last_modified_time";
  const known = db.prepare(`SELECT ${select} FROM conversation_summaries WHERE conversation_id = ?`)
    .get(providerSessionId) as Record<string, unknown> | undefined;
  if (!known) throw new Error("Session metadata missing from native transcript");
  if (columns.has("app_data_dir") && known.app_data_dir !== antigravityAppDataDir(kind)) {
    throw new Error("Session metadata missing from native transcript");
  }
  return known;
}

function antigravityFtsMessages(db: SqliteDatabase, providerSessionId: string, lastModifiedTime: unknown): SourceMessage[] {
  if (!hasTable(db, "conversations_fts")) return [];
  const messages: SourceMessage[] = [];
  for (const row of db.prepare(`SELECT user_body, agent_body FROM conversations_fts
    WHERE conversation_id = ? AND chunk_index >= 0 ORDER BY chunk_index`).iterate(providerSessionId)) {
    const time = antigravityTimestamp(lastModifiedTime);
    const user = historyMessage("user", row.user_body, time);
    if (user) messages.push(user);
    const assistant = historyMessage("assistant", row.agent_body, time);
    if (assistant) messages.push(assistant);
  }
  return messages;
}

function withOpenCodeDatabase<T>(filename: string, read: (db: SqliteDatabase) => T): T {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=250; PRAGMA query_only=ON;");
    return read(db);
  } finally {
    db.close();
  }
}

export async function scanHistorySource(source: HistorySource, env?: NodeJS.ProcessEnv): Promise<SourceSession[]> {
  // Shared SQLite databases can be checkpointed or have their WAL sidecar
  // created while we read a consistent snapshot, so their stat fingerprint is
  // advisory rather than a hard gate. The path is still validated twice.
  const stable = source.agent !== "opencode" && source.agent !== "antigravity";
  const checked = await checkedFingerprint(source, env);
  if (stable && checked.fingerprint !== source.fingerprint) {
    throw new Error("History source changed after discovery. Refresh the index to retry.");
  }
  const updatedAt = (await lstat(source.path)).mtime.toISOString();
  const sessions = source.agent === "opencode"
    ? withOpenCodeDatabase(source.path, (db) => openCodeSessions(db, updatedAt))
    : source.agent === "antigravity"
      ? withOpenCodeDatabase(source.path, (db) => antigravitySessions(db, updatedAt, checked.kind))
      : [(await readJsonl(source.agent, path.parse(source.path).name, localJsonlEntries(source, env), updatedAt)).session];
  if (stable && (await checkedFingerprint(source, env)).fingerprint !== source.fingerprint) {
    throw new Error("History source changed while being indexed. Refresh the index to retry.");
  }
  return sessions;
}

export async function readHistoryMessages(
  source: HistorySource,
  providerSessionId: string,
  before: number | undefined,
  limit: number,
  env?: NodeJS.ProcessEnv,
): Promise<{ messages: SourceMessage[]; nextBefore?: number; totalCount: number }> {
  const checked = await checkedFingerprint(source, env);
  if (source.agent !== "opencode" && source.agent !== "antigravity") {
    const { session, messages } = await readJsonl(
      source.agent, path.parse(source.path).name, localJsonlEntries(source, env), "", { providerSessionId, before, limit },
    );
    return messagePage(messages, session.messageCount, limit);
  }
  if (source.agent === "antigravity") {
    const known = withOpenCodeDatabase(source.path, (db) => assertAntigravitySession(db, providerSessionId, checked.kind));
    const fromTranscript = await readAntigravityTranscript(checked.home, providerSessionId, before, limit);
    const page = fromTranscript ?? (() => {
      const all = withOpenCodeDatabase(source.path, (db) => antigravityFtsMessages(db, providerSessionId, known.last_modified_time));
      const selected = before !== undefined ? all.slice(0, before) : all;
      return messagePage(selected.slice(-limit), selected.length, limit);
    })();
    await assertHistorySource(source, env);
    return page;
  }
  const page = withOpenCodeDatabase(source.path, (db) => {
    if (!db.prepare("SELECT 1 FROM session WHERE id = ?").get(providerSessionId)) {
      throw new Error("Session metadata missing from native transcript");
    }
    const messages: SourceMessage[] = [];
    let total = 0;
    for (const { row, parts } of sqliteReader(db)(providerSessionId)) {
      if (before !== undefined && total >= before) break;
      const { message } = openCodeMessage(row, parts);
      if (!message) continue;
      total++;
      messages.push(message);
      if (messages.length > limit) messages.shift();
    }
    return messagePage(messages, total, limit);
  });
  await assertHistorySource(source, env);
  return page;
}

