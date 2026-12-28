import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { posix } from "node:path";
import type { ProcessTransport } from "@haoagent/runtime";
import type {
  AgentHistoryRemoteStatus,
  AgentHistoryScan,
  ExternalAgentName,
  ExternalAgentSessionRecord,
} from "@haoagent/shared";
import type { RemoteShellExecResult } from "../core/ssh/ssh-exec-transport.js";
import { readRemoteJsonlMetadata, type JsonlHistoryAgent } from "./sources.js";
import {
  REMOTE_HISTORY_FINGERPRINT_SCRIPT, REMOTE_HISTORY_METADATA_SCRIPT, REMOTE_HISTORY_PROGRAM, REMOTE_TRANSCRIPT_LIMIT_MIB,
} from "./remote-history-script.js";

export { REMOTE_HISTORY_FINGERPRINT_SCRIPT, REMOTE_HISTORY_METADATA_SCRIPT, REMOTE_TRANSCRIPT_LIMIT_MIB };

export interface RemoteHistoryGateway {
  execCommand(
    hostId: string,
    cwd: string,
    command: string,
    options?: { timeoutMs?: number; maxBuffer?: number },
  ): Promise<RemoteShellExecResult>;
  execGit?(hostId: string, cwd: string, args: readonly string[]): Promise<string>;
  createProcessTransport?(hostId: string): Promise<ProcessTransport>;
  getHostState?(hostId: string): { state?: string; error?: string } | undefined;
}

interface RemoteHistorySource {
  agent: JsonlHistoryAgent;
  path: string;
  revision: string;
}

interface RemoteHostHistoryCache {
  fingerprint: string;
  cacheable: boolean;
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

const TRANSCRIPT_LIMIT_BYTES = REMOTE_TRANSCRIPT_LIMIT_MIB * 1024 * 1024;
const TRANSCRIPT_TIMEOUT_MS = 20_000;

export class RemoteTranscriptError extends Error {
  constructor(readonly reason: "unavailable" | "offline" | "missing" | "tooLarge" | "unreadable" | "readerUnavailable") {
    super(reason);
  }
}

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
    if (!rawLine.trim() || rawLine === "done") continue;
    const parts = rawLine.split("\t");
    if (parts.length !== 5) {
      errors += 1;
      continue;
    }
    const [agentRaw, mtimeRaw, pathB64, revision, headB64] = parts;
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
    const source = agent !== "opencode" && agent !== "antigravity" && filePath.endsWith(".jsonl") && /^\d+:\d+:\d+:-?\d+:-?\d+$/.test(revision)
      ? { agent, path: filePath, revision }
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
    if (source && canReadTranscript) sources.set(id, source);
    sessions.push({
      id,
      agent,
      providerSessionId,
      title: parsed?.title ?? providerSessionId,
      firstPrompt: parsed?.firstPrompt,
      cwd: parsed?.cwd,
      updatedAt,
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
  private readonly scans = new Map<string, { generation: object; force: boolean; result: Promise<RemoteScanResult> }>();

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
    const generation = active?.generation ?? {};
    const result: Promise<RemoteScanResult> = Promise.resolve(active?.result)
      .then(() => this.scanHost(hostId, force, () => this.scans.get(hostId)?.generation === generation))
      .finally(() => {
        if (this.scans.get(hostId)?.result === result) this.scans.delete(hostId);
      });
    this.scans.set(hostId, { generation, force, result });
    return result;
  }

  async readTranscript(hostId: string, sessionId: string, shutdown?: AbortSignal) {
    const source = this.cache.get(hostId)?.sources.get(sessionId);
    if (!source || !this.gateway.createProcessTransport) throw new RemoteTranscriptError("unavailable");
    const timeout = AbortSignal.timeout(TRANSCRIPT_TIMEOUT_MS);
    const signal = shutdown ? AbortSignal.any([timeout, shutdown]) : timeout;
    let abort: ReturnType<typeof addAbortListener> | undefined;
    try {
      signal.throwIfAborted();
      const cancelled = new Promise<never>((_, reject) => {
        abort = addAbortListener(signal, () => reject(new RemoteTranscriptError("unreadable")));
      });
      const transport = await Promise.race([this.gateway.createProcessTransport(hostId), cancelled]);
      signal.throwIfAborted();
      const child = transport.spawn({ command: "python3", args: ["-I", "-c", REMOTE_HISTORY_PROGRAM, "read"], cwd: "/", signal });
      const closed = new Promise<number | null>((resolve, reject) => {
        child.once("close", resolve);
        child.once("error", reject);
        child.stdin.once("error", reject);
      });
      child.stderr.resume();
      child.stdin.end(JSON.stringify([source.path, source.revision]));
      const collect = async () => {
        const chunks: Buffer[] = [];
        let length = 0;
        for await (const chunk of child.stdout) {
          length += chunk.length;
          if (length > TRANSCRIPT_LIMIT_BYTES + 4) throw new RemoteTranscriptError("tooLarge");
          chunks.push(chunk);
        }
        return Buffer.concat(chunks, length);
      };
      try {
        const [exitCode, content] = await Promise.race([Promise.all([closed, collect()]), cancelled]);
        if (exitCode === 74) throw new RemoteTranscriptError("missing");
        if (exitCode === 75) throw new RemoteTranscriptError("tooLarge");
        if (exitCode === 76 || exitCode === 127) throw new RemoteTranscriptError("readerUnavailable");
        const current = this.cache.get(hostId)?.sources.get(sessionId);
        if (exitCode !== 0 || content.length < 4 || content.readUInt32BE(0) !== content.length - 4) {
          throw new RemoteTranscriptError("unreadable");
        }
        if (current?.revision !== source.revision || current.path !== source.path) throw new RemoteTranscriptError("missing");
        return { agent: source.agent, basename: posix.parse(source.path).name, content: content.subarray(4) };
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
      }
    } catch (error) {
      if (error instanceof RemoteTranscriptError) throw error;
      throw new RemoteTranscriptError(this.isOffline(hostId, error) ? "offline" : "unreadable");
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
      if (isCurrent()) this.cache.delete(hostId);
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

    if (fpResult.exitCode !== 0 || (!fpResult.truncated && !fpResult.stdout.endsWith("done\n"))) {
      if (isCurrent()) this.cache.delete(hostId);
      const errText = fpResult.stderr || (fpResult.exitCode ? `exit ${fpResult.exitCode}` : "Incomplete history scan");
      const offline = this.isOffline(hostId, errText);
      return {
        status: fpResult.exitCode === 76 ? "reader_unavailable" : offline ? "host_offline" : "error",
        sessions: [],
        scan: { status: "partial", filesSeen: 0, sessionsSeen: 0, errors: 1, remoteOffline: offline },
        hostState: hostInfo?.state,
        hostError: fpResult.exitCode === 76 ? undefined : errText,
      };
    }

    const fingerprint = createHash("sha256").update(fpResult.stdout).digest("hex");
    const existing = this.cache.get(hostId);
    if (!force && !fpResult.truncated && existing?.cacheable && existing.fingerprint === fingerprint) {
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
        maxBuffer: 1024 * 1024,
      });
    } catch (error) {
      if (isCurrent()) this.cache.delete(hostId);
      const offline = this.isOffline(hostId, error);
      return {
        status: offline ? "host_offline" : "error",
        sessions: [],
        scan: { status: "partial", filesSeen: 0, sessionsSeen: 0, errors: 1, remoteOffline: offline },
        hostState: hostInfo?.state,
        hostError: error instanceof Error ? error.message : String(error),
      };
    }

    if (metaResult.exitCode !== 0 || (!metaResult.truncated && !metaResult.stdout.endsWith("done\n"))) {
      if (isCurrent()) this.cache.delete(hostId);
      const errText = metaResult.stderr || (metaResult.exitCode ? `exit ${metaResult.exitCode}` : "Incomplete history scan");
      const offline = this.isOffline(hostId, errText);
      return {
        status: metaResult.exitCode === 76 ? "reader_unavailable" : offline ? "host_offline" : "error",
        sessions: [],
        scan: { status: "partial", filesSeen: 0, sessionsSeen: 0, errors: 1, remoteOffline: offline },
        hostState: hostInfo?.state,
        hostError: metaResult.exitCode === 76 ? undefined : errText,
      };
    }

    const stdout = metaResult.truncated ? metaResult.stdout.slice(0, metaResult.stdout.lastIndexOf("\n") + 1) : metaResult.stdout;
    const parsed = parseRemoteMetadataOutput(hostId, stdout, Boolean(this.gateway.createProcessTransport));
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
      cacheable: !metaResult.truncated && !fpResult.truncated,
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
