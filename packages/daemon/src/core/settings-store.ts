import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  CodedError,
  cloneDefaultNotificationPreferences,
  cloneDefaultSubsessionRouting,
  mergeNotificationPreferences,
  mergeSubsessionRouting,
  cloneDefaultComposerAssist,
  cloneDefaultBrowserPreferences,
  cloneDefaultGitPreferences,
  cloneDefaultKeyboardShortcuts,
  cloneDefaultTerminalPreferences,
  mergeBrowserPreferences,
  mergeComposerAssist,
  mergeGitPreferences,
  mergeKeyboardShortcuts,
  mergeTerminalPreferences,
  normalizeBrowserPreferences,
  normalizeComposerAssist,
  normalizeGitPreferences,
  normalizeKeyboardShortcuts,
  normalizeNotificationPreferences,
  normalizeSubsessionRouting,
  normalizeTerminalPreferences,
  normalizeUiLocalePref,
  type AppSettings,
  type ApprovalPolicy,
  type CreateGlobalMcpInput,
  type GlobalMcpServerRecord,
  type McpServerConfig,
  type UpdateAppSettingsInput,
  type UpdateGlobalMcpInput,
} from "@haoagent/shared";

interface McpRow {
  id: string;
  name: string;
  transport: "http" | "stdio";
  url: string;
  headers_json: string;
  command: string;
  args_json: string;
  env_json: string;
  description: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}

const VALID_APPROVAL_POLICIES = new Set<ApprovalPolicy>(["ask-all", "auto-safe", "full-auto"]);

function parseApprovalPolicy(value: unknown): ApprovalPolicy {
  return typeof value === "string" && VALID_APPROVAL_POLICIES.has(value as ApprovalPolicy)
    ? (value as ApprovalPolicy)
    : "ask-all";
}

const DEFAULT_SETTINGS: AppSettings = {
  developerMode: false,
  defaultWorkspaceRoot: "",
  defaultApprovalPolicy: "ask-all",
  runtimeBinaryOverrides: {},
  notifications: cloneDefaultNotificationPreferences(),
  subsessionRouting: cloneDefaultSubsessionRouting(),
  composerAssist: cloneDefaultComposerAssist(),
  shortcuts: cloneDefaultKeyboardShortcuts(),
  browser: cloneDefaultBrowserPreferences(),
  terminal: cloneDefaultTerminalPreferences(),
  git: cloneDefaultGitPreferences(),
  uiLocale: "system",
};

/** Fresh clones of every nested default, so callers can never mutate the shared constants. */
function defaultSettings(): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
    runtimeBinaryOverrides: {},
    notifications: cloneDefaultNotificationPreferences(),
    subsessionRouting: cloneDefaultSubsessionRouting(),
    composerAssist: cloneDefaultComposerAssist(),
    shortcuts: cloneDefaultKeyboardShortcuts(),
    browser: cloneDefaultBrowserPreferences(),
    terminal: cloneDefaultTerminalPreferences(),
    git: cloneDefaultGitPreferences(),
  };
}

export class SettingsStore {
  constructor(private readonly db: DatabaseSync) {}

  getSettings(): AppSettings {
    const row = this.db
      .prepare("SELECT value_json FROM app_settings WHERE key = 'app'")
      .get() as { value_json: string } | undefined;
    if (!row) return defaultSettings();
    try {
      const parsed = JSON.parse(row.value_json) as Partial<AppSettings>;
      return {
        developerMode: Boolean(parsed.developerMode),
        defaultWorkspaceRoot: typeof parsed.defaultWorkspaceRoot === "string" ? parsed.defaultWorkspaceRoot : "",
        defaultApprovalPolicy: parseApprovalPolicy(parsed.defaultApprovalPolicy),
        runtimeBinaryOverrides:
          parsed.runtimeBinaryOverrides && typeof parsed.runtimeBinaryOverrides === "object"
            ? { ...parsed.runtimeBinaryOverrides }
            : {},
        notifications: normalizeNotificationPreferences(parsed.notifications),
        subsessionRouting: normalizeSubsessionRouting(parsed.subsessionRouting),
        composerAssist: normalizeComposerAssist(parsed.composerAssist),
        shortcuts: normalizeKeyboardShortcuts(parsed.shortcuts),
        browser: normalizeBrowserPreferences(parsed.browser),
        terminal: normalizeTerminalPreferences(parsed.terminal),
        git: normalizeGitPreferences(parsed.git),
        uiLocale: normalizeUiLocalePref(parsed.uiLocale),
      };
    } catch {
      return defaultSettings();
    }
  }

  updateSettings(patch: UpdateAppSettingsInput): AppSettings {
    const current = this.getSettings();
    const mergedOverrides = { ...current.runtimeBinaryOverrides };
    if (patch.runtimeBinaryOverrides) {
      for (const [k, v] of Object.entries(patch.runtimeBinaryOverrides)) {
        const trimmed = v.trim();
        if (trimmed) mergedOverrides[k] = trimmed;
        else delete mergedOverrides[k];
      }
    }
    const next: AppSettings = {
      developerMode: patch.developerMode ?? current.developerMode,
      defaultWorkspaceRoot:
        patch.defaultWorkspaceRoot !== undefined
          ? patch.defaultWorkspaceRoot.trim()
          : current.defaultWorkspaceRoot,
      defaultApprovalPolicy:
        patch.defaultApprovalPolicy !== undefined
          ? parseApprovalPolicy(patch.defaultApprovalPolicy)
          : current.defaultApprovalPolicy,
      runtimeBinaryOverrides: mergedOverrides,
      notifications: patch.notifications
        ? mergeNotificationPreferences(current.notifications, patch.notifications)
        : current.notifications,
      subsessionRouting: patch.subsessionRouting
        ? mergeSubsessionRouting(current.subsessionRouting, patch.subsessionRouting)
        : current.subsessionRouting,
      composerAssist: patch.composerAssist
        ? mergeComposerAssist(current.composerAssist, patch.composerAssist)
        : current.composerAssist,
      shortcuts: patch.shortcuts
        ? mergeKeyboardShortcuts(current.shortcuts ?? cloneDefaultKeyboardShortcuts(), patch.shortcuts)
        : (current.shortcuts ?? cloneDefaultKeyboardShortcuts()),
      browser: patch.browser
        ? mergeBrowserPreferences(current.browser ?? cloneDefaultBrowserPreferences(), patch.browser)
        : (current.browser ?? cloneDefaultBrowserPreferences()),
      terminal: patch.terminal
        ? mergeTerminalPreferences(current.terminal ?? cloneDefaultTerminalPreferences(), patch.terminal)
        : (current.terminal ?? cloneDefaultTerminalPreferences()),
      git: patch.git
        ? mergeGitPreferences(current.git ?? cloneDefaultGitPreferences(), patch.git)
        : (current.git ?? cloneDefaultGitPreferences()),
      uiLocale:
        patch.uiLocale !== undefined
          ? normalizeUiLocalePref(patch.uiLocale)
          : (current.uiLocale ?? "system"),
    };
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES ('app', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .run(JSON.stringify(next), now);
    return next;
  }

  listMcpServers(): GlobalMcpServerRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM global_mcp_servers ORDER BY created_at ASC")
      .all() as unknown as McpRow[];
    return rows.map((r) => this.rowToRecord(r));
  }

  listEnabledMcpConfigs(): McpServerConfig[] {
    return this.listMcpServers()
      .filter((s) => s.enabled)
      .map((s) => ({
        name: s.name,
        transport: s.transport,
        ...(s.url ? { url: s.url } : {}),
        ...(s.headers && Object.keys(s.headers).length > 0 ? { headers: s.headers } : {}),
        ...(s.command ? { command: s.command } : {}),
        ...(s.args && s.args.length > 0 ? { args: s.args } : {}),
        ...(s.env && Object.keys(s.env).length > 0 ? { env: s.env } : {}),
      }));
  }

  getMcpServer(id: string): GlobalMcpServerRecord | null {
    const row = this.db
      .prepare("SELECT * FROM global_mcp_servers WHERE id = ?")
      .get(id) as McpRow | undefined;
    return row ? this.rowToRecord(row) : null;
  }

  createMcpServer(input: CreateGlobalMcpInput): GlobalMcpServerRecord {
    const name = input.name.trim();
    if (name === "haoagent-hub") {
      throw new CodedError("mcp.reservedName");
    }
    if (input.transport === "http" && !input.url?.trim()) {
      throw new CodedError("mcp.urlRequired");
    }
    if (input.transport === "stdio" && !input.command?.trim()) {
      throw new CodedError("mcp.commandRequired");
    }

    const id = `mcp_${crypto.randomBytes(4).toString("hex")}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO global_mcp_servers
         (id, name, transport, url, headers_json, command, args_json, env_json, description, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        name,
        input.transport,
        input.url?.trim() ?? "",
        JSON.stringify(input.headers ?? {}),
        input.command?.trim() ?? "",
        JSON.stringify(input.args ?? []),
        JSON.stringify(input.env ?? {}),
        input.description?.trim() ?? "",
        input.enabled === false ? 0 : 1,
        now,
        now
      );
    return this.getMcpServer(id)!;
  }

  updateMcpServer(id: string, patch: UpdateGlobalMcpInput): GlobalMcpServerRecord | null {
    const existing = this.getMcpServer(id);
    if (!existing) return null;

    const nextName = (patch.name ?? existing.name).trim();
    if (nextName === "haoagent-hub") {
      throw new CodedError("mcp.reservedName");
    }
    const nextTransport = patch.transport ?? existing.transport;
    const nextUrl = (patch.url ?? existing.url ?? "").trim();
    const nextCommand = (patch.command ?? existing.command ?? "").trim();

    if (nextTransport === "http" && !nextUrl) {
      throw new CodedError("mcp.urlRequired");
    }
    if (nextTransport === "stdio" && !nextCommand) {
      throw new CodedError("mcp.commandRequired");
    }

    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE global_mcp_servers SET
          name = ?,
          transport = ?,
          url = ?,
          headers_json = ?,
          command = ?,
          args_json = ?,
          env_json = ?,
          description = ?,
          enabled = ?,
          updated_at = ?
         WHERE id = ?`
      )
      .run(
        nextName,
        nextTransport,
        nextUrl,
        JSON.stringify(patch.headers ?? existing.headers ?? {}),
        nextCommand,
        JSON.stringify(patch.args ?? existing.args ?? []),
        JSON.stringify(patch.env ?? existing.env ?? {}),
        (patch.description ?? existing.description).trim(),
        (patch.enabled ?? existing.enabled) ? 1 : 0,
        now,
        id
      );
    return this.getMcpServer(id);
  }

  deleteMcpServer(id: string): boolean {
    const res = this.db.prepare("DELETE FROM global_mcp_servers WHERE id = ?").run(id) as {
      changes?: number;
    };
    return Boolean(res.changes && res.changes > 0);
  }

  private rowToRecord(row: McpRow): GlobalMcpServerRecord {
    let headers: Record<string, string> = {};
    let args: string[] = [];
    let env: Record<string, string> = {};
    try {
      headers = JSON.parse(row.headers_json) as Record<string, string>;
    } catch {
      headers = {};
    }
    try {
      args = JSON.parse(row.args_json) as string[];
    } catch {
      args = [];
    }
    try {
      env = JSON.parse(row.env_json) as Record<string, string>;
    } catch {
      env = {};
    }
    return {
      id: row.id,
      name: row.name,
      transport: row.transport,
      url: row.url || undefined,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      command: row.command || undefined,
      args: args.length > 0 ? args : undefined,
      env: Object.keys(env).length > 0 ? env : undefined,
      description: row.description,
      enabled: row.enabled === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
