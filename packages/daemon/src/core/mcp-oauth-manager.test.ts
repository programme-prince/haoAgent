import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { McpOAuthManager } from "./mcp-oauth-manager.js";

function createOAuthDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE mcp_oauth_tokens (
      server_name TEXT PRIMARY KEY,
      issuer_url TEXT NOT NULL,
      access_token TEXT NOT NULL,
      refresh_token TEXT,
      expires_at INTEGER,
      scope TEXT,
      updated_at TEXT NOT NULL
    );
  `);
  return db;
}

describe("McpOAuthManager", () => {
  it("reuses active authUrl, retains completion notice for 30m, and persists tokens", () => {
    let clock = 1_000_000;
    const db = createOAuthDb();
    const mgr = new McpOAuthManager(db, { now: () => clock });

    const first = mgr.beginAuthorization({
      serverName: "linear",
      authorizationEndpoint: "https://linear.app/oauth/authorize",
      clientId: "cid_1",
      redirectUri: "http://127.0.0.1:18790/api/v1/mcp/oauth/callback",
      scope: "read",
    });
    const second = mgr.beginAuthorization({
      serverName: "linear",
      authorizationEndpoint: "https://linear.app/oauth/authorize",
      clientId: "cid_1",
      redirectUri: "http://127.0.0.1:18790/api/v1/mcp/oauth/callback",
      scope: "read",
    });
    expect(second.state).toBe(first.state);
    expect(second.authUrl).toBe(first.authUrl);
    expect(first.authUrl).toContain("code_challenge_method=S256");

    // Changing scope rotates the pending state instead of reusing mismatched authorization URL.
    const third = mgr.beginAuthorization({
      serverName: "linear",
      authorizationEndpoint: "https://linear.app/oauth/authorize",
      clientId: "cid_1",
      redirectUri: "http://127.0.0.1:18790/api/v1/mcp/oauth/callback",
      scope: "read write",
    });
    expect(third.state).not.toBe(first.state);

    const done = mgr.consumeCallback(third.state, { status: "success", message: "Connected!" });
    expect(done.pending?.serverName).toBe("linear");
    expect(done.page.status).toBe("success");

    // Repeated browser refresh still sees friendly confirmation page within 30m.
    clock += 10 * 60 * 1000;
    const replay = mgr.consumeCallback(third.state, { status: "success", message: "ignored" });
    expect(replay.pending).toBeUndefined();
    expect(replay.page.message).toBe("Connected!");

    mgr.saveToken({
      serverName: "linear",
      issuerUrl: "https://linear.app",
      accessToken: "at_secret",
      refreshToken: "rt_secret",
      expiresAt: clock + 3600_000,
    });
    expect(mgr.getToken("linear")?.accessToken).toBe("at_secret");
    expect(mgr.deleteToken("linear")).toBe(true);
    expect(mgr.getToken("linear")).toBeNull();
  });
});
