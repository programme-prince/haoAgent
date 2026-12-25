import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export interface McpOAuthPending {
  state: string;
  serverName: string;
  authUrl: string;
  codeVerifier: string;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  tokenEndpoint?: string;
  issuerUrl?: string;
  scope?: string;
  resource?: string;
  createdAt: number;
  expiresAt: number;
}

export interface McpOAuthCompletedPage {
  serverName: string;
  status: "success" | "error";
  message: string;
  expiresAt: number;
}

export interface McpOAuthTokenRecord {
  serverName: string;
  issuerUrl: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  scope?: string;
  updatedAt: string;
}

export interface McpOAuthStatusInfo {
  serverName: string;
  authorized: boolean;
  issuerUrl?: string;
  expiresAt?: number;
  updatedAt?: string;
  scope?: string;
  expired?: boolean;
  lastRefreshError?: string;
}

const LOGIN_TIMEOUT_MS = 15 * 60 * 1000;
const COMPLETION_PAGE_TTL_MS = 30 * 60 * 1000;
const REFRESH_SKEW_MS = 60 * 1000;

function toBase64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function assertSafeOAuthEndpoint(raw: string, label: string): URL {
  const url = new URL(raw);
  const h = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    h === "metadata.google.internal" ||
    h === "169.254.169.254" ||
    /^169\.254\./.test(h) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) ||
    /^fe80:/i.test(h)
  ) {
    throw new Error(`Blocked OAuth ${label} host: ${url.hostname}`);
  }
  const isLoopbackHttp =
    url.protocol === "http:" &&
    (h === "127.0.0.1" || h === "localhost" || h === "::1");
  if (url.protocol !== "https:" && !isLoopbackHttp) {
    throw new Error(`Insecure OAuth ${label} protocol: ${url.protocol}`);
  }
  return url;
}

/**
 * Manages remote MCP OAuth 2.0 PKCE flows with:
 * - 15-minute login timeout
 * - reusing active `authUrl` on repeated Authorize clicks
 * - 30-minute friendly callback confirmation page after completion
 * - authorization code exchange & refresh_token renewal
 * - SQLite-persisted access/refresh tokens
 */
export class McpOAuthManager {
  private readonly pendingByState = new Map<string, McpOAuthPending>();
  private readonly stateByServer = new Map<string, string>();
  private readonly completedByState = new Map<string, McpOAuthCompletedPage>();
  private readonly lastRefreshErrors = new Map<string, string>();
  private readonly serverClientMeta = new Map<string, { tokenEndpoint: string; clientId: string; clientSecret?: string }>();
  private readonly refreshInFlight = new Map<
    string,
    Promise<{ ok: true; record: McpOAuthTokenRecord } | { ok: false; error: string; invalidated?: boolean }>
  >();
  private readonly now: () => number;

  constructor(
    private readonly db: DatabaseSync,
    options?: { now?: () => number }
  ) {
    this.now = options?.now ?? (() => Date.now());
  }

  private prune(): void {
    const t = this.now();
    for (const [state, entry] of this.pendingByState.entries()) {
      if (entry.expiresAt <= t) {
        this.pendingByState.delete(state);
        if (this.stateByServer.get(entry.serverName) === state) {
          this.stateByServer.delete(entry.serverName);
        }
      }
    }
    for (const [state, page] of this.completedByState.entries()) {
      if (page.expiresAt <= t) {
        this.completedByState.delete(state);
      }
    }
  }

  beginAuthorization(params: {
    serverName: string;
    authorizationEndpoint: string;
    clientId: string;
    redirectUri: string;
    scope?: string;
    tokenEndpoint?: string;
    issuerUrl?: string;
    clientSecret?: string;
    resource?: string;
  }): McpOAuthPending {
    this.prune();
    const url = assertSafeOAuthEndpoint(params.authorizationEndpoint, "authorization endpoint");
    if (params.tokenEndpoint) {
      assertSafeOAuthEndpoint(params.tokenEndpoint, "token endpoint");
    }

    const existingState = this.stateByServer.get(params.serverName);
    if (existingState) {
      const existing = this.pendingByState.get(existingState);
      if (
        existing &&
        existing.clientId === params.clientId &&
        (existing.clientSecret ?? "") === (params.clientSecret ?? "") &&
        existing.redirectUri === params.redirectUri &&
        (existing.scope ?? "") === (params.scope ?? "") &&
        (existing.tokenEndpoint ?? "") === (params.tokenEndpoint ?? "") &&
        (existing.issuerUrl ?? "") === (params.issuerUrl ?? "") &&
        (existing.resource ?? "") === (params.resource ?? "")
      ) {
        return existing;
      }
      this.pendingByState.delete(existingState);
      this.stateByServer.delete(params.serverName);
    }

    const state = toBase64Url(crypto.randomBytes(16));
    const codeVerifier = toBase64Url(crypto.randomBytes(32));
    const codeChallenge = toBase64Url(crypto.createHash("sha256").update(codeVerifier).digest());

    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", params.clientId);
    url.searchParams.set("redirect_uri", params.redirectUri);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    if (params.scope) url.searchParams.set("scope", params.scope);
    if (params.resource) url.searchParams.set("resource", params.resource);

    const createdAt = this.now();
    const pending: McpOAuthPending = {
      state,
      serverName: params.serverName,
      authUrl: url.toString(),
      codeVerifier,
      clientId: params.clientId,
      ...(params.clientSecret ? { clientSecret: params.clientSecret } : {}),
      redirectUri: params.redirectUri,
      ...(params.tokenEndpoint ? { tokenEndpoint: params.tokenEndpoint } : {}),
      ...(params.issuerUrl ? { issuerUrl: params.issuerUrl } : {}),
      ...(params.scope ? { scope: params.scope } : {}),
      ...(params.resource ? { resource: params.resource } : {}),
      createdAt,
      expiresAt: createdAt + LOGIN_TIMEOUT_MS,
    };
    this.pendingByState.set(state, pending);
    this.stateByServer.set(params.serverName, state);
    return pending;
  }

  consumeCallback(state: string, outcome: { status: "success" | "error"; message: string }): {
    pending?: McpOAuthPending;
    page: McpOAuthCompletedPage;
  } {
    this.prune();
    const existingCompleted = this.completedByState.get(state);
    if (existingCompleted) {
      return { page: existingCompleted };
    }
    const pending = this.pendingByState.get(state);
    if (!pending) {
      return {
        page: {
          serverName: "",
          status: "error",
          message: "Authorization session expired or not found.",
          expiresAt: this.now() + COMPLETION_PAGE_TTL_MS,
        },
      };
    }
    this.pendingByState.delete(state);
    if (this.stateByServer.get(pending.serverName) === state) {
      this.stateByServer.delete(pending.serverName);
    }
    const page: McpOAuthCompletedPage = {
      serverName: pending.serverName,
      status: outcome.status,
      message: outcome.message,
      expiresAt: this.now() + COMPLETION_PAGE_TTL_MS,
    };
    this.completedByState.set(state, page);
    return { pending, page };
  }

  updateCompletedPage(state: string, outcome: { status: "success" | "error"; message: string }): void {
    const existing = this.completedByState.get(state);
    if (!existing) return;
    existing.status = outcome.status;
    existing.message = outcome.message;
  }

  async completeAuthorization(
    pending: McpOAuthPending,
    code: string,
    fetchImpl: typeof fetch = fetch
  ): Promise<{ ok: true; record: McpOAuthTokenRecord } | { ok: false; error: string }> {
    if (!pending.tokenEndpoint) {
      return { ok: false, error: "Missing OAuth token endpoint" };
    }
    if (!pending.clientId || !pending.redirectUri) {
      return { ok: false, error: "Missing OAuth client_id or redirect_uri" };
    }
    let tokenUrl: URL;
    try {
      tokenUrl = assertSafeOAuthEndpoint(pending.tokenEndpoint, "token endpoint");
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Invalid token endpoint" };
    }

    const form = new URLSearchParams();
    form.set("grant_type", "authorization_code");
    form.set("code", code);
    form.set("redirect_uri", pending.redirectUri);
    form.set("client_id", pending.clientId);
    form.set("code_verifier", pending.codeVerifier);
    if (pending.resource) form.set("resource", pending.resource);

    const headers: Record<string, string> = {
      "content-type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    };
    if (pending.clientSecret) {
      const basic = Buffer.from(`${pending.clientId}:${pending.clientSecret}`, "utf8").toString("base64");
      headers.Authorization = `Basic ${basic}`;
    }

    let res: Response;
    try {
      res = await fetchImpl(tokenUrl.toString(), {
        method: "POST",
        headers,
        body: form.toString(),
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Token exchange failed";
      this.lastRefreshErrors.set(pending.serverName, msg);
      return { ok: false, error: msg };
    }

    let data: Record<string, unknown> = {};
    try {
      data = (await res.json()) as Record<string, unknown>;
    } catch {
      // Non-JSON response.
    }
    if (!res.ok || typeof data.access_token !== "string" || !data.access_token.trim()) {
      const oauthErr = typeof data.error === "string" ? data.error : `HTTP ${res.status}`;
      const msg = `Token exchange failed: ${oauthErr}`;
      this.lastRefreshErrors.set(pending.serverName, msg);
      return { ok: false, error: msg };
    }

    const expiresInSec =
      typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0
        ? data.expires_in
        : undefined;
    const expiresAt = expiresInSec ? this.now() + expiresInSec * 1000 : undefined;
    const record = this.saveToken({
      serverName: pending.serverName,
      issuerUrl: pending.issuerUrl || tokenUrl.origin,
      accessToken: data.access_token.trim(),
      ...(typeof data.refresh_token === "string" && data.refresh_token.trim()
        ? { refreshToken: data.refresh_token.trim() }
        : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(typeof data.scope === "string" && data.scope.trim()
        ? { scope: data.scope.trim() }
        : pending.scope
          ? { scope: pending.scope }
          : {}),
    });
    this.serverClientMeta.set(pending.serverName, {
      tokenEndpoint: pending.tokenEndpoint,
      clientId: pending.clientId,
      ...(pending.clientSecret ? { clientSecret: pending.clientSecret } : {}),
    });
    this.lastRefreshErrors.delete(pending.serverName);
    return { ok: true, record };
  }

  async refreshToken(
    serverName: string,
    options?: { tokenEndpoint?: string; clientId?: string; clientSecret?: string; fetchImpl?: typeof fetch }
  ): Promise<{ ok: true; record: McpOAuthTokenRecord } | { ok: false; error: string; invalidated?: boolean }> {
    const inflight = this.refreshInFlight.get(serverName);
    if (inflight) return inflight;
    const task = this.doRefreshToken(serverName, options).finally(() => {
      if (this.refreshInFlight.get(serverName) === task) {
        this.refreshInFlight.delete(serverName);
      }
    });
    this.refreshInFlight.set(serverName, task);
    return task;
  }

  private async doRefreshToken(
    serverName: string,
    options?: { tokenEndpoint?: string; clientId?: string; clientSecret?: string; fetchImpl?: typeof fetch }
  ): Promise<{ ok: true; record: McpOAuthTokenRecord } | { ok: false; error: string; invalidated?: boolean }> {
    const existing = this.getToken(serverName);
    if (!existing || !existing.refreshToken) {
      return { ok: false, error: "No refresh token available" };
    }
    const cachedMeta = this.serverClientMeta.get(serverName);
    const tokenEndpoint = options?.tokenEndpoint || cachedMeta?.tokenEndpoint;
    const clientId = options?.clientId || cachedMeta?.clientId;
    const clientSecret = options?.clientSecret || cachedMeta?.clientSecret;
    if (!tokenEndpoint) {
      return { ok: false, error: "Missing OAuth token endpoint for refresh" };
    }

    let tokenUrl: URL;
    try {
      tokenUrl = assertSafeOAuthEndpoint(tokenEndpoint, "token endpoint");
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Invalid token endpoint" };
    }

    const fetchImpl = options?.fetchImpl ?? fetch;
    const form = new URLSearchParams();
    form.set("grant_type", "refresh_token");
    form.set("refresh_token", existing.refreshToken);
    if (clientId) form.set("client_id", clientId);

    const headers: Record<string, string> = {
      "content-type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    };
    if (clientId && clientSecret) {
      const basic = Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString("base64");
      headers.Authorization = `Basic ${basic}`;
    }

    let res: Response;
    try {
      res = await fetchImpl(tokenUrl.toString(), {
        method: "POST",
        headers,
        body: form.toString(),
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Token refresh failed";
      this.lastRefreshErrors.set(serverName, msg);
      return { ok: false, error: msg };
    }

    let data: Record<string, unknown> = {};
    try {
      data = (await res.json()) as Record<string, unknown>;
    } catch {
      // Non-JSON response.
    }
    if (!res.ok || typeof data.access_token !== "string" || !data.access_token.trim()) {
      const oauthErr = typeof data.error === "string" ? data.error : `HTTP ${res.status}`;
      const invalidated = oauthErr === "invalid_grant";
      if (invalidated) {
        this.deleteToken(serverName);
      }
      const msg = `Token refresh failed: ${oauthErr}`;
      this.lastRefreshErrors.set(serverName, msg);
      return { ok: false, error: msg, invalidated };
    }

    const expiresInSec =
      typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0
        ? data.expires_in
        : undefined;
    const expiresAt = expiresInSec ? this.now() + expiresInSec * 1000 : undefined;
    const record = this.saveToken({
      serverName,
      issuerUrl: existing.issuerUrl,
      accessToken: data.access_token.trim(),
      refreshToken:
        typeof data.refresh_token === "string" && data.refresh_token.trim()
          ? data.refresh_token.trim()
          : existing.refreshToken,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(typeof data.scope === "string" && data.scope.trim()
        ? { scope: data.scope.trim() }
        : existing.scope
          ? { scope: existing.scope }
          : {}),
    });
    this.lastRefreshErrors.delete(serverName);
    return { ok: true, record };
  }

  async ensureFreshToken(
    serverName: string,
    options?: { tokenEndpoint?: string; clientId?: string; clientSecret?: string; fetchImpl?: typeof fetch }
  ): Promise<string | null> {
    const existing = this.getToken(serverName);
    if (!existing) return null;
    const expiringSoon =
      existing.expiresAt !== undefined && existing.expiresAt - this.now() <= REFRESH_SKEW_MS;
    if (!expiringSoon) return existing.accessToken;
    if (!existing.refreshToken) {
      this.lastRefreshErrors.set(serverName, "Token expired and no refresh token available");
      return null;
    }
    const refreshed = await this.refreshToken(serverName, options);
    return refreshed.ok ? refreshed.record.accessToken : null;
  }

  getStatus(serverName: string): McpOAuthStatusInfo {
    const token = this.getToken(serverName);
    const lastRefreshError = this.lastRefreshErrors.get(serverName);
    if (!token) {
      return {
        serverName,
        authorized: false,
        ...(lastRefreshError ? { lastRefreshError } : {}),
      };
    }
    const expired = token.expiresAt !== undefined && token.expiresAt <= this.now();
    return {
      serverName,
      authorized: !expired || Boolean(token.refreshToken),
      issuerUrl: token.issuerUrl,
      ...(token.expiresAt !== undefined ? { expiresAt: token.expiresAt } : {}),
      updatedAt: token.updatedAt,
      ...(token.scope ? { scope: token.scope } : {}),
      ...(expired ? { expired: true } : {}),
      ...(lastRefreshError ? { lastRefreshError } : {}),
    };
  }

  saveToken(record: Omit<McpOAuthTokenRecord, "updatedAt">): McpOAuthTokenRecord {
    const updatedAt = new Date(this.now()).toISOString();
    this.db
      .prepare(
        `INSERT INTO mcp_oauth_tokens
         (server_name, issuer_url, access_token, refresh_token, expires_at, scope, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (server_name) DO UPDATE SET
           issuer_url = excluded.issuer_url,
           access_token = excluded.access_token,
           refresh_token = excluded.refresh_token,
           expires_at = excluded.expires_at,
           scope = excluded.scope,
           updated_at = excluded.updated_at`
      )
      .run(
        record.serverName,
        record.issuerUrl,
        record.accessToken,
        record.refreshToken ?? null,
        record.expiresAt ?? null,
        record.scope ?? null,
        updatedAt
      );
    this.lastRefreshErrors.delete(record.serverName);
    return { ...record, updatedAt };
  }

  getToken(serverName: string): McpOAuthTokenRecord | null {
    const row = this.db
      .prepare("SELECT * FROM mcp_oauth_tokens WHERE server_name = ?")
      .get(serverName) as
      | {
          server_name: string;
          issuer_url: string;
          access_token: string;
          refresh_token: string | null;
          expires_at: number | null;
          scope: string | null;
          updated_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      serverName: row.server_name,
      issuerUrl: row.issuer_url,
      accessToken: row.access_token,
      ...(row.refresh_token ? { refreshToken: row.refresh_token } : {}),
      ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
      ...(row.scope ? { scope: row.scope } : {}),
      updatedAt: row.updated_at,
    };
  }

  deleteToken(serverName: string): boolean {
    const res = this.db
      .prepare("DELETE FROM mcp_oauth_tokens WHERE server_name = ?")
      .run(serverName);
    this.lastRefreshErrors.delete(serverName);
    this.serverClientMeta.delete(serverName);
    return Number(res.changes ?? 0) > 0;
  }

  listServers(): Array<{ serverName: string; issuerUrl: string; expiresAt?: number; updatedAt: string }> {
    const rows = this.db
      .prepare("SELECT server_name, issuer_url, expires_at, updated_at FROM mcp_oauth_tokens ORDER BY server_name ASC")
      .all() as Array<{
        server_name: string;
        issuer_url: string;
        expires_at: number | null;
        updated_at: string;
      }>;
    return rows.map((row) => ({
      serverName: row.server_name,
      issuerUrl: row.issuer_url,
      ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
      updatedAt: row.updated_at,
    }));
  }
}
