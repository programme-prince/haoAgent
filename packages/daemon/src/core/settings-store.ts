import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  CodedError,
  cloneDefaultNotificationPreferences,
  cloneDefaultSubsessionRouting,
  mergeNotificationPreferences,
  mergeOnboardingState,
  mergeSubsessionRouting,
  cloneDefaultComposerAssist,
  cloneDefaultBrowserPreferences,
  cloneDefaultEditorPreferences,
  cloneDefaultGitPreferences,
  cloneDefaultHooksPreferences,
  cloneDefaultAfterTurnPreferences,
  cloneDefaultImGatewayPreferences,
  cloneDefaultSwarmPreferences,
  cloneDefaultStartupAnimationPreferences,
  cloneDefaultKeyboardShortcuts,
  cloneDefaultTerminalPreferences,
  mergeBrowserPreferences,
  mergeEditorPreferences,
  mergeComposerAssist,
  mergeGitPreferences,
  mergeHooksPreferences,
  mergeAfterTurnPreferences,
  mergeImGatewayPreferences,
  mergeSwarmPreferences,
  mergeStartupAnimationPreferences,
  mergeKeyboardShortcuts,
  mergeTerminalPreferences,
  normalizeBrowserPreferences,
  normalizeEditorPreferences,
  normalizeComposerAssist,
  normalizeGitPreferences,
  normalizeHooksPreferences,
  normalizeAfterTurnPreferences,
  normalizeImGatewayPreferences,
  normalizeSwarmPreferences,
  normalizeStartupAnimationPreferences,
  normalizeKeyboardShortcuts,
  normalizeNotificationPreferences,
  normalizeOnboardingState,
  normalizeSubsessionRouting,
  normalizeTerminalPreferences,
  normalizeAgentLanguagePref,
  normalizeUiLocalePref,
  type AppSettings,
  type ApprovalPolicy,
  type CreateGlobalMcpInput,
  type GlobalMcpServerRecord,
  type MaskedMcpOAuthConfig,
  type McpServerConfig,
  type McpServerOAuthConfig,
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
  oauth_json?: string;
  created_at: string;
  updated_at: string;
}

function parseRawOAuth(raw?: string): McpServerOAuthConfig | undefined {
  if (!raw || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as McpServerOAuthConfig;
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function maskOAuth(raw?: McpServerOAuthConfig): MaskedMcpOAuthConfig | undefined {
  if (!raw) return undefined;
  return {
    ...(raw.enabled !== undefined ? { enabled: raw.enabled } : {}),
    ...(raw.clientId ? { clientId: raw.clientId } : {}),
    ...(raw.clientSecret ? { hasClientSecret: true } : {}),
    ...(raw.scopes && raw.scopes.length > 0 ? { scopes: raw.scopes } : {}),
    ...(raw.authorizationEndpoint ? { authorizationEndpoint: raw.authorizationEndpoint } : {}),
    ...(raw.tokenEndpoint ? { tokenEndpoint: raw.tokenEndpoint } : {}),
    ...(raw.issuerUrl ? { issuerUrl: raw.issuerUrl } : {}),
    ...(raw.redirectUri ? { redirectUri: raw.redirectUri } : {}),
  };
}

function mergeOAuthConfig(
  existing: McpServerOAuthConfig | undefined,
  patch: McpServerOAuthConfig | undefined
): McpServerOAuthConfig | undefined {
  if (patch === undefined) return existing;
  const nextSecret = patch.clearClientSecret
    ? undefined
    : patch.clientSecret && patch.clientSecret.trim()
      ? patch.clientSecret.trim()
      : existing?.clientSecret;
  const merged: McpServerOAuthConfig = {
    ...(existing ?? {}),
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    ...(patch.clientId !== undefined ? { clientId: patch.clientId.trim() || undefined } : {}),
    ...(patch.scopes !== undefined
      ? { scopes: patch.scopes.filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean) }
      : {}),
    ...(patch.authorizationEndpoint !== undefined
      ? { authorizationEndpoint: patch.authorizationEndpoint.trim() || undefined }
      : {}),
    ...(patch.tokenEndpoint !== undefined
      ? { tokenEndpoint: patch.tokenEndpoint.trim() || undefined }
      : {}),
    ...(patch.issuerUrl !== undefined ? { issuerUrl: patch.issuerUrl.trim() || undefined } : {}),
    ...(patch.redirectUri !== undefined
      ? { redirectUri: patch.redirectUri.trim() || undefined }
      : {}),
  };
  if (nextSecret) {
    merged.clientSecret = nextSecret;
  } else {
    delete merged.clientSecret;
  }
  delete merged.clearClientSecret;
  const hasAny =
    merged.enabled !== undefined ||
    Boolean(merged.clientId) ||
    Boolean(merged.clientSecret) ||
    Boolean(merged.scopes?.length) ||
    Boolean(merged.authorizationEndpoint) ||
    Boolean(merged.tokenEndpoint) ||
    Boolean(merged.issuerUrl) ||
    Boolean(merged.redirectUri);
  return hasAny ? merged : undefined;
}

const VALID_APPROVAL_POLICIES = new Set<ApprovalPolicy>(["ask-all", "auto-safe", "full-auto"]);

function parseApprovalPolicy(value: unknown): ApprovalPolicy {
  return typeof value === "string" && VALID_APPROVAL_POLICIES.has(value as ApprovalPolicy)
    ? (value as ApprovalPolicy)
    : "ask-all";
}

const DEFAULT_SETTINGS: AppSettings = {
  developerMode: false,
  disableClaudeBackgroundTasks: false,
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
  editor: cloneDefaultEditorPreferences(),
  hooks: cloneDefaultHooksPreferences(),
  afterTurn: cloneDefaultAfterTurnPreferences(),
  imGateways: cloneDefaultImGatewayPreferences(),
  swarm: cloneDefaultSwarmPreferences(),
  startupAnimation: cloneDefaultStartupAnimationPreferences(),
  onboardingDismissed: false,
  uiLocale: "system",
  agentLanguage: "auto",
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
    hooks: cloneDefaultHooksPreferences(),
    afterTurn: cloneDefaultAfterTurnPreferences(),
    imGateways: cloneDefaultImGatewayPreferences(),
    swarm: cloneDefaultSwarmPreferences(),
    startupAnimation: cloneDefaultStartupAnimationPreferences(),
  };
}

export class SettingsStore {
  private cachedSettings: AppSettings | null = null;
  private cachedDataVersion: number | null = null;

  constructor(private readonly db: DatabaseSync) {}

  invalidateSettingsCache(): void {
    this.cachedSettings = null;
    this.cachedDataVersion = null;
  }

  private readDataVersion(): number | null {
    try {
      const row = this.db.prepare("PRAGMA data_version").get() as { data_version?: number } | undefined;
      return typeof row?.data_version === "number" ? row.data_version : null;
    } catch {
      return null;
    }
  }

  getSettings(): AppSettings {
    const dataVersion = this.readDataVersion();
    if (this.cachedSettings !== null && dataVersion !== null && dataVersion === this.cachedDataVersion) {
      return structuredClone(this.cachedSettings);
    }
    const row = this.db
      .prepare("SELECT value_json FROM app_settings WHERE key = 'app'")
      .get() as { value_json: string } | undefined;
    const loaded = !row ? defaultSettings() : this.parseSettingsRow(row.value_json);
    this.cachedSettings = structuredClone(loaded);
    this.cachedDataVersion = dataVersion;
    return loaded;
  }

  private parseSettingsRow(valueJson: string): AppSettings {
    try {
      const parsed = JSON.parse(valueJson) as Partial<AppSettings>;
      const hasOnboardingField =
        Object.prototype.hasOwnProperty.call(parsed, "onboardingDismissed") ||
        Object.prototype.hasOwnProperty.call(parsed, "onboardingCompletedAt");
      const onboarding = normalizeOnboardingState(parsed.onboarding);
      return {
        developerMode: Boolean(parsed.developerMode),
        disableClaudeBackgroundTasks: Boolean(parsed.disableClaudeBackgroundTasks),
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
        editor: normalizeEditorPreferences(parsed.editor),
        hooks: normalizeHooksPreferences(parsed.hooks),
        afterTurn: normalizeAfterTurnPreferences(parsed.afterTurn),
        imGateways: normalizeImGatewayPreferences(parsed.imGateways),
        swarm: normalizeSwarmPreferences(parsed.swarm),
        startupAnimation: normalizeStartupAnimationPreferences(parsed.startupAnimation),
        ...(typeof parsed.onboardingCompletedAt === "string" && parsed.onboardingCompletedAt.trim()
          ? { onboardingCompletedAt: parsed.onboardingCompletedAt.trim() }
          : {}),
        // Legacy persisted settings written before onboarding existed must not
        // interrupt upgrading users with the first-run wizard.
        onboardingDismissed: hasOnboardingField ? Boolean(parsed.onboardingDismissed) : true,
        ...(onboarding ? { onboarding } : {}),
        uiLocale: normalizeUiLocalePref(parsed.uiLocale),
        agentLanguage: normalizeAgentLanguagePref(parsed.agentLanguage),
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
      disableClaudeBackgroundTasks:
        patch.disableClaudeBackgroundTasks ?? Boolean(current.disableClaudeBackgroundTasks),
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
      editor: patch.editor
        ? mergeEditorPreferences(current.editor ?? cloneDefaultEditorPreferences(), patch.editor)
        : (current.editor ?? cloneDefaultEditorPreferences()),
      hooks: patch.hooks
        ? mergeHooksPreferences(current.hooks ?? cloneDefaultHooksPreferences(), patch.hooks)
        : (current.hooks ?? cloneDefaultHooksPreferences()),
      afterTurn: patch.afterTurn
        ? mergeAfterTurnPreferences(current.afterTurn ?? cloneDefaultAfterTurnPreferences(), patch.afterTurn)
        : (current.afterTurn ?? cloneDefaultAfterTurnPreferences()),
      imGateways: patch.imGateways
        ? mergeImGatewayPreferences(current.imGateways ?? cloneDefaultImGatewayPreferences(), patch.imGateways)
        : (current.imGateways ?? cloneDefaultImGatewayPreferences()),
      swarm: patch.swarm
        ? mergeSwarmPreferences(current.swarm ?? cloneDefaultSwarmPreferences(), patch.swarm)
        : (current.swarm ?? cloneDefaultSwarmPreferences()),
      startupAnimation: patch.startupAnimation
        ? mergeStartupAnimationPreferences(
            current.startupAnimation ?? cloneDefaultStartupAnimationPreferences(),
            patch.startupAnimation
          )
        : (current.startupAnimation ?? cloneDefaultStartupAnimationPreferences()),
      ...(patch.onboardingCompletedAt !== undefined
        ? patch.onboardingCompletedAt.trim()
          ? { onboardingCompletedAt: patch.onboardingCompletedAt.trim() }
          : {}
        : current.onboardingCompletedAt
          ? { onboardingCompletedAt: current.onboardingCompletedAt }
          : {}),
      onboardingDismissed:
        patch.onboardingDismissed !== undefined
          ? patch.onboardingDismissed
          : Boolean(current.onboardingDismissed),
      ...(() => {
        const mergedOnboarding =
          patch.onboarding !== undefined
            ? mergeOnboardingState(current.onboarding, patch.onboarding)
            : normalizeOnboardingState(current.onboarding);
        return mergedOnboarding ? { onboarding: mergedOnboarding } : {};
      })(),
      uiLocale:
        patch.uiLocale !== undefined
          ? normalizeUiLocalePref(patch.uiLocale)
          : (current.uiLocale ?? "system"),
      agentLanguage:
        patch.agentLanguage !== undefined
          ? normalizeAgentLanguagePref(patch.agentLanguage)
          : (current.agentLanguage ?? "auto"),
    };
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES ('app', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .run(JSON.stringify(next), now);
    this.cachedSettings = structuredClone(next);
    this.cachedDataVersion = this.readDataVersion();
    return next;
  }

  /**
   * Initialize onboarding visibility once so upgrading users (existing settings,
   * bots, messages, or projects) are never interrupted by the first-run wizard,
   * while brand-new installs keep onboarding enabled across restarts until
   * completed or skipped.
   *
   * Must be called before `botRegistry.seedDefaultsIfEmpty`.
   */
  ensureOnboardingState(options?: { persistFreshState?: boolean }): void {
    const row = this.db
      .prepare("SELECT value_json FROM app_settings WHERE key = 'app'")
      .get() as { value_json: string } | undefined;

    if (row) {
      try {
        const parsed = JSON.parse(row.value_json) as Record<string, unknown>;
        if (
          parsed &&
          typeof parsed === "object" &&
          (Object.prototype.hasOwnProperty.call(parsed, "onboardingDismissed") ||
            Object.prototype.hasOwnProperty.call(parsed, "onboardingCompletedAt"))
        ) {
          return;
        }
      } catch {
        // Fall through to mark state safely as dismissed for legacy corrupt rows.
      }
      this.updateSettings({ onboardingDismissed: true });
      return;
    }

    const hasExistingData = (table: "bots" | "messages" | "projects"): boolean => {
      try {
        const foundRow = this.db.prepare(`SELECT 1 AS found FROM ${table} LIMIT 1`).get() as
          | { found: number }
          | undefined;
        return Boolean(foundRow?.found);
      } catch {
        return false;
      }
    };

    if (hasExistingData("bots") || hasExistingData("messages") || hasExistingData("projects")) {
      this.updateSettings({ onboardingDismissed: true });
      return;
    }

    if (options?.persistFreshState) {
      this.updateSettings({ onboardingDismissed: false });
    }
  }

  setChromeRelayToken(token: string): void {
    const current = this.getSettings();
    const browser = {
      ...(current.browser ?? cloneDefaultBrowserPreferences()),
      chromeRelayToken: token.trim(),
    };
    const next: AppSettings = { ...current, browser };
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES ('app', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .run(JSON.stringify(next), now);
    this.cachedSettings = structuredClone(next);
    this.cachedDataVersion = this.readDataVersion();
  }

  listMcpServers(): GlobalMcpServerRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM global_mcp_servers ORDER BY created_at ASC")
      .all() as unknown as McpRow[];
    return rows.map((r) => this.rowToRecord(r));
  }

  listEnabledMcpConfigs(): McpServerConfig[] {
    const rows = this.db
      .prepare("SELECT * FROM global_mcp_servers WHERE enabled = 1 ORDER BY created_at ASC")
      .all() as unknown as McpRow[];
    return rows.map((row) => {
      const s = this.rowToRecord(row);
      const rawOAuth = parseRawOAuth(row.oauth_json);
      return {
        name: s.name,
        transport: s.transport,
        ...(s.url ? { url: s.url } : {}),
        ...(s.headers && Object.keys(s.headers).length > 0 ? { headers: s.headers } : {}),
        ...(s.command ? { command: s.command } : {}),
        ...(s.args && s.args.length > 0 ? { args: s.args } : {}),
        ...(s.env && Object.keys(s.env).length > 0 ? { env: s.env } : {}),
        ...(rawOAuth ? { oauth: rawOAuth } : {}),
      };
    });
  }

  getMcpServerWithSecrets(idOrName: string): (GlobalMcpServerRecord & { rawOAuth?: McpServerOAuthConfig }) | null {
    const row = this.db
      .prepare("SELECT * FROM global_mcp_servers WHERE id = ? OR name = ? LIMIT 1")
      .get(idOrName, idOrName) as McpRow | undefined;
    if (!row) return null;
    const record = this.rowToRecord(row);
    const rawOAuth = parseRawOAuth(row.oauth_json);
    return { ...record, ...(rawOAuth ? { rawOAuth } : {}) };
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
    const oauthConfig = mergeOAuthConfig(undefined, input.oauth);
    this.db
      .prepare(
        `INSERT INTO global_mcp_servers
         (id, name, transport, url, headers_json, command, args_json, env_json, description, enabled, oauth_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
        oauthConfig ? JSON.stringify(oauthConfig) : "",
        now,
        now
      );
    return this.getMcpServer(id)!;
  }

  updateMcpServer(id: string, patch: UpdateGlobalMcpInput): GlobalMcpServerRecord | null {
    const existingRow = this.db
      .prepare("SELECT * FROM global_mcp_servers WHERE id = ?")
      .get(id) as McpRow | undefined;
    if (!existingRow) return null;
    const existing = this.rowToRecord(existingRow);
    const existingOAuth = parseRawOAuth(existingRow.oauth_json);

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

    const nextOAuth = mergeOAuthConfig(existingOAuth, patch.oauth);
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
          oauth_json = ?,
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
        nextOAuth ? JSON.stringify(nextOAuth) : "",
        now,
        id
      );
    return this.getMcpServer(id);
  }

  deleteMcpServer(id: string): boolean {
    const existing = this.getMcpServer(id);
    const res = this.db.prepare("DELETE FROM global_mcp_servers WHERE id = ?").run(id) as {
      changes?: number;
    };
    const deleted = Boolean(res.changes && res.changes > 0);
    if (deleted && existing?.name) {
      try {
        this.db.prepare("DELETE FROM mcp_oauth_tokens WHERE server_name = ?").run(existing.name);
      } catch {
        // Ignore if table not present.
      }
    }
    return deleted;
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
    const maskedOAuth = maskOAuth(parseRawOAuth(row.oauth_json));
    return {
      id: row.id,
      name: row.name,
      transport: row.transport,
      url: row.url || undefined,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      command: row.command || undefined,
      args: args.length > 0 ? args : undefined,
      env: Object.keys(env).length > 0 ? env : undefined,
      ...(maskedOAuth ? { oauth: maskedOAuth } : {}),
      description: row.description,
      enabled: row.enabled === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
