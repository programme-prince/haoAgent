import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { DEFAULT_FEISHU_ACCOUNT_ID } from "@haoagent/shared";
import { installInternalHistoryTracking } from "../agent-history/internal.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as {
  DatabaseSync: new (location: string) => DatabaseSyncType;
};

const SUBSESSION_TASK_COLUMNS = `
    id TEXT PRIMARY KEY,
    parent_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    child_id TEXT NOT NULL,
    title TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'running',
    delivery TEXT NOT NULL,
    batch_id TEXT,
    wake_trace_id TEXT,
    result TEXT NOT NULL DEFAULT '',
    activity TEXT NOT NULL DEFAULT '已派发',
    created_at TEXT,
    report_recorded INTEGER NOT NULL DEFAULT 0,
    formation_id TEXT,
    updated_at TEXT NOT NULL
`;

const SUBSESSION_TASK_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_subtask_parent ON subsession_tasks(parent_id, delivery, state);
CREATE INDEX IF NOT EXISTS idx_subtask_child ON subsession_tasks(child_id, id DESC);
`;

export const DAEMON_SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA cache_size = -16384;
PRAGMA temp_store = MEMORY;

CREATE TABLE IF NOT EXISTS bots (
    id                  TEXT PRIMARY KEY,
    name                TEXT NOT NULL,
    avatar              TEXT DEFAULT '',
    role                TEXT NOT NULL,
    persona_path        TEXT NOT NULL,
    memory_path         TEXT NOT NULL,
    is_master           INTEGER NOT NULL DEFAULT 0,
    allow_cross_bot_search INTEGER NOT NULL DEFAULT 0,
    runtime_type        TEXT NOT NULL,
    runtime_config_json TEXT NOT NULL DEFAULT '{}',
    workspace_root      TEXT DEFAULT '',
    approval_policy     TEXT NOT NULL DEFAULT 'auto-safe',
    session_approval_policy TEXT DEFAULT NULL,
    extra_mcp_json      TEXT NOT NULL DEFAULT '[]',
    enabled             INTEGER NOT NULL DEFAULT 1,
    sort_order          INTEGER NOT NULL DEFAULT 0,
    builtin_key         TEXT DEFAULT NULL,
    builtin_hash        TEXT DEFAULT NULL,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
    id                  TEXT PRIMARY KEY,
    name                TEXT NOT NULL,
    root                TEXT NOT NULL,
    host_id             TEXT REFERENCES remote_hosts(id),
    preferences         TEXT NOT NULL DEFAULT '{}',
    sort_order          INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS external_agent_sources (
    path TEXT PRIMARY KEY,
    agent TEXT NOT NULL,
    source_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    state TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS external_agent_sessions (
    id TEXT NOT NULL,
    source_path TEXT NOT NULL REFERENCES external_agent_sources(path) ON DELETE CASCADE,
    provider_session_id TEXT NOT NULL,
    title TEXT NOT NULL,
    first_prompt TEXT,
    last_preview TEXT,
    cwd TEXT,
    canonical_cwd TEXT,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    worktree_path TEXT,
    worktree_branch TEXT,
    created_at TEXT,
    updated_at TEXT NOT NULL,
    message_count INTEGER NOT NULL,
    total_tokens INTEGER,
    internal INTEGER NOT NULL DEFAULT 0,
    native_resume_supported INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (source_path, id)
);
CREATE INDEX IF NOT EXISTS external_agent_session_id ON external_agent_sessions(id);
CREATE INDEX IF NOT EXISTS external_agent_session_project ON external_agent_sessions(project_id, updated_at DESC, id);

CREATE TABLE IF NOT EXISTS external_agent_scan_runs (
    id INTEGER PRIMARY KEY,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    status TEXT NOT NULL,
    files_seen INTEGER NOT NULL DEFAULT 0,
    sessions_seen INTEGER NOT NULL DEFAULT 0,
    errors_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS external_agent_session_links (
    external_session_id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL UNIQUE REFERENCES channels(id) ON DELETE CASCADE,
    provider_session_id TEXT NOT NULL,
    runtime_type TEXT NOT NULL,
    storage_home TEXT NOT NULL,
    canonical_cwd TEXT NOT NULL,
    linked_at TEXT NOT NULL,
    cutoff_message_count INTEGER
);
CREATE TABLE IF NOT EXISTS project_runs (
    scope TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
    run_id TEXT UNIQUE NOT NULL,
    blocked_cwd TEXT UNIQUE,
    state TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS initialization_queues (
    channel_id TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
    items TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS channels (
    project_id          TEXT REFERENCES projects(id) ON DELETE SET NULL,
    host_id             TEXT REFERENCES remote_hosts(id),
    worktree_branch     TEXT,
    id                  TEXT PRIMARY KEY,
    type                TEXT NOT NULL,
    name                TEXT NOT NULL,
    master_bot_id       TEXT REFERENCES bots(id) ON DELETE SET NULL,
    workspace_root      TEXT DEFAULT '',
    max_hops            INTEGER NOT NULL DEFAULT 4,
    archived            INTEGER NOT NULL DEFAULT 0,
    archived_at         TEXT,
    pinned_at           TEXT,
    builtin_key         TEXT DEFAULT NULL,
    builtin_hash        TEXT DEFAULT NULL,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_members (
    channel_id          TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    bot_id              TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    joined_at           TEXT NOT NULL,
    PRIMARY KEY (channel_id, bot_id)
);

CREATE TABLE IF NOT EXISTS messages (
    id                  TEXT PRIMARY KEY,
    channel_id          TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    trace_id            TEXT NOT NULL,
    parent_message_id   TEXT REFERENCES messages(id) ON DELETE SET NULL,
    sender_type         TEXT NOT NULL,
    sender_bot_id       TEXT REFERENCES bots(id) ON DELETE SET NULL,
    target_bot_id       TEXT REFERENCES bots(id) ON DELETE SET NULL,
    hop_depth           INTEGER NOT NULL DEFAULT 0,
    group_reply_mode    TEXT,
    content             TEXT NOT NULL DEFAULT '',
    thought             TEXT DEFAULT '',
    tool_calls_json     TEXT DEFAULT '[]',
    blocks_json         TEXT DEFAULT '[]',
    attachments_json    TEXT DEFAULT '[]',
    error_json          TEXT,
    status              TEXT NOT NULL DEFAULT 'done',
    source_gateway      TEXT DEFAULT 'desktop',
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_channel_time ON messages(channel_id, id);
CREATE INDEX IF NOT EXISTS idx_messages_trace ON messages(trace_id);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    message_id UNINDEXED,
    channel_id UNINDEXED,
    sender_type UNINDEXED,
    tokenized_content,
    tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS conversation_turn_embeddings (
    message_id          TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    channel_id          TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    sender_type         TEXT NOT NULL,
    turn_text           TEXT NOT NULL,
    content_hash        TEXT NOT NULL,
    model               TEXT NOT NULL,
    dims                INTEGER NOT NULL,
    vector_blob         BLOB NOT NULL,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conv_turn_emb_channel ON conversation_turn_embeddings(channel_id, message_id);

CREATE TABLE IF NOT EXISTS turn_checkpoints (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    trace_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    status TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    expires_at INTEGER NOT NULL,
    before_disk BLOB NOT NULL,
    after_disk BLOB,
    UNIQUE(channel_id, turn_id, attempt)
);
CREATE INDEX IF NOT EXISTS idx_checkpoints_expiry ON turn_checkpoints(expires_at);

CREATE TABLE IF NOT EXISTS checkpoint_recoveries (
    checkpoint_id TEXT PRIMARY KEY REFERENCES turn_checkpoints(id) ON DELETE CASCADE,
    id TEXT NOT NULL UNIQUE,
    backup BLOB NOT NULL,
    state TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS message_revisions (
    id                  TEXT PRIMARY KEY,
    message_id          TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    channel_id          TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    selected_text       TEXT NOT NULL DEFAULT '',
    user_instruction    TEXT NOT NULL DEFAULT '',
    assistant_note      TEXT NOT NULL DEFAULT '',
    patches_json        TEXT NOT NULL DEFAULT '[]',
    status              TEXT NOT NULL DEFAULT 'applied',
    synced_to_runtime   INTEGER NOT NULL DEFAULT 1,
    created_at          TEXT NOT NULL,
    reverted_at         TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_message_revisions_msg ON message_revisions(message_id, id);
CREATE INDEX IF NOT EXISTS idx_message_revisions_channel_sync ON message_revisions(channel_id, synced_to_runtime, id);

CREATE TABLE IF NOT EXISTS token_usage (
    message_id TEXT NOT NULL, event_key TEXT NOT NULL,
    channel_id TEXT NOT NULL, bot_id TEXT NOT NULL, runtime TEXT NOT NULL, model TEXT NOT NULL,
    input INTEGER NOT NULL, output INTEGER NOT NULL, cached INTEGER,
    cache_write INTEGER, reported_cost_usd REAL, aggregated INTEGER,
    at TEXT NOT NULL,
    PRIMARY KEY (message_id, event_key)
);
CREATE INDEX IF NOT EXISTS idx_usage_at ON token_usage(at);
CREATE INDEX IF NOT EXISTS idx_usage_channel ON token_usage(channel_id, at);

CREATE TABLE IF NOT EXISTS usage_external (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    source            TEXT NOT NULL,
    session_id        TEXT NOT NULL,
    cwd               TEXT NOT NULL DEFAULT '',
    project_key       TEXT NOT NULL DEFAULT '',
    model             TEXT NOT NULL,
    input             INTEGER NOT NULL,
    output            INTEGER NOT NULL,
    cached            INTEGER,
    cache_write       INTEGER,
    reported_cost_usd REAL,
    at                TEXT NOT NULL,
    day               TEXT,
    event_key         TEXT NOT NULL,
    meta              TEXT,
    UNIQUE(source, session_id, event_key)
);
CREATE INDEX IF NOT EXISTS idx_usage_external_at ON usage_external(at);
CREATE INDEX IF NOT EXISTS idx_usage_external_source_at ON usage_external(source, at);
CREATE INDEX IF NOT EXISTS idx_usage_external_project_at ON usage_external(project_key, at);

CREATE TABLE IF NOT EXISTS turn_metrics (
    message_id        TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    channel_id        TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    bot_id            TEXT NOT NULL,
    runtime           TEXT NOT NULL,
    duration_ms       INTEGER NOT NULL,
    approval_wait_ms  INTEGER NOT NULL DEFAULT 0,
    ttft_sum_ms       INTEGER NOT NULL DEFAULT 0,
    ttft_count        INTEGER NOT NULL DEFAULT 0,
    gen_ms            INTEGER NOT NULL DEFAULT 0,
    gen_output_tokens INTEGER NOT NULL DEFAULT 0,
    request_timed     INTEGER NOT NULL DEFAULT 0,
    created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turn_metrics_channel ON turn_metrics(channel_id);

CREATE TABLE IF NOT EXISTS empty_turns (
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    attempt INTEGER NOT NULL, runtime TEXT NOT NULL, reason TEXT NOT NULL,
    native_turns INTEGER, input INTEGER, output INTEGER, action TEXT NOT NULL, at TEXT NOT NULL,
    PRIMARY KEY (message_id, attempt)
);

CREATE TABLE IF NOT EXISTS runtime_sessions (
    id                   TEXT PRIMARY KEY,
    bot_id               TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    channel_id           TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    runtime_type         TEXT NOT NULL,
    external_session_id  TEXT NOT NULL,
    cwd                  TEXT NOT NULL,
    status               TEXT NOT NULL DEFAULT 'active',
    last_active_at       TEXT NOT NULL,
    created_at           TEXT NOT NULL,
    UNIQUE (bot_id, channel_id)
);
CREATE INDEX IF NOT EXISTS idx_runtime_sessions_external
  ON runtime_sessions(runtime_type, external_session_id, status);

CREATE TABLE IF NOT EXISTS subsession_tasks (${SUBSESSION_TASK_COLUMNS});
${SUBSESSION_TASK_INDEXES}

CREATE TABLE IF NOT EXISTS bot_dispatches (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    from_bot_id TEXT NOT NULL,
    origin_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
    target_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
    started_at_ms INTEGER NOT NULL,
    sent_json TEXT NOT NULL,
    terminal_json TEXT,
    callback_text TEXT NOT NULL DEFAULT '',
    callback_status TEXT NOT NULL,
    callback_attempts INTEGER NOT NULL DEFAULT 0,
    callback_retry_at_ms INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_dispatch_origin ON bot_dispatches(origin_message_id);
CREATE INDEX IF NOT EXISTS idx_dispatch_target ON bot_dispatches(target_message_id);
CREATE INDEX IF NOT EXISTS idx_dispatch_callback ON bot_dispatches(callback_status, channel_id, id)
  WHERE callback_status = 'pending' OR callback_status = 'sending';
CREATE INDEX IF NOT EXISTS idx_dispatch_unsettled ON bot_dispatches(id) WHERE terminal_json IS NULL;

CREATE TABLE IF NOT EXISTS formations (
    id                  TEXT PRIMARY KEY,
    channel_id          TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    template            TEXT NOT NULL,
    title               TEXT NOT NULL DEFAULT '',
    goal                TEXT NOT NULL DEFAULT '',
    status              TEXT NOT NULL DEFAULT 'draft',
    orchestrator_mode   TEXT NOT NULL DEFAULT 'manual',
    created_by_bot_id   TEXT NOT NULL,
    item_id             TEXT REFERENCES work_items(id) ON DELETE SET NULL,
    project_root        TEXT NOT NULL DEFAULT '',
    base_branch         TEXT NOT NULL DEFAULT '',
    max_review_rounds   INTEGER NOT NULL DEFAULT 2,
    spec_json           TEXT NOT NULL DEFAULT '{}',
    resolution_json     TEXT NOT NULL DEFAULT '{}',
    version             INTEGER NOT NULL DEFAULT 1,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL,
    closed_at           TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_formations_channel_status
  ON formations(channel_id, status, updated_at);

CREATE TABLE IF NOT EXISTS formation_members (
    id                  TEXT PRIMARY KEY,
    formation_id        TEXT NOT NULL REFERENCES formations(id) ON DELETE CASCADE,
    role                TEXT NOT NULL,
    step                INTEGER NOT NULL DEFAULT 1,
    bot_id              TEXT NOT NULL,
    dispatch_type       TEXT NOT NULL,
    dispatch_id         TEXT,
    subsession_task_id  TEXT,
    target_channel_id   TEXT,
    runtime_type        TEXT NOT NULL DEFAULT '',
    model               TEXT NOT NULL DEFAULT '',
    model_family        TEXT NOT NULL DEFAULT '',
    hetero_basis_json   TEXT NOT NULL DEFAULT '[]',
    workspace_root      TEXT NOT NULL DEFAULT '',
    worktree_branch     TEXT,
    expected_write      INTEGER NOT NULL DEFAULT 1,
    status              TEXT NOT NULL DEFAULT 'pending',
    round               INTEGER NOT NULL DEFAULT 0,
    verdict             TEXT NOT NULL DEFAULT '',
    summary             TEXT NOT NULL DEFAULT '',
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_formation_members_form
  ON formation_members(formation_id, step, id);
CREATE INDEX IF NOT EXISTS idx_formation_members_dispatch
  ON formation_members(dispatch_id) WHERE dispatch_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_formation_members_subtask
  ON formation_members(subsession_task_id) WHERE subsession_task_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS dm_session_settings (
    channel_id       TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
    runtime_type     TEXT,
    remote_execution_mode TEXT,
    approval_policy  TEXT NOT NULL DEFAULT 'ask-all',
    model            TEXT,
    reasoning_effort TEXT,
    orchestrator_json TEXT
);

CREATE TABLE IF NOT EXISTS approvals (
    id                  TEXT PRIMARY KEY,
    trace_id            TEXT NOT NULL,
    channel_id          TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    bot_id              TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    action_type         TEXT NOT NULL,
    summary             TEXT NOT NULL,
    detail_json         TEXT NOT NULL DEFAULT '{}',
    status              TEXT NOT NULL DEFAULT 'pending',
    decided_by          TEXT DEFAULT '',
    decision_note       TEXT DEFAULT '',
    created_at          TEXT NOT NULL,
    decided_at          TEXT DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_approvals_pending ON approvals(status, created_at);

CREATE TABLE IF NOT EXISTS gateway_bindings (
    id                  TEXT PRIMARY KEY,
    gateway_type        TEXT NOT NULL,
    external_chat_id    TEXT NOT NULL,
    channel_id          TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    reply_mode          TEXT NOT NULL DEFAULT 'master-summary',
    enabled             INTEGER NOT NULL DEFAULT 1,
    created_at          TEXT NOT NULL,
    UNIQUE (gateway_type, external_chat_id)
);

-- SSH credentials are connection-scoped. Keep only editable, non-secret fields here.
CREATE TABLE IF NOT EXISTS remote_hosts (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'ssh',
    wsl_distro TEXT,
    wsl_version INTEGER,
    label TEXT NOT NULL,
    config_host TEXT,
    host TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 22,
    username TEXT NOT NULL,
    auth_method TEXT NOT NULL,
    identity_file TEXT,
    identity_agent TEXT,
    identities_only INTEGER,
    proxy_command TEXT,
    jump_host TEXT,
    gssapi_authentication INTEGER,
    agent_forward INTEGER,
    persist_terminals INTEGER,
    system_ssh_connection_reuse INTEGER NOT NULL DEFAULT 1,
    remote_platform TEXT,
    source TEXT NOT NULL DEFAULT 'manual',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS global_mcp_servers (
    id                  TEXT PRIMARY KEY,
    name                TEXT NOT NULL UNIQUE,
    transport           TEXT NOT NULL,
    url                 TEXT DEFAULT '',
    headers_json        TEXT NOT NULL DEFAULT '{}',
    command             TEXT DEFAULT '',
    args_json           TEXT NOT NULL DEFAULT '[]',
    env_json            TEXT NOT NULL DEFAULT '{}',
    description         TEXT NOT NULL DEFAULT '',
    enabled             INTEGER NOT NULL DEFAULT 1,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
    key                 TEXT PRIMARY KEY,
    value_json          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS github_pulls (
    channel_id TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
    provider TEXT NOT NULL DEFAULT 'github',
    url TEXT NOT NULL,
    account TEXT NOT NULL,
    watching INTEGER NOT NULL DEFAULT 0,
    fingerprint TEXT NOT NULL,
    revision TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS code_host_credentials (
    provider           TEXT NOT NULL,
    host               TEXT NOT NULL,
    login              TEXT NOT NULL,
    kind               TEXT NOT NULL,
    ciphertext         TEXT NOT NULL,
    refresh_ciphertext TEXT,
    expires_at         TEXT,
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL,
    PRIMARY KEY (provider, host)
);

CREATE TABLE IF NOT EXISTS work_items (
    id                  TEXT PRIMARY KEY,
    channel_id          TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    owner_bot_id        TEXT REFERENCES bots(id) ON DELETE SET NULL,
    title               TEXT NOT NULL,
    description         TEXT NOT NULL DEFAULT '',
    done_means          TEXT NOT NULL DEFAULT '',
    status              TEXT NOT NULL DEFAULT 'in_progress',
    waiting_note        TEXT NOT NULL DEFAULT '',
    questions_json      TEXT NOT NULL DEFAULT '[]',
    linked_dispatches   TEXT NOT NULL DEFAULT '[]',
    linked_urls         TEXT NOT NULL DEFAULT '[]',
    version             INTEGER NOT NULL DEFAULT 1,
    close_reason        TEXT NOT NULL DEFAULT '',
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL,
    closed_at           TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_work_items_channel_status ON work_items(channel_id, status, updated_at);

CREATE TABLE IF NOT EXISTS work_item_comments (
    id                  TEXT PRIMARY KEY,
    item_id             TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
    author_type         TEXT NOT NULL,
    author_id           TEXT NOT NULL DEFAULT '',
    content             TEXT NOT NULL,
    attachments_json    TEXT NOT NULL DEFAULT '[]',
    created_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_work_item_comments_item ON work_item_comments(item_id, created_at);

CREATE TABLE IF NOT EXISTS offers (
    id                  TEXT PRIMARY KEY,
    channel_id          TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    bot_id              TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    kind                TEXT NOT NULL,
    title               TEXT NOT NULL,
    summary             TEXT NOT NULL DEFAULT '',
    payload_json        TEXT NOT NULL DEFAULT '{}',
    status              TEXT NOT NULL DEFAULT 'pending',
    decision_note       TEXT NOT NULL DEFAULT '',
    result_json         TEXT NOT NULL DEFAULT '{}',
    created_at          TEXT NOT NULL,
    decided_at          TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_offers_channel_status ON offers(channel_id, status, created_at);

CREATE TABLE IF NOT EXISTS automations (
    id                  TEXT PRIMARY KEY,
    name                TEXT NOT NULL,
    bot_id              TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    channel_id          TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    runtime_type        TEXT NOT NULL DEFAULT '',
    model               TEXT NOT NULL DEFAULT '',
    reasoning_effort    TEXT NOT NULL DEFAULT '',
    session_strategy    TEXT NOT NULL DEFAULT 'new_session',
    workspace_root      TEXT NOT NULL DEFAULT '',
    trigger_type        TEXT NOT NULL,
    run_at              TEXT NOT NULL DEFAULT '',
    interval_sec        INTEGER NOT NULL DEFAULT 0,
    cron_expr           TEXT NOT NULL DEFAULT '',
    event_filter_json   TEXT NOT NULL DEFAULT '{}',
    prompt              TEXT NOT NULL,
    mode                TEXT NOT NULL DEFAULT 'standard',
    enabled             INTEGER NOT NULL DEFAULT 1,
    last_run_at         TEXT NOT NULL DEFAULT '',
    next_run_at         TEXT NOT NULL DEFAULT '',
    run_count           INTEGER NOT NULL DEFAULT 0,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_automations_enabled_next ON automations(enabled, next_run_at);

CREATE TABLE IF NOT EXISTS automation_runs (
    id                  TEXT PRIMARY KEY,
    automation_id       TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
    channel_id          TEXT NOT NULL DEFAULT '',
    status              TEXT NOT NULL,
    summary             TEXT NOT NULL DEFAULT '',
    started_at          TEXT NOT NULL,
    finished_at         TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_automation_runs_auto ON automation_runs(automation_id, started_at);

CREATE TABLE IF NOT EXISTS notifications (
    id                  TEXT PRIMARY KEY,
    kind                TEXT NOT NULL,
    priority            TEXT NOT NULL DEFAULT 'normal',
    channel_id          TEXT NOT NULL DEFAULT '',
    bot_id              TEXT NOT NULL DEFAULT '',
    title               TEXT NOT NULL,
    body                TEXT NOT NULL DEFAULT '',
    ref_id              TEXT NOT NULL DEFAULT '',
    actionable          INTEGER NOT NULL DEFAULT 0,
    meta_json           TEXT NOT NULL DEFAULT '{}',
    created_at          TEXT NOT NULL,
    read_at             TEXT NOT NULL DEFAULT '',
    resolved_at         TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created_at);
CREATE INDEX IF NOT EXISTS idx_notifications_ref ON notifications(kind, ref_id);
`;

export function openDaemonDatabase(dbPath: string): DatabaseSyncType {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(DAEMON_SCHEMA_SQL);
  try {
    db.exec("PRAGMA mmap_size = 67108864;");
  } catch {
    // Some SQLite builds or filesystems do not support mmap_size.
  }
  if (!db.prepare("PRAGMA table_info(turn_metrics)").all().some(column => column.name === "request_timed")) {
    db.exec("ALTER TABLE turn_metrics ADD COLUMN request_timed INTEGER NOT NULL DEFAULT 0");
  }
  if (!db.prepare("PRAGMA table_info(work_items)").all().some(column => column.name === "github_issue_url")) {
    db.exec("ALTER TABLE work_items ADD COLUMN github_issue_url TEXT");
  }
  if (!db.prepare("PRAGMA table_info(github_pulls)").all().some(column => column.name === "provider")) {
    db.exec("ALTER TABLE github_pulls ADD COLUMN provider TEXT NOT NULL DEFAULT 'github'");
  }
  if (!db.prepare("PRAGMA table_info(external_agent_session_links)").all().some(column => column.name === "cutoff_message_count")) {
    db.exec("ALTER TABLE external_agent_session_links ADD COLUMN cutoff_message_count INTEGER");
  }
  if (!db.prepare("PRAGMA table_info(external_agent_sessions)").all().some(column => column.name === "internal")) {
    db.exec("ALTER TABLE external_agent_sessions ADD COLUMN internal INTEGER NOT NULL DEFAULT 0");
  }
  if (!db.prepare("PRAGMA table_info(external_agent_sessions)").all().some(column => column.name === "native_resume_supported")) {
    db.exec("ALTER TABLE external_agent_sessions ADD COLUMN native_resume_supported INTEGER NOT NULL DEFAULT 1");
    db.exec("UPDATE external_agent_sources SET fingerprint = '' WHERE agent = 'antigravity'");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_runtime_sessions_external ON runtime_sessions(runtime_type, external_session_id, status)");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_work_item_github_issue ON work_items(github_issue_url) WHERE github_issue_url IS NOT NULL");
  if (!db.prepare("PRAGMA table_info(projects)").all().some(column => column.name === "preferences")) {
    db.exec("ALTER TABLE projects ADD COLUMN preferences TEXT NOT NULL DEFAULT '{}'");
  }
  if (!db.prepare("PRAGMA table_info(projects)").all().some(column => column.name === "host_id")) {
    // Rebuild projects to drop legacy column-level UNIQUE(root) and add nullable host_id FK.
    // Uniqueness is enforced by idx_projects_host_root using COALESCE(host_id, '') so local
    // projects (host_id IS NULL) remain globally unique while remote hosts may share a path.
    db.exec("PRAGMA foreign_keys = OFF");
    try {
      db.exec("BEGIN IMMEDIATE");
      db.exec(`CREATE TABLE projects_new (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root TEXT NOT NULL,
        host_id TEXT REFERENCES remote_hosts(id),
        preferences TEXT NOT NULL DEFAULT '{}'
      );
      INSERT INTO projects_new (id, name, root, host_id, preferences)
        SELECT id, name, root, NULL, preferences FROM projects;
      DROP TABLE projects;
      ALTER TABLE projects_new RENAME TO projects;`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    } finally {
      db.exec("PRAGMA foreign_keys = ON");
    }
  }
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_host_root ON projects(COALESCE(host_id, ''), root)");
  if (!db.prepare("PRAGMA table_info(projects)").all().some(column => column.name === "sort_order")) {
    db.exec("ALTER TABLE projects ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0");
    const existingProjects = db.prepare("SELECT id FROM projects ORDER BY rowid DESC").all() as Array<{ id: string }>;
    const updateProjectOrder = db.prepare("UPDATE projects SET sort_order = ? WHERE id = ?");
    existingProjects.forEach((row, index) => updateProjectOrder.run(index, row.id));
  }
  // Older installations had exactly one coordinator per bot. Backfill only once.
  const channelCols = db.prepare("PRAGMA table_info(channels)").all();
  if (!channelCols.some(column => column.name === "worktree_branch")) {
    db.exec("ALTER TABLE channels ADD COLUMN worktree_branch TEXT");
  }
  if (!channelCols.some(column => column.name === "project_id")) {
    db.exec("ALTER TABLE channels ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL");
  }
  if (!channelCols.some(column => column.name === "archived_at")) {
    db.exec("ALTER TABLE channels ADD COLUMN archived_at TEXT");
    // Backfill existing archived sessions with their last update time as a best-effort archive time.
    db.exec("UPDATE channels SET archived_at = updated_at WHERE archived = 1 AND archived_at IS NULL");
  }
  if (!channelCols.some(column => column.name === "pinned_at")) {
    db.exec("ALTER TABLE channels ADD COLUMN pinned_at TEXT");
  }
  if (!channelCols.some(column => column.name === "host_id")) {
    db.exec("ALTER TABLE channels ADD COLUMN host_id TEXT REFERENCES remote_hosts(id)");
  }
  const remoteHostCols = db.prepare("PRAGMA table_info(remote_hosts)").all();
  if (!remoteHostCols.some(column => column.name === "agent_forward")) {
    db.exec("ALTER TABLE remote_hosts ADD COLUMN agent_forward INTEGER");
  }
  if (!remoteHostCols.some(column => column.name === "persist_terminals")) {
    db.exec("ALTER TABLE remote_hosts ADD COLUMN persist_terminals INTEGER");
  }
  if (!remoteHostCols.some(column => column.name === "kind")) {
    db.exec("ALTER TABLE remote_hosts ADD COLUMN kind TEXT NOT NULL DEFAULT 'ssh'");
  }
  if (!remoteHostCols.some(column => column.name === "wsl_distro")) {
    db.exec("ALTER TABLE remote_hosts ADD COLUMN wsl_distro TEXT");
  }
  if (!remoteHostCols.some(column => column.name === "wsl_version")) {
    db.exec("ALTER TABLE remote_hosts ADD COLUMN wsl_version INTEGER");
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_remote_hosts_wsl_distro
    ON remote_hosts(wsl_distro) WHERE kind = 'wsl' AND wsl_distro IS NOT NULL`);
  const dmSettingsCols = db.prepare("PRAGMA table_info(dm_session_settings)").all();
  if (!dmSettingsCols.some(column => column.name === "remote_execution_mode")) {
    db.exec("ALTER TABLE dm_session_settings ADD COLUMN remote_execution_mode TEXT");
  }
  if (!channelCols.some(column => column.name === "parent_session_id")) {
    db.exec(`BEGIN IMMEDIATE;
      ALTER TABLE channels ADD COLUMN parent_session_id TEXT REFERENCES channels(id) ON DELETE SET NULL;
      UPDATE channels AS child SET parent_session_id = (
        SELECT home.id FROM channel_members member JOIN channels home ON home.id = 'ch_dm_' || member.bot_id
        WHERE member.channel_id = child.id AND home.id <> child.id ORDER BY member.joined_at LIMIT 1
      ) WHERE child.type = 'dm';
      COMMIT;`);
  }
  if (!channelCols.some(column => column.name === "source_group_id")) {
    db.exec("ALTER TABLE channels ADD COLUMN source_group_id TEXT REFERENCES channels(id) ON DELETE SET NULL");
  }
  if (!channelCols.some(column => column.name === "source_dispatch_id")) {
    db.exec("ALTER TABLE channels ADD COLUMN source_dispatch_id TEXT");
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_channels_source_group
    ON channels(source_group_id) WHERE source_group_id IS NOT NULL;`);
  installInternalHistoryTracking(db);
  // Safe incremental migration for existing dm_session_settings tables
  const sessionCols = (
    db.prepare("PRAGMA table_info(dm_session_settings)").all() as Array<{ name: string }>
  ).map((c) => c.name);
  if (!sessionCols.includes("model")) {
    db.exec("ALTER TABLE dm_session_settings ADD COLUMN model TEXT");
  }
  if (!sessionCols.includes("reasoning_effort")) {
    db.exec("ALTER TABLE dm_session_settings ADD COLUMN reasoning_effort TEXT");
  }
  if (!sessionCols.includes("orchestrator_json")) {
    db.exec("ALTER TABLE dm_session_settings ADD COLUMN orchestrator_json TEXT");
  }
  const botCols = (
    db.prepare("PRAGMA table_info(bots)").all() as Array<{ name: string }>
  ).map((c) => c.name);
  if (!botCols.includes("session_approval_policy")) {
    db.exec("ALTER TABLE bots ADD COLUMN session_approval_policy TEXT DEFAULT NULL");
  }
  if (!botCols.includes("allow_cross_bot_search")) {
    db.exec("ALTER TABLE bots ADD COLUMN allow_cross_bot_search INTEGER NOT NULL DEFAULT 0");
  }
  if (!botCols.includes("sort_order")) {
    db.exec("ALTER TABLE bots ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0");
    const existingBots = db
      .prepare("SELECT id FROM bots ORDER BY is_master DESC, created_at ASC")
      .all() as Array<{ id: string }>;
    const updateBotOrder = db.prepare("UPDATE bots SET sort_order = ? WHERE id = ?");
    existingBots.forEach((row, index) => updateBotOrder.run(index, row.id));
  }
  const messageCols = (
    db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>
  ).map((c) => c.name);
  if (!messageCols.includes("blocks_json")) {
    db.exec("ALTER TABLE messages ADD COLUMN blocks_json TEXT DEFAULT '[]'");
  }
  if (!messageCols.includes("group_reply_mode")) {
    db.exec("ALTER TABLE messages ADD COLUMN group_reply_mode TEXT");
  }
  if (!messageCols.includes("error_json")) {
    db.exec("ALTER TABLE messages ADD COLUMN error_json TEXT");
  }
  const automationCols = (
    db.prepare("PRAGMA table_info(automations)").all() as Array<{ name: string }>
  ).map((c) => c.name);
  if (!automationCols.includes("runtime_type")) {
    db.exec("ALTER TABLE automations ADD COLUMN runtime_type TEXT NOT NULL DEFAULT ''");
  }
  if (!automationCols.includes("model")) {
    db.exec("ALTER TABLE automations ADD COLUMN model TEXT NOT NULL DEFAULT ''");
  }
  if (!automationCols.includes("reasoning_effort")) {
    db.exec("ALTER TABLE automations ADD COLUMN reasoning_effort TEXT NOT NULL DEFAULT ''");
  }
  if (!automationCols.includes("session_strategy")) {
    db.exec("ALTER TABLE automations ADD COLUMN session_strategy TEXT NOT NULL DEFAULT 'new_session'");
  }
  if (!automationCols.includes("workspace_root")) {
    db.exec("ALTER TABLE automations ADD COLUMN workspace_root TEXT NOT NULL DEFAULT ''");
  }
  const automationRunCols = (
    db.prepare("PRAGMA table_info(automation_runs)").all() as Array<{ name: string }>
  ).map((c) => c.name);
  if (!automationRunCols.includes("channel_id")) {
    db.exec("ALTER TABLE automation_runs ADD COLUMN channel_id TEXT NOT NULL DEFAULT ''");
  }
  const subtaskCols = db.prepare("PRAGMA table_info(subsession_tasks)").all();
  const hasChildTaskCascade = () => db.prepare("PRAGMA foreign_key_list(subsession_tasks)").all()
    .some(key => key.from === "child_id");
  const taskUpgradeColumns = ["created_at", "report_recorded", "batch_id", "wake_trace_id", "formation_id"];
  if (hasChildTaskCascade() || taskUpgradeColumns.some(col => !subtaskCols.some(({ name }) => name === col))) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const columns = db.prepare("PRAGMA table_info(subsession_tasks)").all();
      if (!columns.some(({ name }) => name === "batch_id")) db.exec("ALTER TABLE subsession_tasks ADD COLUMN batch_id TEXT");
      if (!columns.some(({ name }) => name === "wake_trace_id")) db.exec("ALTER TABLE subsession_tasks ADD COLUMN wake_trace_id TEXT");
      if (!columns.some(({ name }) => name === "created_at")) {
        // Legacy updated_at could be a heartbeat or a completion time. The start is unknown.
        db.exec("ALTER TABLE subsession_tasks ADD COLUMN created_at TEXT");
      }
      if (!columns.some(({ name }) => name === "report_recorded")) {
        db.exec("ALTER TABLE subsession_tasks ADD COLUMN report_recorded INTEGER NOT NULL DEFAULT 0");
      }
      if (!columns.some(({ name }) => name === "formation_id")) {
        db.exec("ALTER TABLE subsession_tasks ADD COLUMN formation_id TEXT");
      }
      // A completed receipt belongs to the parent until it has been delivered.
      if (hasChildTaskCascade()) {
        db.exec(`CREATE TABLE subsession_tasks_new (${SUBSESSION_TASK_COLUMNS});
          INSERT INTO subsession_tasks_new (rowid, id, parent_id, child_id, title, state, delivery, batch_id,
            wake_trace_id, result, activity, created_at, report_recorded, formation_id, updated_at)
          SELECT rowid, id, parent_id, child_id, title, state, delivery, batch_id,
            wake_trace_id, result, activity, created_at, report_recorded, formation_id, updated_at FROM subsession_tasks;
          DROP TABLE subsession_tasks;
          ALTER TABLE subsession_tasks_new RENAME TO subsession_tasks;
          ${SUBSESSION_TASK_INDEXES}`);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  db.exec(`CREATE TRIGGER IF NOT EXISTS prune_deleted_child_tasks AFTER DELETE ON channels
    BEGIN
      DELETE FROM subsession_tasks WHERE child_id = OLD.id
        AND (state = 'running' OR delivery NOT IN ('pending', 'sending'));
    END;`);
  db.exec(`DROP TRIGGER IF EXISTS prune_deleted_message_fts;
    CREATE TRIGGER IF NOT EXISTS prune_deleted_message_fts_v2 AFTER DELETE ON messages
    BEGIN
      DELETE FROM messages_fts WHERE rowid = OLD.rowid;
    END;
    CREATE TRIGGER IF NOT EXISTS invalidate_revised_turn_embedding AFTER UPDATE OF content, status ON messages
    WHEN OLD.status = 'done' AND (OLD.content IS NOT NEW.content OR OLD.status IS NOT NEW.status)
    BEGIN
      DELETE FROM conversation_turn_embeddings WHERE message_id = OLD.id;
    END;`);
  const dispatchCols = db.prepare("PRAGMA table_info(bot_dispatches)").all();
  const dispatchNewCols: Array<[string, string]> = [
    ["callback_attempts", "INTEGER NOT NULL DEFAULT 0"],
    ["callback_retry_at_ms", "INTEGER NOT NULL DEFAULT 0"],
    ["target_bot_id", "TEXT NOT NULL DEFAULT ''"],
    ["target_channel_id", "TEXT REFERENCES channels(id) ON DELETE SET NULL"],
    ["session_mode", "TEXT NOT NULL DEFAULT 'inline'"],
    ["workspace_root", "TEXT NOT NULL DEFAULT ''"],
    ["worktree_branch", "TEXT"],
    ["expected_write", "INTEGER NOT NULL DEFAULT 1"],
    ["task_title", "TEXT NOT NULL DEFAULT ''"],
    ["prompt_text", "TEXT NOT NULL DEFAULT ''"],
    ["result_summary", "TEXT NOT NULL DEFAULT ''"],
    ["item_id", "TEXT"],
    ["group_receipt_message_id", "TEXT REFERENCES messages(id) ON DELETE SET NULL"],
    ["finished_at_ms", "INTEGER"],
  ];
  if (dispatchNewCols.some(([name]) => !dispatchCols.some((c) => c.name === name))) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const columns = db.prepare("PRAGMA table_info(bot_dispatches)").all();
      for (const [colName, colDef] of dispatchNewCols) {
        if (!columns.some(({ name }) => name === colName)) {
          db.exec(`ALTER TABLE bot_dispatches ADD COLUMN ${colName} ${colDef}`);
        }
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_subtask_formation
      ON subsession_tasks(formation_id) WHERE formation_id IS NOT NULL;
  `);
  const dispatchFormationCols = db.prepare("PRAGMA table_info(bot_dispatches)").all();
  if (!dispatchFormationCols.some((c) => c.name === "formation_id")) {
    db.exec("ALTER TABLE bot_dispatches ADD COLUMN formation_id TEXT");
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_dispatch_formation
      ON bot_dispatches(formation_id) WHERE formation_id IS NOT NULL;
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_dispatch_target_channel
      ON bot_dispatches(target_channel_id) WHERE target_channel_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_dispatch_item_reuse
      ON bot_dispatches(channel_id, target_bot_id, item_id, started_at_ms DESC)
      WHERE item_id IS NOT NULL AND target_channel_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_dispatch_group_bot_ws
      ON bot_dispatches(channel_id, target_bot_id, workspace_root, started_at_ms DESC)
      WHERE target_channel_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS group_context_digests (
      channel_id                TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
      epoch                     INTEGER NOT NULL DEFAULT 1,
      digest_json               TEXT NOT NULL DEFAULT '{}',
      digest_markdown           TEXT NOT NULL DEFAULT '',
      covered_until_message_id  TEXT,
      covered_message_count     INTEGER NOT NULL DEFAULT 0,
      token_estimate            INTEGER NOT NULL DEFAULT 0,
      updated_by                TEXT NOT NULL DEFAULT 'system',
      updated_at                TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS group_epoch_archives (
      id                 TEXT PRIMARY KEY,
      channel_id         TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      epoch              INTEGER NOT NULL,
      title              TEXT NOT NULL,
      summary_markdown   TEXT NOT NULL,
      from_message_id    TEXT,
      to_message_id      TEXT,
      divider_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
      trigger_reason     TEXT NOT NULL,
      created_at         TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_group_epoch_channel
      ON group_epoch_archives(channel_id, epoch DESC);
  `);
  const usageCols = (
    db.prepare("PRAGMA table_info(token_usage)").all() as Array<{ name: string }>
  ).map((c) => c.name);
  if (!usageCols.includes("cache_write")) {
    db.exec("ALTER TABLE token_usage ADD COLUMN cache_write INTEGER");
  }
  if (!usageCols.includes("reported_cost_usd")) {
    db.exec("ALTER TABLE token_usage ADD COLUMN reported_cost_usd REAL");
  }
  if (!usageCols.includes("aggregated")) {
    db.exec("ALTER TABLE token_usage ADD COLUMN aggregated INTEGER");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_usage_channel ON token_usage(channel_id, at)");
  db.exec(`
    CREATE TABLE IF NOT EXISTS boards (
      id               TEXT PRIMARY KEY,
      name             TEXT NOT NULL,
      project_id       TEXT,
      workspace_root   TEXT,
      default_bot_id   TEXT,
      runtime_type     TEXT,
      model            TEXT,
      use_worktree     INTEGER NOT NULL DEFAULT 1,
      parallel         INTEGER NOT NULL DEFAULT 0,
      store_in_project INTEGER NOT NULL DEFAULT 0,
      created_at       TEXT NOT NULL,
      updated_at       TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS board_cards (
      id                  TEXT PRIMARY KEY,
      board_id            TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
      title               TEXT NOT NULL,
      body                TEXT NOT NULL DEFAULT '',
      column_name         TEXT NOT NULL DEFAULT 'todo',
      sort_order          INTEGER NOT NULL DEFAULT 0,
      channel_id          TEXT,
      worktree_path       TEXT,
      branch              TEXT,
      needs_you           INTEGER NOT NULL DEFAULT 0,
      last_reply          TEXT NOT NULL DEFAULT '',
      error               TEXT NOT NULL DEFAULT '',
      attachments_json    TEXT NOT NULL DEFAULT '[]',
      github_issue_url    TEXT,
      source_work_item_id TEXT,
      history_json        TEXT NOT NULL DEFAULT '[]',
      created_at          TEXT NOT NULL,
      updated_at          TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_board_cards_board ON board_cards(board_id, column_name, sort_order);
    CREATE TABLE IF NOT EXISTS object_links (
      source_uri TEXT NOT NULL,
      target_uri TEXT NOT NULL,
      link_type  TEXT NOT NULL DEFAULT 'mention',
      created_at TEXT NOT NULL,
      PRIMARY KEY (source_uri, target_uri, link_type)
    );
    CREATE INDEX IF NOT EXISTS idx_object_links_target ON object_links(target_uri);
    CREATE TABLE IF NOT EXISTS project_pinned_refs (
      project_id TEXT NOT NULL,
      uri        TEXT NOT NULL,
      label      TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, uri)
    );
    CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
      server_name   TEXT PRIMARY KEY,
      issuer_url    TEXT NOT NULL,
      access_token  TEXT NOT NULL,
      refresh_token TEXT,
      expires_at    INTEGER,
      scope         TEXT,
      updated_at    TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS im_channel_mappings (
      id          TEXT PRIMARY KEY,
      platform    TEXT NOT NULL,
      account_id  TEXT NOT NULL DEFAULT '',
      external_id TEXT NOT NULL,
      bot_id      TEXT NOT NULL,
      channel_id  TEXT NOT NULL,
      chat_kind   TEXT NOT NULL DEFAULT 'group' CHECK (chat_kind IN ('group', 'p2p')),
      created_at  TEXT NOT NULL,
      UNIQUE (platform, account_id, external_id)
    );
    CREATE TABLE IF NOT EXISTS thread_briefs (
      channel_id TEXT PRIMARY KEY,
      summary    TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS skill_candidates (
      id              TEXT PRIMARY KEY,
      channel_id      TEXT NOT NULL,
      bot_id          TEXT,
      name            TEXT NOT NULL,
      description     TEXT NOT NULL,
      markdown        TEXT NOT NULL,
      tool_call_count INTEGER NOT NULL,
      status          TEXT NOT NULL DEFAULT 'pending',
      created_at      TEXT NOT NULL,
      resolved_at     TEXT,
      skill_path      TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_skill_candidates_status ON skill_candidates(status, created_at);
    CREATE TABLE IF NOT EXISTS after_turn_counters (
      channel_id     TEXT PRIMARY KEY,
      total_count    INTEGER NOT NULL DEFAULT 0,
      last_extracted INTEGER NOT NULL DEFAULT 0,
      updated_at     TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS im_telegram_state (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS im_feishu_discovered_chats (
      account_id   TEXT NOT NULL,
      app_id       TEXT NOT NULL,
      chat_id      TEXT NOT NULL,
      kind         TEXT NOT NULL CHECK (kind IN ('group', 'p2p')),
      name         TEXT,
      description  TEXT,
      last_seen_at TEXT NOT NULL,
      PRIMARY KEY (account_id, app_id, chat_id)
    );
    CREATE INDEX IF NOT EXISTS idx_im_feishu_discovered_chats_recent
      ON im_feishu_discovered_chats(account_id, app_id, last_seen_at DESC);
    CREATE TABLE IF NOT EXISTS im_sent_messages (
      ref_key     TEXT PRIMARY KEY,
      platform    TEXT NOT NULL,
      account_id  TEXT NOT NULL DEFAULT '',
      external_id TEXT NOT NULL,
      message_id  TEXT NOT NULL,
      kind        TEXT NOT NULL,
      ref_id      TEXT NOT NULL,
      created_at  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_im_sent_messages_ref ON im_sent_messages(kind, ref_id);
  `);
  const imMappingCols = db.prepare("PRAGMA table_info(im_channel_mappings)").all() as Array<{ name: string }>;
  if (!imMappingCols.some((c) => c.name === "account_id")) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`
        CREATE TABLE im_channel_mappings_new (
          id          TEXT PRIMARY KEY,
          platform    TEXT NOT NULL,
          account_id  TEXT NOT NULL DEFAULT '',
          external_id TEXT NOT NULL,
          bot_id      TEXT NOT NULL,
          channel_id  TEXT NOT NULL,
          chat_kind   TEXT NOT NULL DEFAULT 'group' CHECK (chat_kind IN ('group', 'p2p')),
          created_at  TEXT NOT NULL,
          UNIQUE (platform, account_id, external_id)
        );
        INSERT INTO im_channel_mappings_new (id, platform, account_id, external_id, bot_id, channel_id, chat_kind, created_at)
        SELECT
          id,
          platform,
          CASE WHEN platform = 'feishu' THEN '${DEFAULT_FEISHU_ACCOUNT_ID}' ELSE '' END,
          external_id,
          bot_id,
          channel_id,
          'group',
          created_at
        FROM im_channel_mappings;
        DROP TABLE im_channel_mappings;
        ALTER TABLE im_channel_mappings_new RENAME TO im_channel_mappings;
      `);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  const imMappingKindCols = db.prepare("PRAGMA table_info(im_channel_mappings)").all() as Array<{ name: string }>;
  if (!imMappingKindCols.some((c) => c.name === "chat_kind")) {
    db.exec("ALTER TABLE im_channel_mappings ADD COLUMN chat_kind TEXT NOT NULL DEFAULT 'group' CHECK (chat_kind IN ('group', 'p2p'))");
  }
  if (!imMappingKindCols.some((c) => c.name === "provider_id")) {
    db.exec("ALTER TABLE im_channel_mappings ADD COLUMN provider_id TEXT NOT NULL DEFAULT ''");
  }
  const imSentCols = db.prepare("PRAGMA table_info(im_sent_messages)").all() as Array<{ name: string }>;
  if (!imSentCols.some((c) => c.name === "account_id")) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("ALTER TABLE im_sent_messages ADD COLUMN account_id TEXT NOT NULL DEFAULT ''");
      db.exec(
        `UPDATE im_sent_messages SET account_id = '${DEFAULT_FEISHU_ACCOUNT_ID}' WHERE platform = 'feishu' AND account_id = ''`
      );
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  if (!imSentCols.some((c) => c.name === "hook_private")) {
    db.exec("ALTER TABLE im_sent_messages ADD COLUMN hook_private INTEGER NOT NULL DEFAULT 0");
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_im_channel_mappings_channel ON im_channel_mappings(channel_id);
    CREATE INDEX IF NOT EXISTS idx_im_channel_mappings_account ON im_channel_mappings(platform, account_id);
    CREATE TABLE IF NOT EXISTS im_outbox (
      dedupe_key          TEXT NOT NULL,
      mapping_id          TEXT NOT NULL REFERENCES im_channel_mappings(id) ON DELETE CASCADE,
      channel_id          TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      kind                TEXT NOT NULL,
      ref_id              TEXT NOT NULL,
      payload_json        TEXT NOT NULL,
      attempts            INTEGER NOT NULL DEFAULT 0,
      next_attempt_at_ms  INTEGER NOT NULL,
      last_error          TEXT NOT NULL DEFAULT '',
      created_at          TEXT NOT NULL,
      PRIMARY KEY (dedupe_key, mapping_id)
    );
    CREATE INDEX IF NOT EXISTS idx_im_outbox_due ON im_outbox(next_attempt_at_ms, created_at);
    CREATE INDEX IF NOT EXISTS idx_im_outbox_ref ON im_outbox(kind, ref_id);
    CREATE INDEX IF NOT EXISTS idx_im_outbox_order ON im_outbox(mapping_id, channel_id, kind);
    CREATE TABLE IF NOT EXISTS im_outbox_segments (
      dedupe_key TEXT NOT NULL,
      mapping_id TEXT NOT NULL,
      segment INTEGER NOT NULL,
      message_id TEXT NOT NULL,
      PRIMARY KEY (dedupe_key, mapping_id, segment),
      FOREIGN KEY (dedupe_key, mapping_id) REFERENCES im_outbox(dedupe_key, mapping_id) ON DELETE CASCADE
    );
    CREATE TRIGGER IF NOT EXISTS trg_im_outbox_rebind AFTER UPDATE OF channel_id ON im_channel_mappings
    WHEN OLD.channel_id <> NEW.channel_id BEGIN
      DELETE FROM im_outbox WHERE mapping_id = OLD.id AND channel_id = OLD.channel_id;
    END;
    CREATE TABLE IF NOT EXISTS desktop_restart_markers (
      id             TEXT PRIMARY KEY,
      ipc_request_id TEXT UNIQUE,
      requested_at   TEXT NOT NULL,
      executing_at   TEXT NOT NULL,
      source         TEXT NOT NULL,
      platform       TEXT NOT NULL DEFAULT '',
      account_id     TEXT NOT NULL DEFAULT '',
      external_id    TEXT NOT NULL DEFAULT '',
      channel_id     TEXT NOT NULL DEFAULT '',
      requested_by   TEXT NOT NULL DEFAULT '',
      command        TEXT NOT NULL DEFAULT '',
      force          INTEGER NOT NULL DEFAULT 0,
      locale         TEXT NOT NULL DEFAULT ''
    );
  `);
  const imOutboxCols = db.prepare("PRAGMA table_info(im_outbox)").all() as Array<{ name: string }>;
  if (!imOutboxCols.some((c) => c.name === "last_error_at_ms")) {
    db.exec("ALTER TABLE im_outbox ADD COLUMN last_error_at_ms INTEGER NOT NULL DEFAULT 0");
  }
  // Import unsent settlements from the previous dispatch-only queue.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'im_dispatch_outbox'").get()) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`
        INSERT OR IGNORE INTO im_outbox
          (dedupe_key, mapping_id, channel_id, kind, ref_id, payload_json, attempts, next_attempt_at_ms, created_at)
        SELECT 'dispatch:' || dedupe_key, mapping_id, channel_id, 'dispatch', dedupe_key,
          json_object('text', body, 'dispatchId', dispatch_id), attempts, next_attempt_at_ms, datetime('now')
        FROM im_dispatch_outbox WHERE next_attempt_at_ms IS NOT NULL AND body <> '' ORDER BY rowid;
        DROP TABLE im_dispatch_outbox;
        COMMIT;
      `);
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  const mcpCols = db.prepare("PRAGMA table_info(global_mcp_servers)").all() as Array<{ name: string }>;
  if (!mcpCols.some((c) => c.name === "oauth_json")) {
    db.exec("ALTER TABLE global_mcp_servers ADD COLUMN oauth_json TEXT NOT NULL DEFAULT ''");
  }
  const botBuiltinCols = db.prepare("PRAGMA table_info(bots)").all() as Array<{ name: string }>;
  if (!botBuiltinCols.some((c) => c.name === "builtin_key")) {
    db.exec("ALTER TABLE bots ADD COLUMN builtin_key TEXT DEFAULT NULL");
  }
  if (!botBuiltinCols.some((c) => c.name === "builtin_hash")) {
    db.exec("ALTER TABLE bots ADD COLUMN builtin_hash TEXT DEFAULT NULL");
  }
  const channelBuiltinCols = db.prepare("PRAGMA table_info(channels)").all() as Array<{ name: string }>;
  if (!channelBuiltinCols.some((c) => c.name === "builtin_key")) {
    db.exec("ALTER TABLE channels ADD COLUMN builtin_key TEXT DEFAULT NULL");
  }
  if (!channelBuiltinCols.some((c) => c.name === "builtin_hash")) {
    db.exec("ALTER TABLE channels ADD COLUMN builtin_hash TEXT DEFAULT NULL");
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_runtime_sessions_channel ON runtime_sessions(channel_id);
    CREATE INDEX IF NOT EXISTS idx_channels_parent_session ON channels(parent_session_id);
    CREATE INDEX IF NOT EXISTS idx_turn_checkpoints_started ON turn_checkpoints(started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_channel_status_id ON messages(channel_id, status, id);
  `);
  return db;
}
