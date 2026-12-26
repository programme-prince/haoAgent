import { createHash } from "node:crypto";
import type {
  AgentHistoryRemoteStatus,
  AgentHistoryScan,
  ExternalAgentName,
  ExternalAgentSessionRecord,
} from "@haoagent/shared";
import type { RemoteShellExecResult } from "../core/ssh/ssh-exec-transport.js";

export interface RemoteHistoryGateway {
  execCommand(
    hostId: string,
    cwd: string,
    command: string,
    options?: { timeoutMs?: number; maxBuffer?: number },
  ): Promise<RemoteShellExecResult>;
  getHostState?(hostId: string): { state?: string; error?: string } | undefined;
}

export interface RemoteHostHistoryCache {
  hostId: string;
  fingerprint: string;
  sessions: ExternalAgentSessionRecord[];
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

/**
 * Fixed, read-only POSIX shell script that emits a lightweight fingerprint
 * of known agent session files on the remote host without reading file bodies.
 * Honors remote environment variables (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, etc.).
 */
export const REMOTE_HISTORY_FINGERPRINT_SCRIPT = [
  'set +e',
  'emit_stat() {',
  '  _agent="$1"; _file="$2"',
  '  [ -f "$_file" ] && [ -r "$_file" ] || return 0',
  '  _meta=$(stat -c "%Y:%s" "$_file" 2>/dev/null || stat -f "%m:%z" "$_file" 2>/dev/null || echo "0:0")',
  '  printf "%s\\t%s\\t%s\\n" "$_agent" "$_meta" "$_file"',
  '}',
  'for _f in "${CODEX_HOME:-$HOME/.codex}"/sessions/*/*/*/*.jsonl; do emit_stat codex "$_f"; done 2>/dev/null | head -n 400',
  'for _f in "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/projects/*/*.jsonl; do emit_stat claude "$_f"; done 2>/dev/null | head -n 400',
  'for _f in "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"/sessions/*/*.jsonl; do emit_stat pi "$_f"; done 2>/dev/null | head -n 400',
  'for _f in "${DSH_HOME:-$HOME/.dsh}"/sessions/*/*.jsonl "${DSH_HOME:-$HOME/.dsh}"/sessions/*.jsonl; do emit_stat dsh "$_f"; done 2>/dev/null | head -n 400',
  'for _f in "${XDG_DATA_HOME:-$HOME/.local/share}"/opencode/opencode.db; do emit_stat opencode "$_f"; done 2>/dev/null | head -n 20',
  'exit 0',
].join("\n");

/**
 * Fixed, read-only script that collects minimal session metadata (never full transcripts)
 * from remote JSONL history files. Output is newline-delimited TSV:
 *   agent \t session_id \t cwd \t mtime_epoch \t line_count \t first_line_b64
 * Only runs when the remote fingerprint changed.
 */
export const REMOTE_HISTORY_METADATA_SCRIPT = [
  'set +e',
  'emit_meta() {',
  '  _agent="$1"; _file="$2"',
  '  [ -f "$_file" ] && [ -r "$_file" ] || return 0',
  '  _mtime=$(stat -c "%Y" "$_file" 2>/dev/null || stat -f "%m" "$_file" 2>/dev/null || echo "0")',
  '  _lines=$(wc -l < "$_file" 2>/dev/null | tr -d " " || echo "0")',
  '  _head=$(head -n 20 "$_file" 2>/dev/null | head -c 16384 | base64 2>/dev/null | tr -d "\\n\\r")',
  '  printf "%s\\t%s\\t%s\\t%s\\t%s\\n" "$_agent" "$_mtime" "$_lines" "$_file" "$_head"',
  '}',
  'for _f in "${CODEX_HOME:-$HOME/.codex}"/sessions/*/*/*/*.jsonl; do emit_meta codex "$_f"; done 2>/dev/null | head -n 200',
  'for _f in "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/projects/*/*.jsonl; do emit_meta claude "$_f"; done 2>/dev/null | head -n 200',
  'for _f in "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"/sessions/*/*.jsonl; do emit_meta pi "$_f"; done 2>/dev/null | head -n 200',
  'for _f in "${DSH_HOME:-$HOME/.dsh}"/sessions/*/*.jsonl "${DSH_HOME:-$HOME/.dsh}"/sessions/*.jsonl; do emit_meta dsh "$_f"; done 2>/dev/null | head -n 200',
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

function parseJsonlSnippet(agent: ExternalAgentName, filePath: string, snippet: string): {
  providerSessionId: string;
  cwd?: string;
  title?: string;
  firstPrompt?: string;
} {
  const baseName = filePath.split("/").pop() ?? filePath;
  const fallbackId = baseName.replace(/\.jsonl$/i, "").replace(/^rollout-/, "");
  let providerSessionId = fallbackId;
  let cwd: string | undefined;
  let firstPrompt: string | undefined;
  let title: string | undefined;

  for (const line of snippet.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const payload = obj.payload && typeof obj.payload === "object" ? (obj.payload as Record<string, unknown>) : undefined;
    if (agent === "codex" && obj.type === "session_meta" && payload) {
      if (typeof payload.id === "string" && payload.id.trim()) providerSessionId = payload.id.trim();
      if (typeof payload.cwd === "string" && payload.cwd.trim()) cwd = payload.cwd.trim();
    } else if (agent === "claude") {
      if (typeof obj.sessionId === "string" && obj.sessionId.trim()) providerSessionId = obj.sessionId.trim();
      if (typeof obj.cwd === "string" && obj.cwd.trim()) cwd = obj.cwd.trim();
    } else {
      if (typeof obj.sessionId === "string" && obj.sessionId.trim()) providerSessionId = obj.sessionId.trim();
      if (typeof obj.id === "string" && obj.id.trim() && providerSessionId === fallbackId) providerSessionId = obj.id.trim();
      if (typeof obj.cwd === "string" && obj.cwd.trim()) cwd = obj.cwd.trim();
    }
    if (!firstPrompt) {
      const candidate = extractUserPrompt(obj, payload);
      if (candidate) {
        firstPrompt = candidate.slice(0, 600);
        title = candidate.slice(0, 120);
      }
    }
  }
  return { providerSessionId, cwd, title, firstPrompt };
}

function extractUserPrompt(obj: Record<string, unknown>, payload?: Record<string, unknown>): string | undefined {
  const source = payload ?? obj;
  if (source.role === "user") {
    if (typeof source.content === "string" && source.content.trim()) return source.content.trim();
    if (Array.isArray(source.content)) {
      for (const block of source.content) {
        if (block && typeof block === "object") {
          const b = block as Record<string, unknown>;
          if (typeof b.text === "string" && b.text.trim()) return b.text.trim();
        }
      }
    }
  }
  if (obj.type === "user" && obj.message && typeof obj.message === "object") {
    const msg = obj.message as Record<string, unknown>;
    if (typeof msg.content === "string" && msg.content.trim()) return msg.content.trim();
  }
  return undefined;
}

export function parseRemoteMetadataOutput(
  hostId: string,
  stdout: string,
  projectId?: string,
): { sessions: ExternalAgentSessionRecord[]; filesSeen: number; errors: number } {
  const sessions: ExternalAgentSessionRecord[] = [];
  const seen = new Set<string>();
  let filesSeen = 0;
  let errors = 0;

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const parts = rawLine.split("\t");
    if (parts.length < 4) {
      errors += 1;
      continue;
    }
    const [agentRaw, mtimeRaw, linesRaw, filePath, headB64 = ""] = parts;
    if (!VALID_REMOTE_AGENTS.has(agentRaw as ExternalAgentName)) continue;
    const agent = agentRaw as ExternalAgentName;
    filesSeen += 1;
    let snippet = "";
    if (headB64) {
      try {
        snippet = Buffer.from(headB64, "base64").toString("utf8");
      } catch {
        errors += 1;
        continue;
      }
    }
    const parsed = parseJsonlSnippet(agent, filePath, snippet);
    const id = remoteSessionId(hostId, agent, parsed.providerSessionId);
    if (seen.has(id)) continue;
    seen.add(id);
    const mtimeSec = Number(mtimeRaw);
    const updatedAt = Number.isFinite(mtimeSec) && mtimeSec > 0
      ? new Date(mtimeSec * 1000).toISOString()
      : new Date(0).toISOString();
    const messageCount = Math.max(0, Number.parseInt(linesRaw, 10) || 0);
    sessions.push({
      id,
      agent,
      providerSessionId: parsed.providerSessionId,
      title: parsed.title || parsed.providerSessionId,
      firstPrompt: parsed.firstPrompt,
      cwd: parsed.cwd,
      projectId,
      updatedAt,
      messageCount,
      sourceState: "indexed",
      // Remote sessions stay metadata-only / read-only until resumed over SSH CLI.
      supportsNativeResume: false,
      transcriptAvailable: false,
      sourceKind: "remote",
      remote: true,
    });
  }
  sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
  return { sessions, filesSeen, errors };
}

export class RemoteHistoryScanner {
  private readonly cache = new Map<string, RemoteHostHistoryCache>();

  constructor(private readonly gateway: RemoteHistoryGateway) {}

  getCache(hostId: string): RemoteHostHistoryCache | undefined {
    return this.cache.get(hostId);
  }

  invalidate(hostId: string): void {
    this.cache.delete(hostId);
  }

  async scan(hostId: string, projectId?: string, options: { force?: boolean } = {}): Promise<RemoteScanResult> {
    const hostInfo = this.gateway.getHostState?.(hostId);
    if (hostInfo?.state && hostInfo.state !== "connected") {
      return {
        status: "host_offline",
        sessions: [],
        scan: { status: "idle", filesSeen: 0, sessionsSeen: 0, errors: 0, remoteOffline: true },
        hostState: hostInfo.state,
        hostError: hostInfo.error,
      };
    }

    let fpResult: RemoteShellExecResult;
    try {
      fpResult = await this.gateway.execCommand(hostId, "/", REMOTE_HISTORY_FINGERPRINT_SCRIPT, {
        timeoutMs: 8_000,
        maxBuffer: 512 * 1024,
      });
    } catch (error) {
      return {
        status: isOfflineError(error) ? "host_offline" : "error",
        sessions: [],
        scan: { status: "partial", filesSeen: 0, sessionsSeen: 0, errors: 1, remoteOffline: isOfflineError(error) },
        hostState: hostInfo?.state,
        hostError: error instanceof Error ? error.message : String(error),
      };
    }

    if (fpResult.exitCode !== 0 && !fpResult.stdout) {
      const errText = fpResult.stderr || `exit ${fpResult.exitCode}`;
      const offline = isOfflineError(errText);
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
    if (!options.force && existing && existing.fingerprint === fingerprint) {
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
      return {
        status: isOfflineError(error) ? "host_offline" : "error",
        sessions: existing?.sessions ?? [],
        scan: { status: "partial", filesSeen: 0, sessionsSeen: existing?.sessions.length ?? 0, errors: 1, remoteOffline: isOfflineError(error) },
        hostState: hostInfo?.state,
        hostError: error instanceof Error ? error.message : String(error),
      };
    }

    if (metaResult.exitCode !== 0 && !metaResult.stdout) {
      const errText = metaResult.stderr || `exit ${metaResult.exitCode}`;
      const offline = isOfflineError(errText);
      return {
        status: offline ? "host_offline" : "error",
        sessions: existing?.sessions ?? [],
        scan: { status: "partial", filesSeen: 0, sessionsSeen: existing?.sessions.length ?? 0, errors: 1, remoteOffline: offline },
        hostState: hostInfo?.state,
        hostError: errText,
      };
    }

    const parsed = parseRemoteMetadataOutput(hostId, metaResult.stdout, projectId);
    const finishedAt = new Date().toISOString();
    const scan: AgentHistoryScan = {
      status: parsed.errors > 0 ? "partial" : "finished",
      filesSeen: parsed.filesSeen,
      sessionsSeen: parsed.sessions.length,
      errors: parsed.errors,
      finishedAt,
    };
    this.cache.set(hostId, {
      hostId,
      fingerprint,
      sessions: parsed.sessions,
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
