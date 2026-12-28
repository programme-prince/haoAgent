import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { posix } from "node:path";
import { addAbortSignal } from "node:stream";
import type {
  AgentHistoryRemoteStatus,
  AgentHistoryScan,
  ExternalAgentName,
  ExternalAgentSessionRecord,
} from "@haoagent/shared";
import type { SFTPWrapper, Stats } from "ssh2";
import type { RemoteShellExecResult } from "../core/ssh/ssh-exec-transport.js";
import { readRemoteJsonlMetadata, type JsonlHistoryAgent } from "./sources.js";

export interface RemoteHistoryGateway {
  execCommand(
    hostId: string,
    cwd: string,
    command: string,
    options?: { timeoutMs?: number; maxBuffer?: number },
  ): Promise<RemoteShellExecResult>;
  withSftp?<T>(hostId: string, fn: (sftp: SFTPWrapper) => Promise<T>): Promise<T>;
  getHostState?(hostId: string): { state?: string; error?: string } | undefined;
}

interface RemoteHistorySource {
  agent: JsonlHistoryAgent;
  path: string;
}

interface RemoteHostHistoryCache {
  fingerprint: string;
  sessions: ExternalAgentSessionRecord[];
  sources: Map<string, RemoteHistorySource>;
  scan: AgentHistoryScan;
  cachedAt: string;
}

export interface RemoteScanResult {
  status: AgentHistoryRemoteStatus;
  sessions: ExternalAgentSessionRecord[];
  scan: AgentHistoryScan;
  cachedAt?: string;
  hostState?: string;
  hostError?: string;
}

const VALID_REMOTE_AGENTS: ReadonlySet<ExternalAgentName> = new Set([
  "codex",
  "claude",
  "opencode",
  "pi",
  "dsh",
  "antigravity",
]);

export const REMOTE_TRANSCRIPT_LIMIT_MIB = 16;
const TRANSCRIPT_LIMIT_BYTES = REMOTE_TRANSCRIPT_LIMIT_MIB * 1024 * 1024;
const TRANSCRIPT_TIMEOUT_MS = 20_000;

export class RemoteTranscriptError extends Error {
  constructor(readonly reason: "unavailable" | "offline" | "missing" | "tooLarge" | "unreadable") {
    super(reason);
  }
}

// Resolve the configured storage root, then exclude symlinked files and directories
// below it. Encode paths separately so a filename cannot introduce a TSV record.
const SCAN_HISTORY_FILES = [
  'scan_root() (',
  '  _agent="$1"; cd -P -- "$2" || exit 0',
  '  _root="${PWD%/}"',
  '  case "$_agent" in',
  '    codex) set -- sessions/*/*/*/*.jsonl ;;',
  '    claude) set -- projects/*/*.jsonl ;;',
  '    pi) set -- sessions/*/*.jsonl ;;',
  '    dsh) set -- sessions/*/*.jsonl sessions/*.jsonl ;;',
  '  esac',
  '  for _file do',
  '    [ -f "$_file" ] && [ -r "$_file" ] && [ ! -L "$_file" ] || continue',
  '    _parent=$(cd -P -- "${_file%/*}" && pwd -P) || continue',
  '    [ "$_parent" = "$_root/${_file%/*}" ] || continue',
  '    emit "$_agent" "$_root/$_file"',
  '  done',
  ')',
  'scan_root codex "${CODEX_HOME:-$HOME/.codex}" 2>/dev/null | head -n 200',
  'scan_root claude "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" 2>/dev/null | head -n 200',
  'scan_root pi "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" 2>/dev/null | head -n 200',
  'scan_root dsh "${DSH_HOME:-$HOME/.dsh}" 2>/dev/null | head -n 200',
];

/**
 * Fixed, read-only POSIX shell script that emits a lightweight fingerprint
 * of known agent session files on the remote host without reading file bodies.
 * Honors remote environment variables (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, etc.).
 */
export const REMOTE_HISTORY_FINGERPRINT_SCRIPT = [
  'set +e',
  'emit() {',
  '  _agent="$1"; _file="$2"',
  '  [ -f "$_file" ] && [ -r "$_file" ] || return 0',
  '  _meta=$(stat -c "%Y:%s" "$_file" 2>/dev/null || stat -f "%m:%z" "$_file" 2>/dev/null || echo "0:0")',
  '  _path=$(printf "%s" "$_file" | base64 | tr -d "\\n\\r")',
  '  printf "%s\\t%s\\t%s\\n" "$_agent" "$_meta" "$_path"',
  '}',
  ...SCAN_HISTORY_FILES,
  'exit 0',
].join("\n");

/**
 * Fixed, read-only script that collects minimal session metadata (never full transcripts)
 * from remote JSONL history files. Output is newline-delimited TSV:
 *   agent \t mtime_epoch \t line_count \t path_b64 \t snippet_b64
 */
export const REMOTE_HISTORY_METADATA_SCRIPT = [
  'set +e',
  'emit() {',
  '  _agent="$1"; _file="$2"',
  '  [ -f "$_file" ] && [ -r "$_file" ] || return 0',
  '  _mtime=$(stat -c "%Y" "$_file" 2>/dev/null || stat -f "%m" "$_file" 2>/dev/null || echo "0")',
  '  _lines=$(wc -l < "$_file" 2>/dev/null | tr -d " " || echo "0")',
  '  _head=$(head -n 20 "$_file" 2>/dev/null | head -c 16384 | base64 2>/dev/null | tr -d "\\n\\r")',
  '  _path=$(printf "%s" "$_file" | base64 | tr -d "\\n\\r")',
  '  printf "%s\\t%s\\t%s\\t%s\\t%s\\n" "$_agent" "$_mtime" "$_lines" "$_path" "$_head"',
  '}',
  ...SCAN_HISTORY_FILES,
  'exit 0',
].join("\n");

function isOfflineError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /(?:not connected|disconnected|offline|econnrefused|etimedout|enotfound|ehostunreach|econnreset|network|socket|timeout|connection closed|auth)/i.test(
    msg,
  );
}

function remoteSessionId(hostId: string, agent: ExternalAgentName, providerSessionId: string): string {
  return "ahs_" + createHash("sha256").update(JSON.stringify(["remote", hostId, agent, providerSessionId])).digest("hex");
}

function parseRemoteMetadataOutput(
  hostId: string,
  stdout: string,
  canReadTranscript: boolean,
) {
  const sessions: ExternalAgentSessionRecord[] = [];
  const sources = new Map<string, RemoteHistorySource>();
  const seen = new Set<string>();
  let filesSeen = 0;
  let errors = 0;

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const parts = rawLine.split("\t");
    if (parts.length !== 5) {
      errors += 1;
      continue;
    }
    const [agentRaw, mtimeRaw, linesRaw, pathB64, headB64] = parts;
    if (!VALID_REMOTE_AGENTS.has(agentRaw as ExternalAgentName)) continue;
    const agent = agentRaw as ExternalAgentName;
    filesSeen += 1;
    const encodedPath = Buffer.from(pathB64, "base64");
    const filePath = encodedPath.toString("utf8");
    if (encodedPath.length > 4096 || !encodedPath.equals(Buffer.from(filePath)) || !filePath.startsWith("/")
      || posix.normalize(filePath) !== filePath || /[\x00-\x1f\x7f]/.test(filePath)) {
      errors += 1;
      continue;
    }
    const basename = posix.parse(filePath).name;
    const snippet = Buffer.from(headB64, "base64");
    const source = agent !== "opencode" && agent !== "antigravity" && filePath.endsWith(".jsonl")
      ? { agent, path: filePath }
      : undefined;
    const parsed = source ? readRemoteJsonlMetadata(source.agent, basename, snippet) : undefined;
    const providerSessionId = parsed?.providerSessionId ?? basename;
    if (!providerSessionId) {
      errors++;
      continue;
    }
    const id = remoteSessionId(hostId, agent, providerSessionId);
    if (seen.has(id)) continue;
    seen.add(id);
    const mtime = new Date(Number(mtimeRaw) * 1000);
    const updatedAt = Number.isNaN(mtime.getTime()) ? new Date(0).toISOString() : mtime.toISOString();
    const messageCount = Math.max(0, Number.parseInt(linesRaw, 10) || 0);
    if (source && canReadTranscript) sources.set(id, source);
    sessions.push({
      id,
      agent,
      providerSessionId,
      title: parsed?.title ?? providerSessionId,
      firstPrompt: parsed?.firstPrompt,
      cwd: parsed?.cwd,
      updatedAt,
      messageCount,
      sourceState: "indexed",
      supportsNativeResume: false,
      transcriptAvailable: sources.has(id),
      sourceKind: "remote",
      remote: true,
    });
  }
  sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
  return { sessions, sources, filesSeen, errors };
}

export class RemoteHistoryScanner {
  private readonly cache = new Map<string, RemoteHostHistoryCache>();
  private readonly scans = new Map<string, { force: boolean; result: Promise<RemoteScanResult> }>();

  constructor(private readonly gateway: RemoteHistoryGateway) {}

  find(hostId: string, sessionId: string): ExternalAgentSessionRecord | undefined {
    return this.cache.get(hostId)?.sessions.find(session => session.id === sessionId);
  }

  invalidate(hostId: string): void {
    this.cache.delete(hostId);
    this.scans.delete(hostId);
  }

  scan(hostId: string, options: { force?: boolean } = {}): Promise<RemoteScanResult> {
    const active = this.scans.get(hostId);
    const force = Boolean(options.force);
    if (active && (!force || active.force)) return active.result;
    const result: Promise<RemoteScanResult> = Promise.resolve(active?.result)
      .then(() => this.scanHost(hostId, force, () => this.scans.get(hostId)?.result === result))
      .finally(() => {
        if (this.scans.get(hostId)?.result === result) this.scans.delete(hostId);
      });
    this.scans.set(hostId, { force, result });
    return result;
  }

  async readTranscript(hostId: string, sessionId: string, shutdown?: AbortSignal) {
    const source = this.cache.get(hostId)?.sources.get(sessionId);
    if (!source || !this.gateway.withSftp) throw new RemoteTranscriptError("unavailable");

    const timeout = AbortSignal.timeout(TRANSCRIPT_TIMEOUT_MS);
    const signal = shutdown ? AbortSignal.any([timeout, shutdown]) : timeout;
    let abort: ReturnType<typeof addAbortListener> | undefined;
    try {
      signal.throwIfAborted();
      const cancelled = new Promise<never>((_, reject) => {
        abort = addAbortListener(signal, () => reject(new RemoteTranscriptError("unreadable")));
      });
      const read = this.gateway.withSftp(hostId, async sftp => {
        signal.throwIfAborted();
        const physicalPath = await new Promise<string>((resolve, reject) => {
          sftp.realpath(source.path, (error, value) => error ? reject(error) : resolve(value));
        });
        signal.throwIfAborted();
        if (physicalPath !== source.path) throw new RemoteTranscriptError("unreadable");
        const stat = await new Promise<Stats>((resolve, reject) => {
          sftp.lstat(source.path, (error, value) => error ? reject(error) : resolve(value));
        });
        signal.throwIfAborted();
        if (!stat.isFile()) throw new RemoteTranscriptError("unreadable");
        if (stat.size > TRANSCRIPT_LIMIT_BYTES) throw new RemoteTranscriptError("tooLarge");

        const chunks: Buffer[] = [];
        let length = 0;
        // SFTP end is inclusive. The extra byte detects growth beyond the limit.
        const stream = sftp.createReadStream(source.path, { flags: "r", end: TRANSCRIPT_LIMIT_BYTES });
        for await (const chunk of addAbortSignal(signal, stream)) {
          length += chunk.length;
          if (length > TRANSCRIPT_LIMIT_BYTES) throw new RemoteTranscriptError("tooLarge");
          chunks.push(chunk);
        }
        return { agent: source.agent, basename: posix.parse(source.path).name, content: Buffer.concat(chunks, length) };
      });
      return await Promise.race([read, cancelled]);
    } catch (error) {
      if (error instanceof RemoteTranscriptError) throw error;
      if (this.isOffline(hostId, error)) throw new RemoteTranscriptError("offline");
      // SSH_FX_NO_SUCH_FILE is represented as a numeric code by ssh2.
      const code = (error as { code?: unknown } | undefined)?.code;
      throw new RemoteTranscriptError(code === 2 || code === "ENOENT" ? "missing" : "unreadable");
    } finally {
      abort?.[Symbol.dispose]();
    }
  }

  private isOffline(hostId: string, error: unknown) {
    const state = this.gateway.getHostState?.(hostId)?.state;
    return isOfflineError(error) || Boolean(state && state !== "connected");
  }

  private async scanHost(hostId: string, force: boolean, isCurrent: () => boolean): Promise<RemoteScanResult> {
    let fpResult: RemoteShellExecResult;
    try {
      fpResult = await this.gateway.execCommand(hostId, "/", REMOTE_HISTORY_FINGERPRINT_SCRIPT, {
        timeoutMs: 8_000,
        maxBuffer: 512 * 1024,
      });
    } catch (error) {
      const host = this.gateway.getHostState?.(hostId);
      const offline = this.isOffline(hostId, error);
      return {
        status: offline ? "host_offline" : "error",
        sessions: [],
        scan: { status: "partial", filesSeen: 0, sessionsSeen: 0, errors: 1, remoteOffline: offline },
        hostState: host?.state,
        hostError: host?.error ?? (error instanceof Error ? error.message : String(error)),
      };
    }
    const hostInfo = this.gateway.getHostState?.(hostId);

    if (fpResult.exitCode !== 0) {
      const errText = fpResult.stderr || `exit ${fpResult.exitCode}`;
      const offline = this.isOffline(hostId, errText);
      return {
        status: offline ? "host_offline" : "error",
        sessions: [],
        scan: { status: "partial", filesSeen: 0, sessionsSeen: 0, errors: 1, remoteOffline: offline },
        hostState: hostInfo?.state,
        hostError: errText,
      };
    }

    const fingerprint = createHash("sha256").update(fpResult.stdout).digest("hex");
    const existing = this.cache.get(hostId);
    if (!force && !fpResult.truncated && existing && existing.fingerprint === fingerprint) {
      return {
        status: "available",
        sessions: existing.sessions,
        scan: existing.scan,
        cachedAt: existing.cachedAt,
        hostState: hostInfo?.state ?? "connected",
      };
    }

    let metaResult: RemoteShellExecResult;
    try {
      metaResult = await this.gateway.execCommand(hostId, "/", REMOTE_HISTORY_METADATA_SCRIPT, {
        timeoutMs: 15_000,
        maxBuffer: 4 * 1024 * 1024,
      });
    } catch (error) {
      const offline = this.isOffline(hostId, error);
      return {
        status: offline ? "host_offline" : "error",
        sessions: existing?.sessions ?? [],
        scan: { status: "partial", filesSeen: 0, sessionsSeen: existing?.sessions.length ?? 0, errors: 1, remoteOffline: offline },
        hostState: hostInfo?.state,
        hostError: error instanceof Error ? error.message : String(error),
      };
    }

    if (metaResult.exitCode !== 0) {
      const errText = metaResult.stderr || `exit ${metaResult.exitCode}`;
      const offline = this.isOffline(hostId, errText);
      return {
        status: offline ? "host_offline" : "error",
        sessions: existing?.sessions ?? [],
        scan: { status: "partial", filesSeen: 0, sessionsSeen: existing?.sessions.length ?? 0, errors: 1, remoteOffline: offline },
        hostState: hostInfo?.state,
        hostError: errText,
      };
    }

    const stdout = metaResult.truncated ? metaResult.stdout.slice(0, metaResult.stdout.lastIndexOf("\n") + 1) : metaResult.stdout;
    const parsed = parseRemoteMetadataOutput(hostId, stdout, Boolean(this.gateway.withSftp));
    const errors = parsed.errors + Number(metaResult.truncated || fpResult.truncated);
    const finishedAt = new Date().toISOString();
    const scan: AgentHistoryScan = {
      status: errors > 0 ? "partial" : "finished",
      filesSeen: parsed.filesSeen,
      sessionsSeen: parsed.sessions.length,
      errors,
      finishedAt,
    };
    if (isCurrent()) this.cache.set(hostId, {
      fingerprint,
      sessions: parsed.sessions,
      sources: parsed.sources,
      scan,
      cachedAt: finishedAt,
    });
    return {
      status: "available",
      sessions: parsed.sessions,
      scan,
      cachedAt: finishedAt,
      hostState: hostInfo?.state ?? "connected",
    };
  }
}
