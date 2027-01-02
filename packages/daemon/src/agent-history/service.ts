import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { redactSensitiveText } from "@haoagent/memory";
import {
  LOCAL_HISTORY_AGENTS,
  formatMessage,
  type AcpHistorySessionSummary,
  type AgentHistoryList, type AgentHistoryLocation, type AgentHistoryScan, type AgentHistoryScope, type AgentHistoryTranscript,
  type ExternalAgentName, type ExternalAgentSessionRecord, type SharedMessageKey,
} from "@haoagent/shared";
import { listRegisteredWorktrees } from "../core/git-workspace.js";
import { hasGroupPrompt, internalSession, runtimeTypeForAgent, sessionFrom } from "./internal.js";
import { remoteListWorktrees } from "../core/ssh/ssh-git.js";
import { canonicalDirectory, includesDirectory } from "./paths.js";
import { HistoryReadError, withHistoryReader } from "./reader.js";
import {
  REMOTE_TRANSCRIPT_LIMIT_MIB, RemoteHistoryScanner, RemoteTranscriptError, type RemoteHistoryGateway,
} from "./remote-scanner.js";
import { resolveHistoryHomes, type HistorySource, type SourceSession } from "./sources.js";

const NATIVE_RUNTIMES = {
  codex: "codex-app",
  claude: "claude-sdk",
  opencode: "opencode",
  pi: "pi",
  dsh: "dsh",
  antigravity: "antigravity",
} as const;
const HISTORY_ENV = {
  codex: "CODEX_HOME",
  claude: "CLAUDE_CONFIG_DIR",
  opencode: "XDG_DATA_HOME",
  pi: "PI_CODING_AGENT_DIR",
  dsh: "DSH_HOME",
  antigravity: "ANTIGRAVITY_CLI_HOME",
} as const;
const ANTIGRAVITY_HISTORY_ENV_KEYS = [
  "ANTIGRAVITY_CLI_HOME",
  "ANTIGRAVITY_CLI_DATA_DIR",
  "ANTIGRAVITY_APP_DATA_DIR",
  "ANTIGRAVITY_DATA_DIR",
] as const;
type Project = { id: string; root: string; host_id: string | null };
type Location = { projectId: string; path: string; worktreePath?: string; branch?: string };
type SourceState = ExternalAgentSessionRecord["sourceState"];

export interface HistoryRestoreBinding {
  id: string;
  cwd: string;
  canonicalCwd: string;
  worktreeBranch?: string;
  runtimeType: typeof NATIVE_RUNTIMES[ExternalAgentName];
  providerSessionId: string;
  storageHome: string;
  title: string;
  cutoffMessageCount: number;
}
type SessionRow = {
  id: string; agent: ExternalAgentName; source_key: string; source_path: string; fingerprint: string; state: SourceState;
  provider_session_id: string; title: string; first_prompt: string | null; last_preview: string | null;
  cwd: string | null; canonical_cwd: string | null; project_id: string | null; worktree_path: string | null;
  worktree_branch: string | null; created_at: string | null; updated_at: string; message_count: number;
  total_tokens: number | null; channel_id: string | null; channel_archived: number | null;
  is_internal: number; native_resume_supported: number;
};
type ListQuery = {
  scope: AgentHistoryScope; worktreePath?: string; query: string; agents: ExternalAgentName[];
  limit: number; cursor?: string; restorable: boolean; linked: boolean;
};

function includesRemoteDirectory(root: string, directory: string) {
  if (!path.posix.isAbsolute(root) || !path.posix.isAbsolute(directory)) return false;
  const base = path.posix.normalize(root).replace(/\/+$/, "");
  const target = path.posix.normalize(directory).replace(/\/+$/, "");
  return target === base || target.startsWith(base + "/");
}

function inRemoteScope(session: ExternalAgentSessionRecord, project: Project, { scope, worktreePath }: Pick<ListQuery, "scope" | "worktreePath">) {
  if (scope === "all") return true;
  const root = scope === "worktree" && worktreePath ? worktreePath : project.root;
  if (!session.cwd) return scope === "project";
  return includesRemoteDirectory(root, session.cwd);
}

function remoteRecord(session: ExternalAgentSessionRecord, project: Project, scope: AgentHistoryScope) {
  if (!session.cwd && scope !== "all") {
    return { ...session, projectId: project.id, title: session.providerSessionId, firstPrompt: undefined, transcriptAvailable: false };
  }
  return { ...session, projectId: project.id };
}

const IDLE: AgentHistoryScan = { status: "idle", filesSeen: 0, sessionsSeen: 0, errors: 0 };
const sessionOrder = "CASE src.state WHEN 'indexed' THEN 0 WHEN 'unreadable' THEN 1 ELSE 2 END, s.updated_at DESC, src.path";
// Explicit history links win; otherwise match a native haoAgent session bound to the same
// provider session. A reset old runtime row under an active channel must not match.
const resolvedChannelId = `COALESCE(link.channel_id, (
  SELECT x.candidate_channel FROM (
    SELECT r.channel_id AS candidate_channel,
      CASE WHEN r.status = 'active' AND c.archived = 0 THEN 0 ELSE 1 END AS active_rank,
      CASE WHEN c.project_id IS s.project_id THEN 0 ELSE 1 END AS project_rank,
      r.last_active_at AS last_active
    FROM runtime_sessions r JOIN channels c ON c.id = r.channel_id
    WHERE r.runtime_type = ${runtimeTypeForAgent}
      AND r.external_session_id = s.provider_session_id
      AND c.type = 'dm'
      AND c.host_id IS NULL
      AND ((r.status = 'active' AND c.archived = 0) OR (c.archived = 1 AND c.project_id IS s.project_id))
  ) x
  ORDER BY x.active_rank, x.project_rank, x.last_active DESC
  LIMIT 1
))`;
// Duplicate copies with the same history ID share their visibility.
const sessionColumns = `s.*, src.agent, src.source_key, src.fingerprint, src.state, ${resolvedChannelId} AS channel_id,
  MAX(CASE WHEN ${internalSession} THEN 1 ELSE 0 END) OVER (PARTITION BY s.id) AS is_internal`;
const publicText = (value: string | undefined, length: number) =>
  value ? redactSensitiveText(value).text.slice(0, length) : null;

function record(row: SessionRow): ExternalAgentSessionRecord {
  return {
    id: row.id, agent: row.agent, providerSessionId: row.provider_session_id, title: row.title,
    firstPrompt: row.first_prompt ?? undefined, lastMessagePreview: row.last_preview ?? undefined,
    cwd: row.cwd ?? undefined, projectId: row.project_id ?? undefined, worktreePath: row.worktree_path ?? undefined,
    worktreeBranch: row.worktree_branch ?? undefined, createdAt: row.created_at ?? undefined, updatedAt: row.updated_at,
    messageCount: row.message_count, totalTokens: row.total_tokens ?? undefined, sourceState: row.state,
    supportsNativeResume: row.state === "indexed" && row.native_resume_supported !== 0 && Boolean(row.canonical_cwd && row.project_id),
    transcriptAvailable: true,
    sourcePath: row.source_path,
    sourceKind: "local",
    linkedChannelId: row.channel_id ?? undefined,
    ...(row.channel_id && row.channel_archived === 1 ? { linkedChannelArchived: true } : {}),
  };
}

export interface AgentHistoryServiceOptions {
  remoteSsh?: RemoteHistoryGateway | (() => RemoteHistoryGateway | undefined);
  acpListSessions?: (project: Project, signal: AbortSignal) => Promise<AcpHistorySessionSummary[]>;
}

function decodeHistoryCursor(raw: string): [string, string] {
  let cursor: unknown;
  try { cursor = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")); } catch { /* validated below */ }
  if (!Array.isArray(cursor) || cursor.length !== 2 || !cursor.every(item => typeof item === "string")) {
    throw AgentHistoryError.coded(400, "agentHistory.invalidCursor");
  }
  return [cursor[0], cursor[1]];
}

function encodeHistoryCursor(updatedAt: string, id: string): string {
  return Buffer.from(JSON.stringify([updatedAt, id])).toString("base64url");
}

export class AgentHistoryError extends Error {
  readonly code?: SharedMessageKey;
  readonly params?: Record<string, string | number>;
  constructor(
    readonly status: number,
    messageOrCode: string,
    code?: SharedMessageKey,
    params?: Record<string, string | number>,
  ) {
    super(code ? formatMessage(code, "zh-CN", params) : messageOrCode);
    this.code = code;
    this.params = params;
  }
  static coded(status: number, code: SharedMessageKey, params?: Record<string, string | number>) {
    return new AgentHistoryError(status, "", code, params);
  }
}

export class AgentHistoryService {
  private active?: Promise<void>;
  private progress?: AgentHistoryScan;
  private readonly shutdown = new AbortController();
  private get stopping() { return this.shutdown.signal.aborted; }
  private previewReaders = 0;
  private remoteScannerInstance?: { gateway: RemoteHistoryGateway; scanner: RemoteHistoryScanner };

  constructor(
    private readonly db: DatabaseSync,
    private readonly runtimeEnv: (type: HistoryRestoreBinding["runtimeType"]) => Record<string, string> | undefined = () => undefined,
    private readonly options: AgentHistoryServiceOptions = {},
  ) {
    db.prepare(`UPDATE external_agent_scan_runs SET status = 'partial', finished_at = ?
      WHERE finished_at IS NULL`).run(new Date().toISOString());
  }

  private getRemoteScanner(): RemoteHistoryScanner | undefined {
    const raw = this.options.remoteSsh;
    const gateway = typeof raw === "function" ? raw() : raw;
    if (!gateway) return undefined;
    if (!this.remoteScannerInstance || this.remoteScannerInstance.gateway !== gateway) {
      this.remoteScannerInstance = { gateway, scanner: new RemoteHistoryScanner(gateway) };
    }
    return this.remoteScannerInstance.scanner;
  }

  private async validRemoteWorktree(project: Project, scope: AgentHistoryScope, worktreePath?: string) {
    if (scope !== "worktree" || !worktreePath || includesRemoteDirectory(project.root, worktreePath)) return true;
    const gateway = this.remoteScannerInstance?.gateway;
    if (!project.host_id || !gateway?.execGit || !path.posix.isAbsolute(worktreePath)) return false;
    const worktrees = await remoteListWorktrees(args => gateway.execGit!(project.host_id!, project.root, args));
    this.checkRemoteBinding(project);
    return worktrees.some(tree => includesRemoteDirectory(tree.path, worktreePath));
  }

  private async listRemote(project: Project, options: ListQuery): Promise<AgentHistoryList> {
    const hostId = project.host_id!;
    const scanner = this.getRemoteScanner();
    if (!scanner) {
      return {
        sessions: [],
        scan: { ...IDLE, remoteOffline: true },
        remote: true,
        remoteStatus: "host_offline",
        hostId,
      };
    }
    const result = await scanner.scan(hostId);
    if (result.status === "host_offline" || result.status === "remote_offline") {
      return {
        sessions: [],
        scan: result.scan,
        remote: true,
        remoteStatus: result.status,
        hostId,
        hostState: result.hostState,
        hostError: result.hostError,
      };
    }
    this.checkRemoteBinding(project);
    const validWorktree = await this.validRemoteWorktree(project, options.scope, options.worktreePath);
    let items = validWorktree ? result.sessions.filter(session => inRemoteScope(session, project, options))
      .map(session => remoteRecord(session, project, options.scope)) : [];
    if (options.agents.length) {
      const allow = new Set(options.agents);
      items = items.filter(s => allow.has(s.agent));
    }
    if (options.query) {
      const q = options.query.toLowerCase();
      items = items.filter(s =>
        s.title.toLowerCase().includes(q)
        || (s.firstPrompt?.toLowerCase().includes(q) ?? false)
        || (s.cwd?.toLowerCase().includes(q) ?? false),
      );
    }
    if (options.restorable) items = items.filter(s => s.supportsNativeResume);
    if (options.linked) items = items.filter(s => Boolean(s.linkedChannelId));
    items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
    if (options.cursor) {
      const [cursorTime, cursorId] = decodeHistoryCursor(options.cursor);
      items = items.filter(s => s.updatedAt < cursorTime || (s.updatedAt === cursorTime && s.id < cursorId));
    }
    const page = items.slice(0, options.limit);
    const tail = page.at(-1);
    return {
      sessions: page,
      nextCursor: tail && items.length > page.length ? encodeHistoryCursor(tail.updatedAt, tail.id) : undefined,
      scan: result.scan,
      remote: true,
      remoteStatus: result.status,
      hostId,
      hostState: result.hostState,
      hostError: result.hostError,
      cachedAt: result.cachedAt,
    };
  }

  private assertOpen() {
    if (this.stopping) throw AgentHistoryError.coded(503, "agentHistory.stopping");
  }

  private project(id: string): Project {
    this.assertOpen();
    const project = this.db.prepare("SELECT id, root, host_id FROM projects WHERE id = ?").get(id) as Project | undefined;
    if (!project) throw AgentHistoryError.coded(404, "agentHistory.projectRemoved");
    return project;
  }

  scanStatus(): AgentHistoryScan {
    this.assertOpen();
    if (this.progress) return { ...this.progress };
    const previous = this.db.prepare("SELECT * FROM external_agent_scan_runs ORDER BY id DESC LIMIT 1").get() as
      { status: "finished" | "partial"; files_seen: number; sessions_seen: number; errors_json: string; finished_at: string } | undefined;
    if (!previous) return IDLE;
    const agentErrors: NonNullable<AgentHistoryScan["agentErrors"]> = JSON.parse(previous.errors_json);
    return {
      status: previous.status, filesSeen: previous.files_seen, sessionsSeen: previous.sessions_seen,
      errors: agentErrors.reduce((total, item) => total + item.errors, 0), agentErrors, finishedAt: previous.finished_at,
    };
  }

  async start(projectId: string): Promise<AgentHistoryScan> {
    const project = this.project(projectId);
    if (project.host_id) return this.refreshRemote(project.host_id);
    return this.startLocal();
  }

  private async refreshRemote(hostId: string): Promise<AgentHistoryScan> {
    const result = await this.getRemoteScanner()?.scan(hostId, { force: true });
    if (!result) return { ...IDLE, status: "partial", errors: 1, remoteOffline: true, remoteStatus: "host_offline" };
    return { ...result.scan, remoteStatus: result.status };
  }

  private startLocal(): AgentHistoryScan {
    if (this.active) return this.scanStatus();
    const startedAt = new Date().toISOString();
    const finishedAt = this.scanStatus().finishedAt;
    const run = this.db.prepare("INSERT INTO external_agent_scan_runs (started_at, status) VALUES (?, 'scanning')").run(startedAt);
    this.progress = { ...IDLE, status: "scanning", finishedAt, agentErrors: [] };
    this.active = this.scan().catch(() => this.noteError(LOCAL_HISTORY_AGENTS[0])).finally(() => {
      try {
        const progress = this.progress!;
        const finished = new Date().toISOString();
        this.db.prepare(`UPDATE external_agent_scan_runs SET finished_at=?, status=?, files_seen=?, sessions_seen=?, errors_json=?
          WHERE id=?`).run(finished, progress.errors || this.stopping ? "partial" : "finished", progress.filesSeen,
          progress.sessionsSeen, JSON.stringify(progress.agentErrors), run.lastInsertRowid);
        this.db.prepare("DELETE FROM external_agent_scan_runs WHERE finished_at < ?").run(
          new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
        );
      } catch (error) {
        console.warn("Agent history could not save scan status", (error as NodeJS.ErrnoException).code ?? "unknown");
      } finally {
        this.progress = undefined;
        this.active = undefined;
      }
    });
    return this.scanStatus();
  }

  async waitForCurrent(projectId: string) {
    const project = this.project(projectId);
    if (project.host_id) return this.refreshRemote(project.host_id);
    this.startLocal();
    const timer = new AbortController();
    try {
      await Promise.race([this.active, delay(12_000, undefined, { signal: timer.signal, ref: false })]);
      return this.scanStatus();
    } finally {
      timer.abort();
    }
  }

  async close() {
    this.shutdown.abort();
    await this.active;
  }

  private noteError(agent: ExternalAgentName) {
    const progress = this.progress!;
    progress.errors++;
    const entry = progress.agentErrors!.find(item => item.agent === agent);
    if (entry) entry.errors++;
    else progress.agentErrors!.push({ agent, errors: 1 });
  }

  private async locations(projects: Project[]): Promise<Location[]> {
    const groups = await Promise.all(projects.map(async project => {
      const root = await canonicalDirectory(project.root);
      if (!root) return [];
      const locations: Location[] = [{ projectId: project.id, path: root }];
      const registry = await listRegisteredWorktrees(project.root).catch(() => undefined);
      if (!registry) return locations;
      for (const tree of registry.worktrees) {
        if (tree.missing) continue;
        const directory = path.join(tree.path, registry.prefix);
        const canonical = await canonicalDirectory(directory);
        if (canonical && canonical !== root) {
          locations.push({ projectId: project.id, path: canonical, worktreePath: directory, branch: tree.branch });
        }
      }
      return locations;
    }));
    return groups.flat().sort((a, b) => b.path.length - a.path.length
      || Number(Boolean(a.worktreePath)) - Number(Boolean(b.worktreePath))
      || a.projectId.localeCompare(b.projectId));
  }

  private async scanEnvironments(agent: ExternalAgentName): Promise<Map<string, NodeJS.ProcessEnv | undefined>> {
    const runtimeVars = this.runtimeEnv(NATIVE_RUNTIMES[agent]);
    let managed: NodeJS.ProcessEnv | undefined;
    if (agent === "antigravity") {
      const picked: NodeJS.ProcessEnv = {};
      for (const name of ANTIGRAVITY_HISTORY_ENV_KEYS) {
        if (runtimeVars?.[name]) picked[name] = runtimeVars[name];
      }
      if (Object.keys(picked).length > 0) managed = picked;
    } else {
      const variable = HISTORY_ENV[agent];
      if (runtimeVars?.[variable]) managed = { [variable]: runtimeVars[variable] };
    }
    // Only the native storage location goes to the worker. Account credentials stay in the runtime launcher.
    const environments = new Map<string, NodeJS.ProcessEnv | undefined>();
    for (const env of [undefined, ...(managed ? [managed] : [])]) {
      for (const key of await resolveHistoryHomes(agent, env)) {
        if (!environments.has(key)) environments.set(key, env);
      }
    }
    return environments;
  }

  private async scan() {
    const projects = this.db.prepare("SELECT id, root, host_id FROM projects WHERE host_id IS NULL").all() as Project[];
    const locations = await this.locations(projects);
    const dirs = new Map<string, Promise<string | undefined>>();
    const canonical = (cwd: string) => {
      if (!dirs.has(cwd)) dirs.set(cwd, canonicalDirectory(cwd));
      return dirs.get(cwd)!;
    };
    const locate = (cwd?: string) => cwd ? locations.find(location => includesDirectory(location.path, cwd)) : undefined;
    for (const agent of LOCAL_HISTORY_AGENTS) {
      if (this.stopping) return;
      try {
        await withHistoryReader(async call => {
          const seen = new Set<string>();
          const environments = await this.scanEnvironments(agent);
          async function* sources() {
            for (const env of new Set(environments.values())) {
              await call({ type: "discover", agent, env });
              let source: HistorySource | undefined;
              while ((source = await call<HistorySource | undefined>({ type: "next" }))) yield { source, env };
            }
          }
          for await (const { source, env } of sources()) {
            if (this.stopping) return;
            if (seen.has(source.path)) continue;
            seen.add(source.path);
            this.progress!.filesSeen++;
            const existing = this.db.prepare("SELECT fingerprint, source_key, state FROM external_agent_sources WHERE path=?")
              .get(source.path);
            if (existing?.fingerprint === source.fingerprint && existing.source_key === source.key && existing.state === "indexed") {
              const rows = this.db.prepare("SELECT id, cwd FROM external_agent_sessions WHERE source_path=?")
                .all(source.path) as Array<{ id: string; cwd: string | null }>;
              const update = this.db.prepare(`UPDATE external_agent_sessions SET canonical_cwd=?, project_id=?, worktree_path=?, worktree_branch=?
                WHERE source_path=? AND id=? AND (canonical_cwd IS NOT ? OR project_id IS NOT ? OR worktree_path IS NOT ? OR worktree_branch IS NOT ?)`);
              for (const row of rows) {
                const directory = row.cwd ? await canonical(row.cwd) : undefined;
                const location = locate(directory);
                const binding = [directory ?? null, location?.projectId ?? null, location?.worktreePath ?? null, location?.branch ?? null];
                update.run(...binding, source.path, row.id, ...binding);
              }
              this.progress!.sessionsSeen += rows.length;
              continue;
            }
            let sessions: SourceSession[];
            try {
              sessions = await call<SourceSession[]>({ type: "scan", source, env });
            } catch (error) {
              if (!(error instanceof HistoryReadError)) throw error;
              this.noteError(agent);
              this.db.prepare("UPDATE external_agent_sources SET state=? WHERE path=?").run(error.state, source.path);
              continue;
            }
            const rows = await Promise.all(sessions.map(async session => {
              const directory = session.cwd ? await canonical(session.cwd) : undefined;
              return { session, directory, location: locate(directory) };
            }));
            if (this.stopping) return;
            this.saveSource(source, rows);
            this.progress!.sessionsSeen += rows.length;
          }
          if (!this.stopping) {
            const gone = this.db.prepare("SELECT path, source_key FROM external_agent_sources WHERE agent=? AND state <> 'missing'").all(agent);
            const markMissing = this.db.prepare("UPDATE external_agent_sources SET state='missing' WHERE path=?");
            // Temporarily deselected accounts keep their index and are checked if selected again.
            for (const row of gone) {
              if (!seen.has(String(row.path)) && environments.has(String(row.source_key))) markMissing.run(row.path);
            }
          }
        }, this.shutdown.signal);
      } catch {
        if (!this.stopping) this.noteError(agent);
      }
    }
    if (!this.stopping) {
      // Retain internal provenance even after a group runtime rolls over to a new native ID.
      this.db.exec(`UPDATE external_agent_sessions SET internal=1 WHERE internal=0 AND id IN (
        SELECT s.id ${sessionFrom} WHERE ${internalSession}
      )`);
    }
  }

  private saveSource(source: HistorySource, rows: Array<{ session: SourceSession; directory?: string; location?: Location }>) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`INSERT INTO external_agent_sources (path, agent, source_key, fingerprint, state) VALUES (?, ?, ?, ?, 'indexed')
        ON CONFLICT(path) DO UPDATE SET source_key=excluded.source_key, fingerprint=excluded.fingerprint, state=excluded.state`)
        .run(source.path, source.agent, source.key, source.fingerprint);

      const insert = this.db.prepare(`INSERT INTO external_agent_sessions
        (id, source_path, provider_session_id, title, first_prompt, last_preview, cwd, canonical_cwd, project_id, worktree_path,
          worktree_branch, created_at, updated_at, message_count, total_tokens, internal, native_resume_supported)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const internalIds = new Set(this.db.prepare("SELECT id FROM external_agent_sessions WHERE source_path=? AND internal=1")
        .all(source.path).map(row => row.id));
      this.db.prepare("DELETE FROM external_agent_sessions WHERE source_path=?").run(source.path);
      for (const { session, directory, location } of rows) {
        const id = "ahs_" + createHash("sha256").update(JSON.stringify(["local", source.agent, source.key, session.providerSessionId])).digest("hex");
        insert.run(id, source.path, session.providerSessionId, publicText(session.title, 200) || session.providerSessionId,
          publicText(session.firstPrompt, 600), publicText(session.lastMessagePreview, 600), session.cwd ?? null, directory ?? null,
          location?.projectId ?? null, location?.worktreePath ?? null, location?.branch ?? null, session.createdAt ?? null,
          session.updatedAt, session.messageCount, session.totalTokens ?? null, Number(internalIds.has(id)),
          Number(session.nativeResumeSupported !== false));
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async list(projectId: string, options: ListQuery): Promise<AgentHistoryList> {
    const project = this.project(projectId);
    if (project.host_id) return this.listRemote(project, options);
    const params: SQLInputValue[] = [];
    const predicates: string[] = ["row_number = 1", "is_internal = 0"];
    if (options.scope !== "all") {
      predicates.push("project_id = ?");
      params.push(project.id);
    }
    if (options.scope === "worktree") {
      const requested = await canonicalDirectory(options.worktreePath ?? project.root);
      const root = await canonicalDirectory(project.root);
      this.assertOpen();
      if (!requested) return { sessions: [], scan: this.scanStatus(), remote: false };
      if (requested === root) {
        predicates.push("worktree_path IS NULL");
      } else {
        // Accept an active channel cwd inside a linked worktree. Candidates
        // come from this project's indexed, registered worktree paths.
        const paths = this.db.prepare(`SELECT DISTINCT worktree_path FROM external_agent_sessions
          WHERE project_id=? AND worktree_path IS NOT NULL`).all(project.id);
        const directories = await Promise.all(paths.map(async row => ({
          path: String(row.worktree_path), canonical: await canonicalDirectory(String(row.worktree_path)),
        })));
        const match = directories.filter(directory => directory.canonical && includesDirectory(directory.canonical, requested))
          .sort((a, b) => b.canonical!.length - a.canonical!.length)[0];
        if (!match) return { sessions: [], scan: this.scanStatus(), remote: false };
        predicates.push("worktree_path = ?");
        params.push(match.path);
      }
    }
    if (options.agents.length) {
      predicates.push(`agent IN (${options.agents.map(() => "?").join(",")})`);
      params.push(...options.agents);
    }
    if (options.query) {
      const pattern = "%" + options.query.replace(/[\\%_]/g, "\\$&") + "%";
      predicates.push(`(title LIKE ? ESCAPE '\\' OR first_prompt LIKE ? ESCAPE '\\'
        OR last_preview LIKE ? ESCAPE '\\' OR cwd LIKE ? ESCAPE '\\')`);
      params.push(pattern, pattern, pattern, pattern);
    }
    if (options.restorable) predicates.push("state='indexed' AND native_resume_supported = 1 AND canonical_cwd IS NOT NULL AND project_id IS NOT NULL");
    if (options.linked) predicates.push("channel_id IS NOT NULL");
    if (options.cursor) {
      const cursor = decodeHistoryCursor(options.cursor);
      predicates.push("(updated_at, id) < (?, ?)");
      params.push(...cursor);
    }
    this.assertOpen();
    const rows = this.db.prepare(`WITH ranked AS (SELECT ${sessionColumns},
      ROW_NUMBER() OVER (PARTITION BY s.id ORDER BY ${sessionOrder}) AS row_number ${sessionFrom}),
      resolved AS (SELECT ranked.*, COALESCE((SELECT c.archived FROM channels c WHERE c.id = ranked.channel_id), 0) AS channel_archived FROM ranked)
      SELECT * FROM resolved WHERE ${predicates.join(" AND ")} ORDER BY updated_at DESC, id DESC LIMIT ?`)
      .all(...params, options.limit + 1) as SessionRow[];
    const page = rows.slice(0, options.limit);
    const tail = page.at(-1);
    const sessions = page.map(record);
    // Optional ACP session/list merge (only for first page so SQL cursor pagination stays deterministic).
    if (!options.cursor && this.options.acpListSessions) {
      try {
        const acpRows = await this.options.acpListSessions(project, this.shutdown.signal);
        const managed = this.db.prepare(`SELECT 1 FROM internal_agent_runtime_sessions
          WHERE runtime_type = 'dsh' AND provider_session_id = ?`);
        for (const item of acpRows) {
          if (hasGroupPrompt(item.firstPrompt) || hasGroupPrompt(item.title) || managed.get(item.providerSessionId)) continue;
          const id = "ahs_" + createHash("sha256").update(JSON.stringify(["acp", project.id, item.providerSessionId])).digest("hex");
          if (sessions.some(existing => existing.id === id)) continue;
          if (options.query) {
            const q = options.query.toLowerCase();
            if (!(item.title?.toLowerCase().includes(q) || item.firstPrompt?.toLowerCase().includes(q) || item.cwd?.toLowerCase().includes(q))) {
              continue;
            }
          }
          sessions.push({
            id,
            agent: "dsh",
            providerSessionId: item.providerSessionId,
            title: item.title || item.providerSessionId,
            firstPrompt: item.firstPrompt,
            cwd: item.cwd,
            projectId: project.id,
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
            messageCount: item.messageCount ?? 0,
            totalTokens: item.totalTokens,
            sourceState: "indexed",
            supportsNativeResume: Boolean(item.cwd),
            transcriptAvailable: item.transcriptAvailable,
            sourceKind: "acp",
          });
        }
      } catch {
        // ACP session/list is optional; never break local history on unsupported or failed probes.
      }
    }
    return {
      sessions,
      nextCursor: tail && rows.length > page.length ? encodeHistoryCursor(tail.updated_at, tail.id) : undefined,
      scan: this.scanStatus(), remote: false,
    };
  }

  private session(id: string, purpose: "read" | "restore" = "read"): SessionRow {
    this.assertOpen();
    const row = this.db.prepare(`SELECT ${sessionColumns},
      COALESCE((SELECT c.archived FROM channels c WHERE c.id = ${resolvedChannelId}), 0) AS channel_archived
      ${sessionFrom} WHERE s.id=? ORDER BY ${sessionOrder} LIMIT 1`).get(id) as SessionRow | undefined;
    if (!row) throw AgentHistoryError.coded(404, "agentHistory.sessionMissing");
    if (row.is_internal) {
      if (purpose === "restore") throw AgentHistoryError.coded(409, "agentHistory.internalSession");
      throw AgentHistoryError.coded(404, "agentHistory.sessionMissing");
    }
    return row;
  }

  private async remoteSession(id: string, location?: AgentHistoryLocation) {
    this.assertOpen();
    if (!location) throw AgentHistoryError.coded(404, "agentHistory.sessionMissing");
    const project = this.project(location.projectId);
    if (!project.host_id) throw AgentHistoryError.coded(404, "agentHistory.sessionMissing");
    const hostId = project.host_id;
    const scanner = this.getRemoteScanner();
    if (!scanner) throw AgentHistoryError.coded(503, "agentHistory.remoteHostOffline");
    let session = scanner.find(hostId, id);
    if (!session) {
      const result = await scanner.scan(hostId);
      this.checkRemoteBinding(project);
      if (result.status === "reader_unavailable") throw AgentHistoryError.coded(409, "agentHistory.remoteReaderUnavailable");
      if (result.status === "error") throw AgentHistoryError.coded(502, "agentHistory.remoteReadFailed");
      if (result.status !== "available") throw AgentHistoryError.coded(503, "agentHistory.remoteHostOffline");
      session = scanner.find(hostId, id);
    }
    const scope = location.scope ?? "project";
    if (!session || !inRemoteScope(session, project, { scope, worktreePath: location.worktreePath })
      || !await this.validRemoteWorktree(project, scope, location.worktreePath)) {
      throw AgentHistoryError.coded(404, "agentHistory.sessionMissing");
    }
    return { hostId, scanner, project, session: remoteRecord(session, project, scope) };
  }

  private checkRemoteBinding(project: Project) {
    const current = this.project(project.id);
    if (current.host_id !== project.host_id || current.root !== project.root) {
      throw AgentHistoryError.coded(404, "agentHistory.sessionMissing");
    }
  }

  private localSession(id: string, location?: AgentHistoryLocation) {
    return location && this.project(location.projectId).host_id ? undefined : this.session(id);
  }

  async detail(id: string, location?: AgentHistoryLocation) {
    const local = this.localSession(id, location);
    return local ? record(local) : (await this.remoteSession(id, location)).session;
  }

  private async read(row: SessionRow, before: number | undefined, limit: number): Promise<AgentHistoryTranscript> {
    if (row.state === "missing") throw AgentHistoryError.coded(409, "agentHistory.transcriptMissing");
    if (this.previewReaders >= 4 || this.stopping) throw AgentHistoryError.coded(429, "agentHistory.transcriptBusy");
    this.previewReaders++;
    try {
      const environments = await this.scanEnvironments(row.agent).catch(() => new Map<string, NodeJS.ProcessEnv | undefined>());
      if (!environments.has(row.source_key)) throw AgentHistoryError.coded(409, "agentHistory.wrongAccount");
      return await withHistoryReader(call => call<AgentHistoryTranscript>({
        type: "read", source: { agent: row.agent, path: row.source_path, key: row.source_key, fingerprint: row.fingerprint },
        providerSessionId: row.provider_session_id, before, limit, env: environments.get(row.source_key),
      }), this.shutdown.signal);
    } catch (error) {
      if (error instanceof AgentHistoryError) throw error;
      const state = error instanceof HistoryReadError ? error.state : "unreadable";
      // Shared SQLite lookups (OpenCode, Antigravity) can fail for one session while the database is still valid.
      if (!this.stopping && error instanceof HistoryReadError
        && ((row.agent !== "opencode" && row.agent !== "antigravity") || state === "missing")) {
        this.db.prepare("UPDATE external_agent_sources SET state=? WHERE path=? AND fingerprint=?")
          .run(state, row.source_path, row.fingerprint);
      }
      throw AgentHistoryError.coded(409, state === "missing"
        ? "agentHistory.transcriptMissing"
        : "agentHistory.transcriptUnreadable");
    } finally {
      this.previewReaders--;
    }
  }

  private async readRemote(id: string, before: number | undefined, limit: number, location?: AgentHistoryLocation) {
    if (this.previewReaders >= 4 || this.stopping) throw AgentHistoryError.coded(429, "agentHistory.transcriptBusy");
    this.previewReaders++;
    try {
      const { hostId, scanner, session, project } = await this.remoteSession(id, location);
      if (!session.transcriptAvailable) throw AgentHistoryError.coded(409, "agentHistory.remoteTranscriptUnavailable");
      const source = await scanner.readTranscript(hostId, id, this.shutdown.signal);
      const page = await withHistoryReader(call => call<AgentHistoryTranscript>({
        type: "readRemote", ...source, providerSessionId: session.providerSessionId, cwd: session.cwd, before, limit,
      }), this.shutdown.signal);
      this.checkRemoteBinding(project);
      return page;
    } catch (error) {
      if (error instanceof AgentHistoryError) throw error;
      if (error instanceof RemoteTranscriptError) {
        switch (error.reason) {
          case "unavailable": throw AgentHistoryError.coded(409, "agentHistory.remoteTranscriptUnavailable");
          case "readerUnavailable": throw AgentHistoryError.coded(409, "agentHistory.remoteReaderUnavailable");
          case "offline": throw AgentHistoryError.coded(503, "agentHistory.remoteHostOffline");
          case "missing": throw AgentHistoryError.coded(409, "agentHistory.transcriptMissing");
          case "tooLarge": throw AgentHistoryError.coded(413, "agentHistory.remoteTranscriptTooLarge", { limit: REMOTE_TRANSCRIPT_LIMIT_MIB });
        }
      }
      throw AgentHistoryError.coded(502, "agentHistory.remoteReadFailed");
    } finally {
      this.previewReaders--;
    }
  }

  async messages(id: string, before: number | undefined, limit: number, location?: AgentHistoryLocation): Promise<AgentHistoryTranscript> {
    const local = this.localSession(id, location);
    const page = local ? await this.read(local, before, limit) : await this.readRemote(id, before, limit, location);
    return { ...page, messages: page.messages.map(message => ({ ...message, content: publicText(message.content, 8_000) ?? "" })) };
  }

  async clear(id: string, location?: AgentHistoryLocation) {
    if (!this.localSession(id, location)) {
      const { hostId, scanner } = await this.remoteSession(id, location);
      scanner.invalidate(hostId);
      return;
    }
    if (this.active) throw AgentHistoryError.coded(409, "agentHistory.scanInProgress");
    this.db.prepare(`UPDATE external_agent_sources SET fingerprint='' WHERE path IN
      (SELECT source_path FROM external_agent_sessions WHERE id=?)`).run(id);
    this.db.prepare("DELETE FROM external_agent_sessions WHERE id=?").run(id);
  }

  async prepareRestore(id: string, projectId: string, worktreePath?: string): Promise<HistoryRestoreBinding> {
    const project = this.project(projectId);
    if (project.host_id) throw AgentHistoryError.coded(409, "agentHistory.localRestoreOnly");
    const row = this.session(id, "restore");
    if (row.native_resume_supported === 0) {
      throw AgentHistoryError.coded(409, "agentHistory.readOnlySession");
    }
    if (row.project_id !== projectId || !row.cwd || !row.canonical_cwd) {
      throw AgentHistoryError.coded(409, "agentHistory.cwdUnavailable");
    }
    const directory = await canonicalDirectory(row.cwd);
    const locations = await this.locations([project]);
    const location = directory && locations.find(candidate => includesDirectory(candidate.path, directory));
    if (!location || directory !== row.canonical_cwd) {
      throw AgentHistoryError.coded(409, "agentHistory.cwdChanged");
    }
    if (worktreePath) {
      const target = await canonicalDirectory(worktreePath);
      const targetLocation = target && locations.find(candidate => includesDirectory(candidate.path, target));
      if (!targetLocation || targetLocation.path !== location.path) {
        throw AgentHistoryError.coded(409, "agentHistory.originalWorktree");
      }
    }
    const probe = await this.read(row, undefined, 1);
    this.session(id, "restore");
    return {
      id, cwd: row.cwd, canonicalCwd: row.canonical_cwd, worktreeBranch: location.branch, runtimeType: NATIVE_RUNTIMES[row.agent],
      providerSessionId: row.provider_session_id, storageHome: row.source_key, title: row.title,
      cutoffMessageCount: probe.totalCount,
    };
  }
}
