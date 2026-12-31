import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitHostLoginEvent } from "@haoagent/shared";
import { startDaemonServer, type DaemonInstance } from "../server.js";
import {
  buildGhLoginArgs,
  buildGhLoginEnv,
  createGitHostService,
  getNoOpBrowserCommand,
  parseGhAuthStatusJson,
  parseGhAuthStatusText,
  parseScopes,
  redactGitHubTokens,
  type GhExecFn,
  type GhExecOutput,
  type GhSpawnFn,
} from "./git-hosts.js";

function ok(stdout: string, stderr = ""): GhExecOutput {
  return { stdout, stderr, code: 0 };
}

function fail(stderr: string, stdout = "", code: number | null = 1, extra?: Partial<GhExecOutput>): GhExecOutput {
  return { stdout, stderr, code, ...extra };
}

function createFakeChild() {
  const proc = new EventEmitter() as ChildProcess & EventEmitter;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdinChunks: string[] = [];
  const stdin = new PassThrough();
  stdin.on("data", (buf) => stdinChunks.push(buf.toString("utf8")));
  Object.assign(proc, {
    pid: 42424,
    stdout,
    stderr,
    stdin,
    kill: vi.fn(() => true),
  });
  return {
    proc,
    stdout,
    stderr,
    stdin,
    stdinChunks,
    emitClose(code: number | null) {
      stdout.end();
      stderr.end();
      proc.emit("close", code, null);
    },
  };
}

describe("git-hosts helpers", () => {
  it("redacts classic, oauth, server, user, refresh, and fine-grained GitHub tokens", () => {
    const raw =
      "error with ghp_abc123XYZ gho_999aaa ghs_s123 ghu_u456 ghr_r789 github_pat_11AA_bb2233";
    const redacted = redactGitHubTokens(raw);
    expect(redacted).not.toMatch(/gh[opusr]_|github_pat_/);
    expect(redacted).toContain("[REDACTED]");
  });

  it("parses JSON output from gh auth status --json hosts", () => {
    const parsed = parseGhAuthStatusJson(
      JSON.stringify({
        hosts: {
          "github.com": [
            {
              state: "success",
              active: true,
              host: "github.com",
              login: "haohao",
              tokenSource: "keyring",
              scopes: "repo, read:org, workflow",
            },
          ],
        },
      })
    );
    expect(parsed?.accounts).toEqual([
      {
        host: "github.com",
        login: "haohao",
        active: true,
        scopes: ["repo", "read:org", "workflow"],
        tokenSource: "keyring",
      },
    ]);
  });

  it("parses new and old gh auth status text formats", () => {
    const newFormat = `github.com
  ✓ Logged in to github.com account haohao (keyring)
  - Active account: true
  - Git operations protocol: https
  - Token: gho_****
  - Token scopes: 'repo', 'read:org', 'workflow'
`;
    expect(parseGhAuthStatusText(newFormat)).toEqual([
      {
        host: "github.com",
        login: "haohao",
        active: true,
        scopes: ["repo", "read:org", "workflow"],
        tokenSource: "keyring",
      },
    ]);

    const oldFormat = `github.com
  ✓ Logged in to github.com as legacyuser (C:\\Users\\demo\\.config\\gh\\hosts.yml)
  - Token: ghp_****
  - Token scopes: 'gist', 'read:org'
`;
    expect(parseGhAuthStatusText(oldFormat)).toEqual([
      {
        host: "github.com",
        login: "legacyuser",
        active: true,
        scopes: ["gist", "read:org"],
      },
    ]);
  });

  it("builds login args and cross-platform no-op BROWSER env", () => {
    expect(buildGhLoginArgs("login")).toEqual([
      "auth",
      "login",
      "--hostname",
      "github.com",
      "--web",
      "--git-protocol",
      "https",
    ]);
    expect(buildGhLoginArgs("refresh-scopes")).toEqual([
      "auth",
      "refresh",
      "--hostname",
      "github.com",
      "-s",
      "repo,workflow,read:org",
    ]);
    expect(getNoOpBrowserCommand("win32")).toBe("cmd /c rem");
    expect(getNoOpBrowserCommand("darwin")).toBe("true");
    expect(getNoOpBrowserCommand("linux")).toBe("true");
    expect(buildGhLoginEnv({}, "win32").BROWSER).toBe("cmd /c rem");
    expect(buildGhLoginEnv({}, "win32").GH_BROWSER).toBe("cmd /c rem");
    expect(buildGhLoginEnv({ GH_BROWSER: "firefox" }, "linux").GH_BROWSER).toBe("true");
    expect(buildGhLoginEnv({}, "linux").GH_NO_UPDATE_NOTIFIER).toBe("1");
  });
});

describe("createGitHostService detection", () => {
  it("reports not_installed on ENOENT from gh --version", async () => {
    const exec: GhExecFn = vi.fn(async () =>
      fail("spawn gh ENOENT", "", null, { errorCode: "ENOENT" })
    );
    const service = createGitHostService({ exec });
    const status = await service.detectGitHubStatus();
    expect(status.state).toBe("not_installed");
    expect(status.accounts).toEqual([]);
    expect(status.missingScopes).toEqual([]);
    expect(exec).toHaveBeenCalledTimes(1);
    const callOptions = (exec as ReturnType<typeof vi.fn>).mock.calls[0]?.[1];
    expect(callOptions.windowsHide).toBe(true);
    expect(callOptions.env.GH_PROMPT_DISABLED).toBe("1");
    expect(callOptions.env.GH_NO_UPDATE_NOTIFIER).toBe("1");
  });

  it("returns connected status from JSON output", async () => {
    const exec: GhExecFn = vi.fn(async (args) => {
      if (args[0] === "--version") return ok("gh version 2.68.1 (2025-03-01)\n");
      if (args.includes("--json")) {
        return ok(
          JSON.stringify({
            hosts: {
              "github.com": [
                {
                  state: "success",
                  active: true,
                  host: "github.com",
                  login: "octocat",
                  tokenSource: "keyring",
                  scopes: ["repo", "workflow"],
                },
              ],
            },
          })
        );
      }
      throw new Error("should not fall back to text");
    });
    const service = createGitHostService({ exec });
    const status = await service.detectGitHubStatus();
    expect(status.state).toBe("connected");
    expect(status.cliVersion).toBe("2.68.1");
    expect(status.accounts[0]?.login).toBe("octocat");
    expect(status.missingScopes).toEqual([]);
  });

  it("falls back to text parsing when --json flag is unsupported (new format)", async () => {
    const exec: GhExecFn = vi.fn(async (args) => {
      if (args[0] === "--version") return ok("gh version 2.40.0\n");
      if (args.includes("--json")) return fail("unknown flag: --json");
      return ok(
        `github.com
  ✓ Logged in to github.com account newfmt (keyring)
  - Active account: true
  - Token scopes: 'repo', 'read:org'
`
      );
    });
    const service = createGitHostService({ exec });
    const status = await service.detectGitHubStatus();
    expect(status.state).toBe("connected");
    expect(status.accounts[0]?.login).toBe("newfmt");
    expect(status.accounts[0]?.scopes).toEqual(["repo", "read:org"]);
    expect(status.missingScopes).toEqual([]);
  });

  it("falls back to text parsing (old format) and marks missing repo scope", async () => {
    const exec: GhExecFn = vi.fn(async (args) => {
      if (args[0] === "--version") return ok("gh version 2.20.0\n");
      if (args.includes("--json")) return fail("unknown flag: --json");
      return ok(
        "",
        `github.com
  ✓ Logged in to github.com as oldfmt (hosts.yml)
  - Token scopes: 'read:org'
`
      );
    });
    const service = createGitHostService({ exec });
    const status = await service.detectGitHubStatus();
    expect(status.state).toBe("missing_scopes");
    expect(status.accounts[0]?.login).toBe("oldfmt");
    expect(status.missingScopes).toEqual(["repo"]);
  });

  it("detects logged_out from non-zero exit code + stderr", async () => {
    const exec: GhExecFn = vi.fn(async (args) => {
      if (args[0] === "--version") return ok("gh version 2.68.1\n");
      if (args.includes("--json")) return fail("unknown flag: --json");
      return fail("You are not logged into any GitHub hosts. To log in, run: gh auth login");
    });
    const service = createGitHostService({ exec });
    const status = await service.detectGitHubStatus();
    expect(status.state).toBe("logged_out");
    expect(status.accounts).toEqual([]);
  });

  it("does not flag missing_scopes when scopes are empty with GH_TOKEN or fine-grained PAT", async () => {
    const execEnvToken: GhExecFn = vi.fn(async (args) => {
      if (args[0] === "--version") return ok("gh version 2.68.1\n");
      return ok(
        JSON.stringify({
          hosts: {
            "github.com": [
              {
                state: "success",
                active: true,
                host: "github.com",
                login: "ci-bot",
                tokenSource: "GH_TOKEN",
                scopes: [],
              },
            ],
          },
        })
      );
    });
    const envStatus = await createGitHostService({ exec: execEnvToken }).detectGitHubStatus();
    expect(envStatus.state).toBe("connected");
    expect(envStatus.accounts[0]?.scopes).toEqual([]);
    expect(envStatus.missingScopes).toEqual([]);

    const execFineGrained: GhExecFn = vi.fn(async (args) => {
      if (args[0] === "--version") return ok("gh version 2.68.1\n");
      if (args.includes("--json")) return fail("unknown flag: --json");
      return ok(
        `github.com
  ✓ Logged in to github.com account fg-user (keyring)
  - Active account: true
  - Token: github_pat_11ABCDEF0000
`
      );
    });
    const fgStatus = await createGitHostService({ exec: execFineGrained }).detectGitHubStatus();
    expect(fgStatus.state).toBe("connected");
    expect(fgStatus.accounts[0]?.scopes).toEqual([]);
    expect(fgStatus.missingScopes).toEqual([]);
  });

  it("classifies rate limit and offline failures and redacts leaked tokens", async () => {
    const execRate: GhExecFn = vi.fn(async (args) => {
      if (args[0] === "--version") return ok("gh version 2.68.1\n");
      if (args.includes("--json")) return fail("unknown flag: --json");
      return fail("HTTP 429 API rate limit exceeded token=ghp_superSecret12345");
    });
    const rateStatus = await createGitHostService({ exec: execRate }).detectGitHubStatus();
    expect(rateStatus.state).toBe("rate");
    expect(rateStatus.message).not.toContain("ghp_superSecret12345");
    expect(rateStatus.message).toContain("[REDACTED]");

    const execOffline: GhExecFn = vi.fn(async (args) => {
      if (args[0] === "--version") return ok("gh version 2.68.1\n");
      if (args.includes("--json")) return fail("unknown flag: --json");
      return fail("dial tcp: lookup api.github.com: no such host github_pat_99SECRET");
    });
    const offlineStatus = await createGitHostService({ exec: execOffline }).detectGitHubStatus();
    expect(offlineStatus.state).toBe("offline");
    expect(offlineStatus.message).not.toContain("github_pat_99SECRET");
    expect(offlineStatus.message).toContain("[REDACTED]");
  });

  it("caches results for 5 minutes, deduplicates concurrent calls, and bypasses cache on refresh", async () => {
    let time = 1_000_000;
    let statusCalls = 0;
    const exec: GhExecFn = vi.fn(async (args) => {
      if (args[0] === "--version") return ok("gh version 2.68.1\n");
      statusCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return ok(
        JSON.stringify({
          hosts: {
            "github.com": [
              { state: "success", active: true, host: "github.com", login: `user${statusCalls}`, scopes: ["repo"] },
            ],
          },
        })
      );
    });
    const service = createGitHostService({ exec, now: () => time });

    const [a, b] = await Promise.all([service.detectGitHubStatus(), service.detectGitHubStatus()]);
    expect(statusCalls).toBe(1);
    expect(a.accounts[0]?.login).toBe("user1");
    expect(b.accounts[0]?.login).toBe("user1");

    // Within 5 min TTL: returns cached result.
    time += 4 * 60 * 1000;
    const cached = await service.detectGitHubStatus();
    expect(statusCalls).toBe(1);
    expect(cached.accounts[0]?.login).toBe("user1");

    // Forced refresh skips cache.
    const refreshed = await service.detectGitHubStatus({ refresh: true });
    expect(statusCalls).toBe(2);
    expect(refreshed.accounts[0]?.login).toBe("user2");
  });
});

describe("createGitHostService login subprocess", () => {
  it("streams device code, writes newline & re-auth Y, clears cache and emits done on exit 0", async () => {
    const child = createFakeChild();
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    let capturedArgs: string[] = [];
    const spawnFn: GhSpawnFn = vi.fn((_cmd, args, opts) => {
      capturedArgs = args;
      capturedEnv = opts.env;
      return child.proc;
    });
    const exec: GhExecFn = vi.fn(async (args) => {
      if (args[0] === "--version") return ok("gh version 2.68.1\n");
      return ok(
        JSON.stringify({
          hosts: {
            "github.com": [
              { state: "success", active: true, host: "github.com", login: "signedin", scopes: ["repo", "workflow"] },
            ],
          },
        })
      );
    });
    const service = createGitHostService({ exec, spawn: spawnFn, platform: "win32" });
    const events: GitHostLoginEvent[] = [];

    const runPromise = service.startGitHubLogin("login", (e) => events.push(e));
    expect(service.isLoginInProgress()).toBe(true);
    expect(() => service.startGitHubLogin("login", () => {})).toThrow();

    child.stderr.write("You're already logged into github.com. Do you want to re-authenticate?\n");
    child.stderr.write("! First copy your one-time code: AB12-CD34\n");
    child.stderr.write("Press Enter to open https://github.com/login/device in your browser...\n");
    await new Promise((r) => setTimeout(r, 10));

    expect(capturedArgs).toEqual([
      "auth",
      "login",
      "--hostname",
      "github.com",
      "--web",
      "--git-protocol",
      "https",
    ]);
    expect(capturedEnv?.BROWSER).toBe("cmd /c rem");
    expect(capturedEnv?.GH_BROWSER).toBe("cmd /c rem");
    expect(child.stdinChunks.join("")).toContain("Y\n");
    expect(child.stdinChunks.join("")).toContain("\n");
    expect(events[0]).toEqual({
      type: "code",
      code: "AB12-CD34",
      url: "https://github.com/login/device",
    });

    // Verify stdin async error does not crash process.
    child.stdin.emit("error", new Error("EPIPE"));

    child.emitClose(0);
    await runPromise;

    expect(service.isLoginInProgress()).toBe(false);
    expect(events[1]).toMatchObject({
      type: "done",
      status: { state: "connected", accounts: [{ login: "signedin" }] },
    });
  });

  it("maps JSON invalid/expired token error to logged_out", async () => {
    const exec: GhExecFn = vi.fn(async (args) => {
      if (args[0] === "--version") return ok("gh version 2.95.0\n");
      return fail(
        "",
        JSON.stringify({
          hosts: {
            "github.com": [
              {
                state: "error",
                active: true,
                host: "github.com",
                login: "expireduser",
                error: "The token in default is invalid.",
              },
            ],
          },
        }),
        1
      );
    });
    const status = await createGitHostService({ exec }).detectGitHubStatus();
    expect(status.state).toBe("logged_out");
    expect(status.accounts).toEqual([]);
  });

  it("kills login process tree on timeout and emits error", async () => {
    const child = createFakeChild();
    const killTree = vi.fn();
    const service = createGitHostService({
      spawn: vi.fn(() => child.proc),
      loginTimeoutMs: 30,
      killProcessTree: killTree,
    });
    const events: GitHostLoginEvent[] = [];
    await service.startGitHubLogin("login", (e) => events.push(e));
    expect(killTree).toHaveBeenCalledWith(child.proc);
    expect(events).toEqual([{ type: "error", message: "GitHub sign-in timed out" }]);
    expect(service.isLoginInProgress()).toBe(false);
  });

  it("kills login process tree on cancelLogin()", async () => {
    const child = createFakeChild();
    const killTree = vi.fn();
    const service = createGitHostService({
      spawn: vi.fn(() => child.proc),
      killProcessTree: killTree,
    });
    const runPromise = service.startGitHubLogin("refresh-scopes", () => {});
    expect(service.cancelLogin()).toBe(true);
    expect(service.cancelLogin()).toBe(false);
    await runPromise;
    expect(killTree).toHaveBeenCalledWith(child.proc);
    expect(service.isLoginInProgress()).toBe(false);
  });
});

describe("/api/v1/git-hosts routes", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;
  let child: ReturnType<typeof createFakeChild>;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-git-hosts-"));
    child = createFakeChild();
    const gitHostService = createGitHostService({
      exec: async (args) => {
        if (args[0] === "--version") return ok("gh version 2.68.1\n");
        return ok(
          JSON.stringify({
            hosts: {
              "github.com": [
                { state: "success", active: true, host: "github.com", login: "routeuser", scopes: ["repo"] },
              ],
            },
          })
        );
      },
      spawn: () => child.proc,
      killProcessTree: () => {},
    });
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      gitHostService,
    });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("rejects cross-origin requests with 403", async () => {
    const res = await fetch(`${daemon.baseUrl}/api/v1/git-hosts/status`, {
      headers: { Origin: "https://evil.example.com" },
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("server.gitHostsDesktopOnly");

    const postRes = await fetch(`${daemon.baseUrl}/api/v1/git-hosts/refresh`, {
      method: "POST",
      headers: { Origin: "https://evil.example.com" },
    });
    expect(postRes.status).toBe(403);
  });

  it("allows status and refresh from trusted localhost origin", async () => {
    const res = await fetch(`${daemon.baseUrl}/api/v1/git-hosts/status`, {
      headers: { Origin: "http://127.0.0.1:5173" },
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { hosts: Array<{ provider: string; state: string }> };
    expect(data.hosts[0]?.provider).toBe("github");
    expect(data.hosts[0]?.state).toBe("connected");
  });

  it("cancels login subprocess when SSE client disconnects early", async () => {
    const controller = new AbortController();
    const firstPromise = fetch(`${daemon.baseUrl}/api/v1/git-hosts/github/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:5173",
      },
      body: JSON.stringify({ mode: "login" }),
      signal: controller.signal,
    });
    const res = await firstPromise;
    expect(daemon.gitHosts.isLoginInProgress()).toBe(true);
    controller.abort();
    await expect(res.text()).rejects.toThrow();
    const deadline = Date.now() + 1000;
    while (daemon.gitHosts.isLoginInProgress() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(daemon.gitHosts.isLoginInProgress()).toBe(false);
  });

  it("echoes allowed Origin and omits wildcard CORS on login SSE stream", async () => {
    const res = await fetch(`${daemon.baseUrl}/api/v1/git-hosts/github/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:5173",
      },
      body: JSON.stringify({ mode: "login" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5173");
    expect(res.headers.get("vary")).toBe("Origin");
    const deadline = Date.now() + 1000;
    while (!daemon.gitHosts.isLoginInProgress() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    child.emitClose(0);
    const body = await res.text();
    expect(body).toContain('"type":"done"');
  });

  it("enforces JSON content-type and returns 409 on concurrent login attempts", async () => {
    const badType = await fetch(`${daemon.baseUrl}/api/v1/git-hosts/github/login`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "{}",
    });
    expect(badType.status).toBe(415);

    const badMode = await fetch(`${daemon.baseUrl}/api/v1/git-hosts/github/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "bogus" }),
    });
    expect(badMode.status).toBe(400);

    const firstPromise = fetch(`${daemon.baseUrl}/api/v1/git-hosts/github/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "login" }),
    });

    // Wait briefly so the server enters startGitHubLogin and marks activeLogin.
    await new Promise((r) => setTimeout(r, 30));

    const second = await fetch(`${daemon.baseUrl}/api/v1/git-hosts/github/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-HaoAgent-Locale": "en-US" },
      body: JSON.stringify({ mode: "login" }),
    });
    expect(second.status).toBe(409);
    const secondBody = (await second.json()) as { code?: string };
    expect(secondBody.code).toBe("server.gitHostLoginInProgress");

    child.stderr.write("one-time code: WXYZ-1234\n");
    await new Promise((r) => setTimeout(r, 20));
    child.emitClose(0);

    const first = await firstPromise;
    expect(first.status).toBe(200);
    const sseText = await first.text();
    expect(sseText).toContain('"type":"code"');
    expect(sseText).toContain('"code":"WXYZ-1234"');
    expect(sseText).toContain('"type":"done"');
  });
});

describe("parseScopes", () => {
  it("splits comma lists, trims quote/whitespace edges, dedups, and drops none", () => {
    expect(parseScopes('repo, "workflow",  admin:org  ')).toEqual(["repo", "workflow", "admin:org"]);
    expect(parseScopes(["'repo'", "repo", "  read:org "])).toEqual(["repo", "read:org"]);
    expect(parseScopes("none")).toEqual([]);
    expect(parseScopes("  'repo'  ")).toEqual(["repo"]);
  });

  it("trims long interior quote/whitespace runs in linear time (polynomial-redos regression)", () => {
    const scope = `x${" ".repeat(100_000)}x`;
    const t0 = Date.now();
    parseScopes(scope);
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
