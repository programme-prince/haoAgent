import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export interface McpOAuthPending {
  state: string;
  serverName: string;
  authUrl: string;
  codeVerifier: string;
  clientId?: string;
  redirectUri?: string;
  scope?: string;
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

const LOGIN_TIMEOUT_MS = 15 * 60 * 1000;
const COMPLETION_PAGE_TTL_MS = 30 * 60 * 1000;

function toBase64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/**
 * Manages remote MCP OAuth 2.0 PKCE flows with:
 * - 15-minute login timeout
 * - reusing active `authUrl` on repeated Authorize clicks
 * - 30-minute friendly callback confirmation page after completion
 * - SQLite-persisted access/refresh tokens
 */
export class McpOAuthManager {
  private readonly pendingByState = new Map<string, McpOAuthPending>();
  private readonly stateByServer = new Map<string, string>();
  private readonly completedByState = new Map<string, McpOAuthCompletedPage>();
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
  }): McpOAuthPending {
    this.prune();
    const url = new URL(params.authorizationEndpoint);
    const isLoopbackHttp =
      url.protocol === "http:" &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1" || url.hostname === "[::1]");
    if (url.protocol !== "https:" && !isLoopbackHttp) {
      throw new Error(`Insecure OAuth authorization endpoint protocol: ${url.protocol}`);
    }

    const existingState = this.stateByServer.get(params.serverName);
    if (existingState) {
      const existing = this.pendingByState.get(existingState);
      if (
        existing &&
        existing.clientId === params.clientId &&
        existing.redirectUri === params.redirectUri &&
        (existing.scope ?? "") === (params.scope ?? "")
      ) {
        // Reuse the open authorization tab URL instead of invalidating it.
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

    const createdAt = this.now();
    const pending: McpOAuthPending = {
      state,
      serverName: params.serverName,
      authUrl: url.toString(),
      codeVerifier,
      clientId: params.clientId,
      redirectUri: params.redirectUri,
      ...(params.scope ? { scope: params.scope } : {}),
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
