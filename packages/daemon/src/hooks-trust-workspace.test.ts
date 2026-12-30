import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CreateBotInputSchema, type HooksListResponse } from "@haoagent/shared";
import { startDaemonServer, type DaemonInstance } from "./server.js";

describe("POST /api/v1/hooks/trust-workspace", () => {
  let daemon: DaemonInstance;
  let temp: string;
  let desktopAuth: string;
  let botId: string;

  beforeEach(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-hooks-trust-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: path.join(temp, "data"),
      dbPath: ":memory:",
      seedDefaults: false,
      watchMemoryFiles: false,
      startAutomationScheduler: false,
      warmupRuntimes: false,
    });
    desktopAuth = `Bearer ${daemon.sshDesktop.control}`;
    botId = daemon.botRegistry.createBot(
      CreateBotInputSchema.parse({ id: "hooks_bot", name: "Hooks Bot", role: "Test", persona: "Test", runtimeType: "mock" }),
    ).id;
  });

  afterEach(async () => {
    await daemon?.close();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function makeDir(name: string): string {
    const dir = path.join(temp, name);
    fs.mkdirSync(dir, { recursive: true });
    return fs.realpathSync(dir);
  }

  function registerWorkspace(workspaceRoot: string) {
    return daemon.collabEngine.createChannel({
      type: "group",
      name: "Hooks workspace",
      masterBotId: botId,
      memberBotIds: [botId],
      workspaceRoot,
      maxHops: 4,
    });
  }

  async function trustRequest(workspaceRoot: unknown, trusted?: unknown, auth: string | null = desktopAuth) {
    const response = await fetch(`${daemon.baseUrl}/api/v1/hooks/trust-workspace`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(auth ? { authorization: auth } : {}),
      },
      body: JSON.stringify(trusted === undefined ? { workspaceRoot } : { workspaceRoot, trusted }),
    });
    const body = (await response.json()) as Record<string, unknown>;
    return { status: response.status, body };
  }

  async function getHooks(queryWorkspace?: string) {
    const qs = queryWorkspace === undefined ? "" : `?workspaceRoot=${encodeURIComponent(queryWorkspace)}`;
    const response = await fetch(`${daemon.baseUrl}/api/v1/hooks${qs}`, {
      headers: { authorization: desktopAuth },
    });
    expect(response.status).toBe(200);
    return (await response.json()) as HooksListResponse;
  }

  it("lists multiple trusted workspaces and untrusts registered ones", async () => {
    const wsA = makeDir("ws-a");
    const wsB = makeDir("ws-b");
    registerWorkspace(wsA);
    registerWorkspace(wsB);

    expect((await trustRequest(wsA, true)).status).toBe(200);
    expect(await trustRequest(wsB, undefined)).toEqual({ status: 200, body: { ok: true, trusted: true } });

    const listed = await getHooks(wsA);
    expect(listed.trustedWorkspaces.sort()).toEqual([wsA, wsB].sort());
    expect(listed.workspaceTrusted).toBe(true);
    expect(daemon.settingsStore.getSettings().hooks?.trustedWorkspaces.sort()).toEqual([wsA, wsB].sort());

    expect(await trustRequest(wsA, false)).toEqual({ status: 200, body: { ok: true, trusted: false } });
    expect((await getHooks(wsA)).trustedWorkspaces).toEqual([wsB]);
    expect((await getHooks(wsA)).workspaceTrusted).toBe(false);
    expect(daemon.settingsStore.getSettings().hooks?.trustedWorkspaces).toEqual([wsB]);
  });

  it("untrusts an already-trusted workspace even after it is unregistered, but never arbitrary paths", async () => {
    const oldWs = makeDir("old-project");
    const ch = registerWorkspace(oldWs);
    expect((await trustRequest(oldWs, true)).status).toBe(200);

    daemon.collabEngine.deleteChannel(ch.id);

    fs.mkdirSync(path.join(oldWs, ".haoagent"), { recursive: true });
    fs.writeFileSync(path.join(oldWs, ".haoagent", "hooks.json"), JSON.stringify({
      version: 1,
      hooks: [{ event: "turn.completed", command: "node", args: ["--version"], enabled: true }],
    }));
    const unregGet = await getHooks(oldWs);
    expect(unregGet.workspaceTrusted).toBe(false);
    expect(unregGet.workspaces).toEqual([]);
    expect(unregGet.rules.filter(({ source }) => source === "workspace")).toEqual([]);
    expect(unregGet.trustedWorkspaces).toEqual([oldWs]);

    // Unregistered but untrusted arbitrary path must be rejected.
    const neverTrusted = makeDir("never-trusted");
    const rejected = await trustRequest(neverTrusted, false);
    expect(rejected.status).toBe(400);
    expect(rejected.body.code).toBe("hooks.workspaceNotInTrustList");
    expect((await getHooks()).trustedWorkspaces).toEqual([oldWs]);

    const relativeAlias = path.relative(process.cwd(), oldWs);
    expect(path.isAbsolute(relativeAlias)).toBe(false);
    expect((await trustRequest(relativeAlias, false)).status).toBe(400);
    expect((await trustRequest(oldWs, true)).status).toBe(400);
    expect((await trustRequest(oldWs, false, null)).status).toBe(403);

    fs.rmSync(oldWs, { recursive: true });
    const alias = process.platform === "win32" ? `${oldWs.toUpperCase().replaceAll("\\", "/")}/./` : `${oldWs}/./`;
    const removed = await trustRequest(alias, false);
    expect(removed).toEqual({ status: 200, body: { ok: true, trusted: false } });
    expect((await getHooks()).trustedWorkspaces).toEqual([]);
    expect(daemon.settingsStore.getSettings().hooks?.trustedWorkspaces).toEqual([]);
    expect((await trustRequest(alias, false)).body.code).toBe("hooks.workspaceNotInTrustList");
  });

  it("reports platform-aware trust for each registered root", async () => {
    const root = makeDir("case-sensitive");
    const alias = path.join(path.dirname(root), "CASE-SENSITIVE");
    registerWorkspace(root);
    registerWorkspace(alias);
    expect((await trustRequest(root, true)).status).toBe(200);

    const { workspaces } = await getHooks(alias);
    expect(workspaces).toEqual(expect.arrayContaining([
      { root, trusted: true },
      { root: alias, trusted: process.platform === "win32" },
    ]));
  });

  it("persists concurrent revocations without losing changes", async () => {
    const workspaces = [makeDir("parallel-a"), makeDir("parallel-b"), makeDir("keep")];
    for (const root of workspaces) {
      const channel = registerWorkspace(root);
      expect((await trustRequest(root, true)).status).toBe(200);
      daemon.collabEngine.deleteChannel(channel.id);
    }
    const [a, b, keep] = workspaces;
    const results = await Promise.all([trustRequest(a, false), trustRequest(b, false), trustRequest(a, false)]);
    expect(results.map(({ status }) => status).sort()).toEqual([200, 200, 400]);
    expect((await getHooks()).trustedWorkspaces).toEqual([keep]);
    expect(daemon.settingsStore.getSettings().hooks?.trustedWorkspaces).toEqual([keep]);
  });

  it("keeps a legacy entry available for retry when persistence fails", async () => {
    const root = makeDir("legacy");
    const channel = registerWorkspace(root);
    expect((await trustRequest(root, true)).status).toBe(200);
    daemon.collabEngine.deleteChannel(channel.id);
    const update = vi.spyOn(daemon.settingsStore, "updateSettings").mockImplementationOnce(() => {
      throw new Error("Injected settings write failure");
    });
    try {
      expect(await trustRequest(root, false)).toEqual({ status: 400, body: { error: "Injected settings write failure" } });
      expect((await getHooks()).trustedWorkspaces).toEqual([root]);
      expect(daemon.settingsStore.getSettings().hooks?.trustedWorkspaces).toEqual([root]);
    } finally {
      update.mockRestore();
    }
    expect((await trustRequest(root, false)).status).toBe(200);
    expect((await getHooks()).trustedWorkspaces).toEqual([]);
  });

  it("rejects trusting unregistered workspaces and invalid inputs", async () => {
    const unregistered = makeDir("unregistered");
    const res = await trustRequest(unregistered, true);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("hooks.workspaceNotRegistered");

    const relative = await trustRequest("relative/path", false);
    expect(relative.status).toBe(400);

    const missing = await trustRequest(undefined, true);
    expect(missing.status).toBe(400);

    const badType = await trustRequest(unregistered, "no");
    expect(badType.status).toBe(400);
    expect(badType.body.code).toBe("hooks.invalidRule");

    const unauthorized = await trustRequest(unregistered, true, null);
    expect(unauthorized.status).toBe(403);
  });

  it("rejects direct changes to the trust list through general settings", async () => {
    const unregistered = makeDir("unregistered");
    const response = await fetch(`${daemon.baseUrl}/api/v1/settings`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: desktopAuth },
      body: JSON.stringify({ hooks: { trustedWorkspaces: [unregistered] } }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "hooks.useWorkspaceTrustSettings" });
    expect(daemon.settingsStore.getSettings().hooks?.trustedWorkspaces).toEqual([]);
  });
});
