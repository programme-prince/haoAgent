import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type {
  WorkspaceFileSearchEngine,
  WorkspaceFileSearchFileResult,
  WorkspaceFileSearchMatch,
  WorkspaceFileSearchRequest,
  WorkspaceFileSearchResult,
} from "@haoagent/shared";
import { MAX_WORKSPACE_SEARCH_RESULTS } from "@haoagent/shared";
import {
  WORKSPACE_ALWAYS_IGNORED,
  globToRegExp,
  listWorkspaceFiles,
} from "./workspace-file-list.js";
import type { WorkspaceFs } from "./workspace-fs.js";

const DEFAULT_MAX_RESULTS = 500;
const MAX_FILES_WITH_MATCHES = 200;
const MAX_QUERY_LENGTH = 256;
const MAX_GLOB_PATTERNS = 32;
const MAX_GLOB_LENGTH = 256;
const MAX_LINE_CHARS = 300;
const MAX_STDERR_BYTES = 4096;
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_FALLBACK_FILE_BYTES = 1024 * 1024;
const FALLBACK_MAX_FILES = 20_000;
const DEFAULT_TIME_BUDGET_MS = 8_000;
const BINARY_SNIFF_BYTES = 8192;

export type WorkspaceSearchErrorCode =
  | "empty_query"
  | "invalid_query"
  | "invalid_regex"
  | "invalid_scope"
  | "unsupported"
  | "failed"
  | "cancelled";

export class WorkspaceSearchError extends Error {
  constructor(readonly code: WorkspaceSearchErrorCode, message: string) {
    super(message);
    this.name = "WorkspaceSearchError";
  }
}

class RipgrepUnavailableError extends Error {}
class RegexWorkerTimeoutError extends Error {}
class RegexWorkerCancelledError extends Error {}

export interface RipgrepCommand {
  command: string;
  prefixArgs?: string[];
}

export interface WorkspaceSearchDeps {
  /** Override ripgrep discovery; `null` forces the built-in scanner. */
  ripgrep?: RipgrepCommand | null;
  spawnFn?: typeof spawn;
}

export interface WorkspaceSearchOptions extends WorkspaceFileSearchRequest {
  /** Internal soft time budget (ms); not exposed on the HTTP route. */
  timeBudgetMs?: number;
  signal?: AbortSignal;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch) && /[A-Za-z0-9_]/.test(ch as string);
}

// ── Glob handling (shared by ripgrep include/exclude and the Node fallback) ──

function expandBraces(pattern: string, depth = 0): string[] {
  if (depth > 4) return [pattern];
  const open = pattern.indexOf("{");
  if (open < 0) return [pattern];
  let level = 0;
  let close = -1;
  for (let i = open; i < pattern.length; i += 1) {
    if (pattern[i] === "{") level += 1;
    else if (pattern[i] === "}") {
      level -= 1;
      if (level === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0) return [pattern];
  const inner = pattern.slice(open + 1, close);
  const parts: string[] = [];
  let current = "";
  let nested = 0;
  for (const ch of inner) {
    if (ch === "{") nested += 1;
    if (ch === "}") nested -= 1;
    if (ch === "," && nested === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  parts.push(current);
  if (parts.length < 2) {
    return expandBraces(pattern.slice(0, open) + inner + pattern.slice(close + 1), depth + 1);
  }
  const out: string[] = [];
  for (const part of parts) {
    for (const expanded of expandBraces(pattern.slice(0, open) + part + pattern.slice(close + 1), depth + 1)) {
      out.push(expanded);
      if (out.length >= 32) return out.slice(0, 32);
    }
  }
  return out;
}

interface CompiledGlob {
  raw: string;
  regexes: RegExp[];
  basenameOnly: boolean;
}

function normalizeGlobPattern(raw: string): string {
  let value = raw.trim().replace(/\\/g, "/");
  while (value.startsWith("./")) value = value.slice(2);
  if (value.startsWith("/")) value = value.slice(1);
  return value;
}

/** Mirrors the glob syntax ripgrep rejects up front so both engines reject the same bad patterns. */
function hasBalancedGlobSyntax(pattern: string): boolean {
  let braceDepth = 0;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end < 0) return false;
      i = end;
    } else if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}") {
      if (braceDepth > 0) braceDepth -= 1;
    }
  }
  return braceDepth === 0;
}

function compileGlob(pattern: string): CompiledGlob | null {
  const raw = normalizeGlobPattern(pattern);
  if (!raw || !hasBalancedGlobSyntax(raw)) return null;
  const regexes: RegExp[] = [];
  for (const expanded of expandBraces(raw)) {
    try {
      regexes.push(globToRegExp(expanded));
    } catch {
      // Skip malformed character classes but keep the remaining globs usable.
    }
  }
  if (regexes.length === 0) return null;
  return { raw, regexes, basenameOnly: !raw.includes("/") };
}

function matchesGlob(glob: CompiledGlob, relPath: string): boolean {
  const target = glob.basenameOnly ? relPath.slice(relPath.lastIndexOf("/") + 1) : relPath;
  return glob.regexes.some((regex) => regex.test(target));
}

function splitGlobInput(value: string): string[] {
  const out: string[] = [];
  let current = "";
  let braceDepth = 0;
  for (const ch of value) {
    if (ch === "{") braceDepth += 1;
    else if (ch === "}" && braceDepth > 0) braceDepth -= 1;
    if ((ch === "," || ch === "\n" || ch === "\r") && braceDepth === 0) {
      out.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  out.push(current);
  return out;
}

function normalizeGlobList(value: string | string[] | undefined): string[] {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? splitGlobInput(value) : [];
  const out: string[] = [];
  for (const item of raw) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.length > MAX_GLOB_LENGTH) {
      throw new WorkspaceSearchError("invalid_query", "glob pattern is too long");
    }
    if (/[\x00-\x1f\x7f]/.test(trimmed) || !compileGlob(trimmed)) {
      throw new WorkspaceSearchError("invalid_query", "invalid glob pattern");
    }
    out.push(trimmed);
    if (out.length > MAX_GLOB_PATTERNS) {
      throw new WorkspaceSearchError("invalid_query", "too many glob patterns");
    }
  }
  return out;
}

// ── Ripgrep discovery (PATH / env / bundled / common install locations) ──

export interface RipgrepDiscoveryOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  isExecutable?: (candidate: string) => boolean;
  extraDirs?: string[];
}

/** Finds a ripgrep executable without assuming any machine-specific path. */
export function discoverRipgrep(options: RipgrepDiscoveryOptions = {}): string | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exeName = platform === "win32" ? "rg.exe" : "rg";
  const isExecutable =
    options.isExecutable ??
    ((candidate: string) => {
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) return false;
        if (platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  const seen = new Set<string>();
  const check = (candidate: string | undefined | null): string | null => {
    if (!candidate) return null;
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) return null;
    seen.add(resolved);
    return isExecutable(resolved) ? resolved : null;
  };

  const override = env.HAOAGENT_RIPGREP_PATH?.trim();
  if (override) {
    const hit = check(override);
    if (hit) return hit;
  }

  const dirs: string[] = [];
  const explicitDir = env.HAOAGENT_RIPGREP_DIR?.trim();
  if (explicitDir) dirs.push(explicitDir);
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    dirs.push(
      path.resolve(here, "../resources/ripgrep"),
      path.resolve(here, "../../resources/ripgrep"),
      path.resolve(here, "../../../resources/ripgrep"),
    );
    const resourceDir = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    if (resourceDir) dirs.push(path.join(resourceDir, "ripgrep"));
  } catch {
    // import.meta.url is unavailable in some bundled contexts; keep probing generic locations.
  }
  if (options.extraDirs) dirs.push(...options.extraDirs);
  for (const dir of dirs) {
    const hit = check(path.join(dir, exeName));
    if (hit) return hit;
  }

  const pathVar = env.PATH ?? env.Path ?? "";
  const delimiter = platform === "win32" ? ";" : ":";
  for (const dir of pathVar.split(delimiter)) {
    if (!dir.trim()) continue;
    const hit = check(path.join(dir.trim(), exeName));
    if (hit) return hit;
  }

  const home = env.USERPROFILE || env.HOME || os.homedir();
  const common: string[] = [];
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || (home ? path.join(home, "AppData", "Local") : "");
    const programFiles = env.ProgramFiles || env.PROGRAMFILES || "";
    const programData = env.ProgramData || env.PROGRAMDATA || "";
    if (localAppData) {
      common.push(path.join(localAppData, "Microsoft", "WinGet", "Links"));
      common.push(path.join(localAppData, "Programs", "ripgrep"));
    }
    if (home) {
      common.push(path.join(home, "scoop", "shims"));
      common.push(path.join(home, ".cargo", "bin"));
      common.push(path.join(home, ".local", "bin"));
    }
    if (programFiles) common.push(path.join(programFiles, "ripgrep"));
    if (programData) common.push(path.join(programData, "chocolatey", "bin"));
  } else if (platform === "darwin") {
    common.push("/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin", "/usr/bin");
    if (home) common.push(path.join(home, ".cargo", "bin"), path.join(home, ".local", "bin"));
  } else {
    common.push("/usr/bin", "/usr/local/bin", "/snap/bin");
    if (home) common.push(path.join(home, ".cargo", "bin"), path.join(home, ".local", "bin"));
  }
  for (const dir of common) {
    const hit = check(path.join(dir, exeName));
    if (hit) return hit;
  }
  return null;
}

// ── Request validation ──

interface NormalizedSearch {
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
  include: string[];
  exclude: string[];
  maxResults: number;
  scopeRel: string;
  rootAbs: string;
}

function realPathInsideRoot(root: string, candidate: string): boolean {
  if (candidate === root) return true;
  const rootWithSep = root === "/" ? "/" : `${root}/`;
  return candidate.startsWith(rootWithSep);
}

async function resolveScope(
  fsImpl: WorkspaceFs,
  rootDir: string,
  rawScope: string | undefined,
): Promise<{ rootAbs: string; scopeRel: string; scopeAbs: string }> {
  let rootAbs: string;
  if (fsImpl.kind === "remote") {
    rootAbs = stripTrailingSlashes(rootDir) || "/";
  } else {
    try {
      rootAbs = await fsImpl.realpath(rootDir);
    } catch {
      rootAbs = "";
    }
  }
  const scope = (rawScope ?? "").trim();
  if (!rootAbs) {
    if (scope) throw new WorkspaceSearchError("invalid_scope", "workspace root does not exist");
    return { rootAbs: "", scopeRel: "", scopeAbs: "" };
  }
  if (!scope || scope === ".") {
    return { rootAbs, scopeRel: "", scopeAbs: rootAbs };
  }
  if (scope.length > 1024 || scope.includes("\\") || /[\x00-\x1f\x7f]/.test(scope)) {
    throw new WorkspaceSearchError("invalid_scope", "scope path is invalid");
  }
  if (scope.startsWith("/") || /^[A-Za-z]:/.test(scope)) {
    throw new WorkspaceSearchError("invalid_scope", "scope path must be relative");
  }
  const parts = stripTrailingSlashes(scope).split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    throw new WorkspaceSearchError("invalid_scope", "scope path must stay inside the workspace");
  }
  const scopeRel = parts.join("/");
  let current = rootAbs;
  for (const part of parts) {
    current = fsImpl.kind === "remote" ? path.posix.join(current, part) : path.join(current, part);
    let stat;
    try {
      stat = await fsImpl.lstat(current);
    } catch {
      throw new WorkspaceSearchError("invalid_scope", "scope directory does not exist");
    }
    if (stat.isSymbolicLink || !stat.isDirectory) {
      throw new WorkspaceSearchError("invalid_scope", "scope must be a real directory inside the workspace");
    }
  }
  try {
    const realRoot = fsImpl.kind === "remote" ? stripTrailingSlashes(rootAbs) || "/" : await fsImpl.realpath(rootAbs);
    const realScope = stripTrailingSlashes(await fsImpl.realpath(current)) || (fsImpl.kind === "remote" ? "/" : "");
    if (fsImpl.kind === "remote") {
      if (!realPathInsideRoot(realRoot, realScope)) {
        throw new WorkspaceSearchError("invalid_scope", "scope resolves outside the workspace");
      }
    } else {
      const rel = path.relative(realRoot, realScope);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new WorkspaceSearchError("invalid_scope", "scope resolves outside the workspace");
      }
    }
  } catch (error) {
    if (error instanceof WorkspaceSearchError) throw error;
    throw new WorkspaceSearchError("invalid_scope", "scope directory is not accessible");
  }
  return { rootAbs, scopeRel, scopeAbs: current };
}

// ── Ripgrep JSON stream parsing ──

function normalizeSearchPath(raw: string): string {
  let value = raw.replace(/\\/g, "/");
  while (value.startsWith("./")) value = value.slice(2);
  if (!value || value.startsWith("/") || /^[A-Za-z]:\//.test(value)) return "";
  if (value.split("/").some((part) => !part || part === "." || part === "..")) return "";
  return value;
}

/** Exported for unit tests that exercise rg JSON parsing without spawning a real rg. */
export function parseRipgrepJsonLine(raw: string): {
  path: string;
  match: WorkspaceFileSearchMatch;
} | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const envelope = parsed as { type?: unknown; data?: Record<string, unknown> } | null;
  if (!envelope || envelope.type !== "match" || !envelope.data) return null;
  const data = envelope.data;
  const pathNode = data.path as { text?: unknown; bytes?: unknown } | undefined;
  const rawPath = typeof pathNode?.text === "string"
    ? pathNode.text
    : typeof pathNode?.bytes === "string"
      ? Buffer.from(pathNode.bytes, "base64").toString("utf8")
      : "";
  const relPath = normalizeSearchPath(rawPath);
  if (!relPath) return null;
  const lineNumber = Number(data.line_number);
  if (!Number.isFinite(lineNumber) || lineNumber < 1) return null;
  const linesNode = data.lines as { text?: unknown; bytes?: unknown } | undefined;
  const lineBuf = typeof linesNode?.bytes === "string"
    ? Buffer.from(linesNode.bytes, "base64")
    : Buffer.from(typeof linesNode?.text === "string" ? linesNode.text : "", "utf8");
  const fullText = lineBuf.toString("utf8");
  let lineText = fullText;
  if (lineText.endsWith("\n")) lineText = lineText.slice(0, -1);
  if (lineText.endsWith("\r")) lineText = lineText.slice(0, -1);
  const submatches = Array.isArray(data.submatches) ? data.submatches : [];
  const first = submatches[0] as { start?: unknown; end?: unknown } | undefined;
  const startByte = Math.max(0, Math.min(Number(first?.start) || 0, lineBuf.length));
  const endByte = Math.max(startByte, Math.min(Number(first?.end) || startByte, lineBuf.length));
  const column = lineBuf.subarray(0, startByte).toString("utf8").length + 1;
  const matched = lineBuf.subarray(startByte, endByte).toString("utf8");
  return {
    path: relPath,
    match: {
      line: Math.floor(lineNumber),
      column: Math.max(1, column),
      length: Math.max(1, matched.length),
      text: lineText.length > MAX_LINE_CHARS ? lineText.slice(0, MAX_LINE_CHARS) : lineText,
    },
  };
}

function buildRipgrepArgs(opts: { query: string; caseSensitive: boolean; wholeWord: boolean; regex: boolean; include: string[]; exclude: string[] }, scopeRel: string): string[] {
  const args = [
    "--json",
    "--no-messages",
    "--no-config",
    "--no-require-git",
    "--hidden",
    "--color",
    "never",
    "--path-separator",
    "/",
    "--max-filesize",
    "1M",
  ];
  args.push(opts.caseSensitive ? "--case-sensitive" : "--ignore-case");
  if (opts.wholeWord) args.push("--word-regexp");
  if (!opts.regex) args.push("--fixed-strings");
  for (const glob of opts.include) args.push("--glob", glob);
  for (const glob of opts.exclude) args.push("--glob", `!${glob}`);
  for (const name of WORKSPACE_ALWAYS_IGNORED) args.push("--glob", `!${name}`);
  args.push("--", opts.query, scopeRel || ".");
  return args;
}

interface EngineSearchOutcome {
  files: WorkspaceFileSearchFileResult[];
  totalMatches: number;
  truncated: boolean;
  timedOut: boolean;
}

async function runRipgrep(
  command: RipgrepCommand,
  opts: NormalizedSearch,
  deadline: number,
  signal: AbortSignal | undefined,
  spawnFn: typeof spawn,
): Promise<EngineSearchOutcome> {
  if (signal?.aborted) {
    throw new WorkspaceSearchError("cancelled", "search cancelled");
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    // Budget already exhausted (e.g. a slow scope resolution): do not spawn ripgrep at all.
    return { files: [], totalMatches: 0, truncated: true, timedOut: true };
  }
  const args = [...(command.prefixArgs ?? []), ...buildRipgrepArgs(opts, opts.scopeRel)];
  const child = spawnFn(command.command, args, {
    cwd: opts.rootAbs,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const fileMap = new Map<string, WorkspaceFileSearchFileResult>();
  const files: WorkspaceFileSearchFileResult[] = [];
  let totalMatches = 0;
  let truncated = false;
  let timedOut = false;
  let stopped = false;
  let stdoutBytes = 0;
  let stderr = "";
  let sawOutput = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;

  const stopChild = () => {
    if (stopped) return;
    stopped = true;
    try {
      child.kill();
    } catch {
      // Process already exited.
    }
  };
  const onAbort = () => stopChild();
  signal?.addEventListener("abort", onAbort, { once: true });

  const timer = setTimeout(() => {
    if (stopped) return;
    timedOut = true;
    truncated = true;
    stopChild();
  }, remaining);

  const spawnError = new Promise<never>((_, reject) => {
    child.once("error", (error: NodeJS.ErrnoException) => {
      if (!sawOutput) {
        reject(new RipgrepUnavailableError(error.code || error.message));
      } else {
        reject(new WorkspaceSearchError("failed", "ripgrep process failed"));
      }
    });
  });
  spawnError.catch(() => {});

  try {
    if (child.stdout) {
      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      const consume = new Promise<void>((resolve) => {
        rl.on("line", (line) => {
          sawOutput = true;
          stdoutBytes += Buffer.byteLength(line, "utf8") + 1;
          if (stopped) return;
          if (stdoutBytes > MAX_STDOUT_BYTES) {
            truncated = true;
            stopChild();
            return;
          }
          const parsed = parseRipgrepJsonLine(line);
          if (!parsed) return;
          if (opts.scopeRel && !(parsed.path === opts.scopeRel || parsed.path.startsWith(`${opts.scopeRel}/`))) {
            return;
          }
          let group = fileMap.get(parsed.path);
          if (!group) {
            if (files.length >= MAX_FILES_WITH_MATCHES) {
              truncated = true;
              stopChild();
              return;
            }
            group = { path: parsed.path, matches: [] };
            fileMap.set(parsed.path, group);
            files.push(group);
          }
          if (totalMatches >= opts.maxResults) {
            truncated = true;
            stopChild();
            return;
          }
          group.matches.push(parsed.match);
          totalMatches += 1;
        });
        rl.on("close", () => resolve());
      });
      const stderrPromise = new Promise<void>((resolve) => {
        child.stderr?.on("data", (chunk: Buffer) => {
          if (stderr.length < MAX_STDERR_BYTES) {
            stderr += chunk.toString("utf8").slice(0, MAX_STDERR_BYTES - stderr.length);
          }
        });
        child.stderr?.on("end", () => resolve());
        child.stderr?.on("close", () => resolve());
      });
      const exitPromise = new Promise<void>((resolve) => {
        child.once("close", (code, exitSig) => {
          exitCode = code;
          exitSignal = exitSig;
          resolve();
        });
      });
      await Promise.race([
        Promise.all([consume, exitPromise, stderrPromise.then(() => undefined)]),
        spawnError,
      ]);
    } else {
      await Promise.race([
        new Promise<void>((resolve) => {
          child.once("close", (code, exitSig) => {
            exitCode = code;
            exitSignal = exitSig;
            resolve();
          });
        }),
        spawnError,
      ]);
    }
  } catch (error) {
    stopChild();
    if (error instanceof RipgrepUnavailableError) throw error;
    if (error instanceof WorkspaceSearchError) throw error;
    const err = error as NodeJS.ErrnoException;
    if (err?.code === "ENOENT" || err?.code === "EACCES") {
      throw new RipgrepUnavailableError(err.message);
    }
    throw new WorkspaceSearchError("failed", "ripgrep failed");
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }

  if (signal?.aborted) {
    throw new WorkspaceSearchError("cancelled", "search cancelled");
  }
  // Search was stopped early by our own limits: rg may report non-zero exit after SIGTERM.
  if (!stopped && !timedOut && exitCode !== null && exitCode !== 0 && exitCode !== 1 && exitSignal === null) {
    // An older ripgrep that does not know one of our flags is treated as unavailable so the
    // built-in scanner can take over instead of failing every search.
    if (/unrecognized flag|unknown flag|unexpected argument/i.test(stderr)) {
      throw new RipgrepUnavailableError("ripgrep does not support required flags");
    }
    if (/error parsing glob/i.test(stderr)) {
      throw new WorkspaceSearchError("invalid_query", "invalid glob pattern");
    }
    if (/regex parse error|error parsing regex|unclosed (?:group|character class)|repetition operator missing/i.test(stderr)) {
      throw new WorkspaceSearchError("invalid_regex", "Invalid regular expression");
    }
    if (totalMatches === 0) {
      throw new WorkspaceSearchError("failed", "ripgrep failed");
    }
    truncated = true;
  }
  return { files, totalMatches, truncated, timedOut };
}

// ── Built-in fallback scanner (Node) ──

const REGEX_WORKER_SOURCE = `
"use strict";
const { parentPort } = require("node:worker_threads");
const WORD_CHAR = /[A-Za-z0-9_]/;
function isWord(ch) { return Boolean(ch) && WORD_CHAR.test(ch); }
parentPort.on("message", (msg) => {
  const { id, text, pattern, caseSensitive, wholeWord, maxLineChars } = msg;
  try {
    const flags = caseSensitive ? "g" : "gi";
    const re = new RegExp(pattern, flags);
    const lines = text.split(/\\r?\\n/);
    const matches = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(line)) !== null) {
        const matched = m[0];
        if (matched.length === 0) {
          if (re.lastIndex >= line.length) break;
          re.lastIndex += 1;
          continue;
        }
        if (wholeWord) {
          const before = m.index > 0 ? line[m.index - 1] : "";
          const after = m.index + matched.length < line.length ? line[m.index + matched.length] : "";
          if (isWord(before) || isWord(after)) {
            re.lastIndex = m.index + 1;
            continue;
          }
        }
        matches.push({
          line: i + 1,
          column: m.index + 1,
          length: matched.length,
          text: line.length > maxLineChars ? line.slice(0, maxLineChars) : line,
        });
        break;
      }
    }
    parentPort.postMessage({ id, matches });
  } catch (error) {
    parentPort.postMessage({ id, error: error && error.message ? String(error.message) : String(error) });
  }
});
`;

class RegexWorkerMatcher {
  private worker: Worker | null;
  private seq = 0;
  private pending = new Map<
    number,
    { resolve: (matches: WorkspaceFileSearchMatch[]) => void; reject: (error: unknown) => void }
  >();
  private disposed = false;

  constructor() {
    try {
      this.worker = new Worker(REGEX_WORKER_SOURCE, { eval: true });
    } catch {
      throw new WorkspaceSearchError("unsupported", "regex worker is unavailable in this environment");
    }
    this.worker.unref();
    this.worker.on("message", (msg: { id?: unknown; matches?: WorkspaceFileSearchMatch[]; error?: string }) => {
      const id = Number(msg?.id);
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (msg.error) entry.reject(new WorkspaceSearchError("invalid_regex", "Invalid regular expression"));
      else entry.resolve(Array.isArray(msg.matches) ? msg.matches : []);
    });
    this.worker.on("error", (error) => this.failAll(error));
    this.worker.on("exit", () => {
      if (!this.disposed) this.failAll(new Error("regex worker exited"));
    });
  }

  private failAll(error: unknown): void {
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
  }

  match(
    text: string,
    pattern: string,
    options: { caseSensitive: boolean; wholeWord: boolean },
    timeoutMs: number,
  ): Promise<WorkspaceFileSearchMatch[]> {
    if (!this.worker || this.disposed) {
      return Promise.reject(new WorkspaceSearchError("unsupported", "regex worker is unavailable"));
    }
    if (timeoutMs <= 0) return Promise.reject(new RegexWorkerTimeoutError("search timed out"));
    return new Promise<WorkspaceFileSearchMatch[]>((resolve, reject) => {
      const id = ++this.seq;
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        this.dispose();
        reject(new RegexWorkerTimeoutError("search timed out"));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (matches) => {
          clearTimeout(timer);
          resolve(matches);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.worker!.postMessage({
        id,
        text,
        pattern,
        caseSensitive: options.caseSensitive,
        wholeWord: options.wholeWord,
        maxLineChars: MAX_LINE_CHARS,
      });
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const worker = this.worker;
    this.worker = null;
    if (worker) void worker.terminate().catch(() => {});
    for (const entry of this.pending.values()) entry.reject(new RegexWorkerCancelledError("matcher disposed"));
    this.pending.clear();
  }
}

function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function findLiteralMatch(
  line: string,
  needle: string,
  caseSensitive: boolean,
  wholeWord: boolean,
): { index: number; length: number } | null {
  const hay = caseSensitive ? line : line.toLowerCase();
  if (!needle) return null;
  let from = 0;
  while (from <= hay.length - needle.length) {
    const idx = hay.indexOf(needle, from);
    if (idx < 0) return null;
    if (!wholeWord) return { index: idx, length: needle.length };
    const before = idx > 0 ? line[idx - 1] : undefined;
    const after = idx + needle.length < line.length ? line[idx + needle.length] : undefined;
    if (!isWordChar(before) && !isWordChar(after)) return { index: idx, length: needle.length };
    from = idx + 1;
  }
  return null;
}

async function runFallbackSearch(
  fsImpl: WorkspaceFs,
  rootDir: string,
  opts: NormalizedSearch,
  deadline: number,
  signal: AbortSignal | undefined,
): Promise<EngineSearchOutcome> {
  const listed = await listWorkspaceFiles(fsImpl, rootDir, {
    maxResults: FALLBACK_MAX_FILES,
    timeBudgetMs: Math.max(0, deadline - Date.now()),
  });
  let truncated = listed.truncated;
  let timedOut = false;
  const include = opts.include
    .map(compileGlob)
    .filter((glob): glob is CompiledGlob => Boolean(glob));
  const exclude = opts.exclude
    .map(compileGlob)
    .filter((glob): glob is CompiledGlob => Boolean(glob));
  const candidates = listed.files
    .map((file) => file.path)
    .filter((relPath) => {
      if (opts.scopeRel && !(relPath === opts.scopeRel || relPath.startsWith(`${opts.scopeRel}/`))) return false;
      if (include.length > 0 && !include.some((glob) => matchesGlob(glob, relPath))) return false;
      if (exclude.some((glob) => matchesGlob(glob, relPath))) return false;
      return true;
    });

  const files: WorkspaceFileSearchFileResult[] = [];
  let totalMatches = 0;
  const needle = opts.caseSensitive ? opts.query : opts.query.toLowerCase();
  let worker: RegexWorkerMatcher | null = null;
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_, reject) => {
    if (!signal) return;
    onAbort = () => {
      worker?.dispose();
      reject(new WorkspaceSearchError("cancelled", "search cancelled"));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
  // Avoid unhandled rejection when the search finishes before an abort fires.
  abortPromise.catch(() => {});

  try {
    if (opts.regex) worker = new RegexWorkerMatcher();
    for (const relPath of candidates) {
      if (signal?.aborted) throw new WorkspaceSearchError("cancelled", "search cancelled");
      if (Date.now() >= deadline) {
        timedOut = true;
        truncated = true;
        break;
      }
      if (files.length >= MAX_FILES_WITH_MATCHES || totalMatches >= opts.maxResults) {
        truncated = true;
        break;
      }
      const absPath = fsImpl.kind === "remote"
        ? path.posix.join(opts.rootAbs, relPath)
        : path.join(opts.rootAbs, ...relPath.split("/"));
      let stat;
      try {
        stat = await fsImpl.lstat(absPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink || !stat.isFile || stat.size > MAX_FALLBACK_FILE_BYTES) continue;
      let buf: Buffer;
      try {
        buf = await fsImpl.readFile(absPath);
      } catch {
        continue;
      }
      if (signal?.aborted) throw new WorkspaceSearchError("cancelled", "search cancelled");
      if (buf.length > MAX_FALLBACK_FILE_BYTES || isBinaryBuffer(buf)) continue;
      const text = buf.toString("utf8");
      let matches: WorkspaceFileSearchMatch[] = [];
      if (worker) {
        try {
          const remaining = deadline - Date.now();
          const matchPromise = worker.match(
            text,
            opts.query,
            { caseSensitive: opts.caseSensitive, wholeWord: opts.wholeWord },
            remaining,
          );
          matches = await Promise.race([matchPromise, abortPromise]);
        } catch (error) {
          if (error instanceof RegexWorkerTimeoutError) {
            timedOut = true;
            truncated = true;
            break;
          }
          if (error instanceof RegexWorkerCancelledError) {
            throw new WorkspaceSearchError("cancelled", "search cancelled");
          }
          throw error;
        }
      } else {
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i];
          const hit = findLiteralMatch(line, needle, opts.caseSensitive, opts.wholeWord);
          if (!hit) continue;
          matches.push({
            line: i + 1,
            column: hit.index + 1,
            length: hit.length,
            text: line.length > MAX_LINE_CHARS ? line.slice(0, MAX_LINE_CHARS) : line,
          });
        }
      }
      if (matches.length === 0) continue;
      const remainingBudget = opts.maxResults - totalMatches;
      if (matches.length > remainingBudget) {
        matches = matches.slice(0, remainingBudget);
        truncated = true;
      }
      if (matches.length === 0) continue;
      files.push({ path: relPath, matches });
      totalMatches += matches.length;
      if (totalMatches >= opts.maxResults) {
        truncated = true;
        break;
      }
    }
  } finally {
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    worker?.dispose();
  }
  return { files, totalMatches, truncated, timedOut };
}

// ── Public entry ──

export async function searchWorkspaceFiles(
  fsImpl: WorkspaceFs,
  rootDir: string,
  options: WorkspaceSearchOptions,
  deps: WorkspaceSearchDeps = {},
): Promise<WorkspaceFileSearchResult> {
  const startedAt = Date.now();
  const query = typeof options.query === "string" ? options.query : "";
  if (!query.trim()) throw new WorkspaceSearchError("empty_query", "search query is empty");
  if (query.length > MAX_QUERY_LENGTH) {
    throw new WorkspaceSearchError("invalid_query", "search query is too long");
  }
  if (query.includes("\0")) throw new WorkspaceSearchError("invalid_query", "search query contains invalid characters");
  const caseSensitive = Boolean(options.caseSensitive);
  const wholeWord = Boolean(options.wholeWord);
  const regex = Boolean(options.regex);
  if (regex) {
    try {
      new RegExp(query, caseSensitive ? "" : "i");
    } catch {
      throw new WorkspaceSearchError("invalid_regex", "Invalid regular expression");
    }
  }
  const include = normalizeGlobList(options.include);
  const exclude = normalizeGlobList(options.exclude);
  const maxResults = Math.max(
    1,
    Math.min(Math.floor(Number(options.maxResults) || DEFAULT_MAX_RESULTS), MAX_WORKSPACE_SEARCH_RESULTS),
  );
  const rawScope = typeof options.scopePath === "string" ? options.scopePath : "";
  const scope = await resolveScope(fsImpl, rootDir, rawScope);
  if (!scope.rootAbs) {
    return {
      files: [],
      totalMatches: 0,
      truncated: false,
      timedOut: false,
      engine: "fallback",
      maxResults,
      durationMs: Date.now() - startedAt,
    };
  }
  const normalized: NormalizedSearch = {
    query,
    caseSensitive,
    wholeWord,
    regex,
    include,
    exclude,
    maxResults,
    scopeRel: scope.scopeRel,
    rootAbs: scope.rootAbs,
  };
  const deadline = startedAt + Math.max(100, options.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS);
  const signal = options.signal;
  const isRemote = fsImpl.kind === "remote";
  let ripgrep: RipgrepCommand | null = null;
  let degradeReason: "ripgrep_missing" | "remote" | undefined;
  if (isRemote) {
    degradeReason = "remote";
  } else if (deps.ripgrep !== undefined) {
    ripgrep = deps.ripgrep;
    if (!ripgrep) degradeReason = "ripgrep_missing";
  } else {
    const discovered = discoverRipgrep();
    if (discovered) ripgrep = { command: discovered };
    else degradeReason = "ripgrep_missing";
  }

  let engine: WorkspaceFileSearchEngine = "fallback";
  let outcome: EngineSearchOutcome;
  if (ripgrep) {
    try {
      outcome = await runRipgrep(ripgrep, normalized, deadline, signal, deps.spawnFn ?? spawn);
      engine = "ripgrep";
    } catch (error) {
      if (error instanceof RipgrepUnavailableError) {
        outcome = await runFallbackSearch(fsImpl, rootDir, normalized, deadline, signal);
        degradeReason = "ripgrep_missing";
      } else {
        throw error;
      }
    }
  } else {
    outcome = await runFallbackSearch(fsImpl, rootDir, normalized, deadline, signal);
  }

  return {
    files: outcome.files,
    totalMatches: outcome.totalMatches,
    truncated: outcome.truncated,
    timedOut: outcome.timedOut,
    engine,
    ...(degradeReason ? { degradeReason } : {}),
    maxResults,
    durationMs: Date.now() - startedAt,
  };
}
