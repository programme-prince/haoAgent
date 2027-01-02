import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFileTree, buildLazySubtree, startDaemonServer, type DaemonInstance } from "./server.js";
import { openDaemonDatabase } from "./db/schema.js";
import { SshGateway } from "./core/ssh/ssh-gateway.js";

describe("buildFileTree and buildLazySubtree", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-tree-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("defers heavy directories like node_modules without starving sibling project folders", () => {
    const nmPkg = path.join(tmpDir, "node_modules", "pkg");
    fs.mkdirSync(nmPkg, { recursive: true });
    for (let i = 0; i < 40; i++) {
      fs.writeFileSync(path.join(nmPkg, `file-${i}.js`), "");
    }
    fs.mkdirSync(path.join(tmpDir, "node_modules", "dist"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "node_modules", "dist", "bundle.js"), "");

    fs.mkdirSync(path.join(tmpDir, "docs"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "docs", "guide.md"), "# Guide");
    fs.mkdirSync(path.join(tmpDir, "reports"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "reports", "summary.md"), "# Summary");
    fs.mkdirSync(path.join(tmpDir, "empty"), { recursive: true });

    const tree = buildFileTree(tmpDir, "", 16, 25);
    const byName = new Map(tree.map((node) => [node.name, node]));

    expect(byName.get("node_modules")).toEqual({
      name: "node_modules",
      path: "node_modules",
      type: "dir",
      lazy: true,
    });
    expect(byName.get("docs")?.lazy).toBeUndefined();
    expect(byName.get("docs")?.children?.map((n) => n.name)).toEqual(["guide.md"]);
    expect(byName.get("reports")?.lazy).toBeUndefined();
    expect(byName.get("reports")?.children?.map((n) => n.name)).toEqual(["summary.md"]);
    expect(byName.get("empty")).toEqual({
      name: "empty",
      path: "empty",
      type: "dir",
      children: [],
    });

    const nmSub = buildLazySubtree(tmpDir, "node_modules");
    expect(nmSub?.dir).toBe("node_modules");
    const nmChildren = new Map((nmSub?.tree ?? []).map((node) => [node.name, node]));
    expect(nmChildren.get("pkg")?.lazy).toBeUndefined();
    expect(nmChildren.get("dist")?.lazy).toBe(true);
  });

  it("uses shallow-first traversal so top-level siblings stay inline before deep trees exhaust budget", () => {
    fs.mkdirSync(path.join(tmpDir, "aaa", "deep"), { recursive: true });
    for (let i = 0; i < 30; i++) {
      fs.writeFileSync(path.join(tmpDir, "aaa", "deep", `d-${i}.txt`), "");
    }
    fs.mkdirSync(path.join(tmpDir, "zzz"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "zzz", "keep.txt"), "");

    const tree = buildFileTree(tmpDir, "", 16, 4);
    const byName = new Map(tree.map((node) => [node.name, node]));
    expect(byName.get("zzz")?.lazy).toBeUndefined();
    expect(byName.get("zzz")?.children?.map((n) => n.name)).toEqual(["keep.txt"]);
    const aaaDeep = byName.get("aaa")?.children?.find((n) => n.name === "deep");
    expect(aaaDeep?.lazy).toBe(true);
  });
});

describe("rowToChannel cross-engine fallback", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-row-channel-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
    });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("does not leak bot default model or effort into the home DM after switching its runtime", async () => {
    const bot = daemon.botRegistry.createBot({
      id: "switcher",
      name: "Switcher",
      role: "",
      persona: "",
      avatar: "",
      runtimeType: "claude-sdk",
      runtimeConfig: { model: "deepseek/deepseek-flash[1m]", reasoningEffort: "high" },
      workspaceRoot: tmpDir,
      isMaster: false,
      extraMcpServers: [],
      approvalPolicy: "ask-all",
    });
    const homeId = `ch_dm_${bot.id}`;
    const engine = daemon.collabEngine;
    const openRes = await fetch(`${daemon.baseUrl}/api/v1/bots/${bot.id}/home`, { method: "POST" });
    expect(openRes.status).toBe(200);

    // Same runtime still inherits bot defaults.
    const sameRuntime = engine.getChannel(homeId);
    expect(sameRuntime?.session?.model).toBe("deepseek/deepseek-flash[1m]");
    expect(sameRuntime?.session?.effectiveModel).toBe("deepseek/deepseek-flash[1m]");
    expect(sameRuntime?.session?.reasoningEffort).toBe("high");

    // Switching the home DM to a different runtime must not leak the old runtime's model or effort.
    engine.updateSessionConfig(homeId, {
      runtimeType: "antigravity",
      model: null,
      reasoningEffort: null,
    });
    const switched = engine.getChannel(homeId);
    expect(switched?.session?.runtimeType).toBe("antigravity");
    expect(switched?.session?.model).toBeUndefined();
    expect(switched?.session?.effectiveModel).toBeUndefined();
    expect(switched?.session?.reasoningEffort).toBeUndefined();
    expect(switched?.session?.effectiveReasoningEffort).toBeUndefined();
  });
});

describe("workspace file list route", () => {
  it("returns a bounded, ignored-aware flat list for a bound session", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-file-list-route-"));
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: path.join(root, ".data"),
      dbPath: path.join(root, "daemon.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
    });
    try {
      fs.writeFileSync(path.join(root, ".gitignore"), "ignored.txt\n");
      fs.writeFileSync(path.join(root, "keep.ts"), "");
      fs.writeFileSync(path.join(root, "ignored.txt"), "");
      const bot = daemon.botRegistry.createBot({
        id: "file-list-bot", name: "File List", role: "", persona: "", avatar: "",
        runtimeType: "mock", runtimeConfig: {}, workspaceRoot: root, isMaster: true,
        extraMcpServers: [], approvalPolicy: "ask-all",
      });
      const channel = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "mock", workspaceRoot: root });
      const response = await fetch(`${daemon.baseUrl}/api/v1/channels/${channel.id}/files/list?maxResults=1`);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        channelId: channel.id,
        files: [{ path: ".gitignore", name: ".gitignore" }],
        truncated: true,
      });
      const filtered = await fetch(`${daemon.baseUrl}/api/v1/channels/${channel.id}/files/list?query=KEEP`);
      expect(filtered.status).toBe(200);
      await expect(filtered.json()).resolves.toEqual({
        channelId: channel.id,
        files: [{ path: "keep.ts", name: "keep.ts" }],
        truncated: false,
      });
      const invalid = await fetch(`${daemon.baseUrl}/api/v1/channels/${channel.id}/files/list?maxResults=0`);
      expect(invalid.status).toBe(400);
      const missing = await fetch(`${daemon.baseUrl}/api/v1/channels/ch_missing/files/list`);
      expect(missing.status).toBe(404);
      for (const query of ["maxResults=20001", "maxResults=abc", `query=${"a".repeat(257)}`]) {
        const rejected = await fetch(`${daemon.baseUrl}/api/v1/channels/${channel.id}/files/list?${query}`);
        expect(rejected.status).toBe(400);
      }
    } finally {
      await daemon.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects remote file list requests without the desktop capability before touching SSH", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-file-list-remote-"));
    const dbPath = path.join(root, "daemon.db");
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: path.join(root, ".data"),
      dbPath,
      seedDefaults: false,
      watchMemoryFiles: false,
    });
    try {
      const hostId = "rh_000000000042";
      const db = openDaemonDatabase(dbPath);
      try {
        const now = new Date().toISOString();
        db.prepare(
          `INSERT INTO remote_hosts (id, label, host, port, username, auth_method, source, created_at, updated_at)
           VALUES (?, 'Remote', '127.0.0.1', 22, 'ubuntu', 'password', 'manual', ?, ?)`
        ).run(hostId, now, now);
        db.prepare("INSERT INTO projects (id, name, root, host_id) VALUES ('rp-file-list', 'rapp', '/srv/plain', ?)").run(hostId);
      } finally {
        db.close();
      }
      const channel = daemon.collabEngine.createChannel({
        type: "group",
        name: "RemoteGroup",
        projectId: "rp-file-list",
        masterBotId: null,
        memberBotIds: [],
      });
      expect(channel.hostId).toBe(hostId);
      const fsSpy = vi.spyOn(SshGateway.prototype, "withWorkspaceFs").mockRejectedValue(new Error("ssh must not be reached"));
      const unauthorized = await fetch(`${daemon.baseUrl}/api/v1/channels/${channel.id}/files/list`);
      expect(unauthorized.status).toBe(403);
      const wrongToken = await fetch(`${daemon.baseUrl}/api/v1/channels/${channel.id}/files/list`, {
        headers: { Authorization: "Bearer wrong-token" },
      });
      expect(wrongToken.status).toBe(403);
      expect(fsSpy).not.toHaveBeenCalled();
      fsSpy.mockRestore();
    } finally {
      await daemon.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("workspace file search route", () => {
  it("searches a bound workspace, validates input, enforces origin/content-type and reports errors", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-file-search-route-"));
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: path.join(root, ".data"),
      dbPath: path.join(root, "daemon.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
    });
    try {
      fs.mkdirSync(path.join(root, "src"));
      fs.writeFileSync(path.join(root, ".gitignore"), "secret.txt\n");
      fs.writeFileSync(path.join(root, "src", "a.ts"), "const needle = 1;\nneedle();\n");
      fs.writeFileSync(path.join(root, "secret.txt"), "needle\n");
      const bot = daemon.botRegistry.createBot({
        id: "file-search-bot", name: "File Search", role: "", persona: "", avatar: "",
        runtimeType: "mock", runtimeConfig: {}, workspaceRoot: root, isMaster: true,
        extraMcpServers: [], approvalPolicy: "ask-all",
      });
      const channel = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "mock", workspaceRoot: root });
      const url = `${daemon.baseUrl}/api/v1/channels/${channel.id}/files/search`;
      const post = (body: unknown, headers: Record<string, string> = { "content-type": "application/json" }) =>
        fetch(url, { method: "POST", headers, body: JSON.stringify(body) });

      const ok = await post({ query: "needle", scopePath: "src", include: "*.ts" });
      expect(ok.status).toBe(200);
      const payload = await ok.json() as Record<string, unknown>;
      expect(payload).toMatchObject({
        channelId: channel.id,
        totalMatches: 2,
        truncated: false,
        timedOut: false,
        maxResults: 500,
        files: [
          {
            path: "src/a.ts",
            matches: [
              { line: 1, column: 7, length: 6, text: "const needle = 1;" },
              { line: 2, column: 1, length: 6, text: "needle();" },
            ],
          },
        ],
      });
      expect(["ripgrep", "fallback"]).toContain(payload.engine);

      const capped = await post({ query: "needle", maxResults: 1 });
      expect(capped.status).toBe(200);
      await expect(capped.json()).resolves.toMatchObject({ totalMatches: 1, truncated: true, maxResults: 1 });

      const empty = await post({ query: "   " });
      expect(empty.status).toBe(400);
      await expect(empty.json()).resolves.toMatchObject({ code: "server.fileSearchEmptyQuery" });

      const badRegex = await post({ query: "(", regex: true });
      expect(badRegex.status).toBe(400);
      await expect(badRegex.json()).resolves.toMatchObject({ code: "server.fileSearchInvalidRegex" });

      const badScope = await post({ query: "needle", scopePath: "../outside" });
      expect(badScope.status).toBe(400);
      await expect(badScope.json()).resolves.toMatchObject({ code: "server.fileSearchInvalidScope" });

      const badSchema = await post({ query: "needle", maxResults: 0 });
      expect(badSchema.status).toBe(400);
      await expect(badSchema.json()).resolves.toMatchObject({ code: "server.fileSearchInvalidQuery" });

      const wrongType = await fetch(url, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ query: "needle" }),
      });
      expect(wrongType.status).toBe(415);

      const crossOrigin = await post({ query: "needle" }, { "content-type": "application/json", Origin: "https://evil.example" });
      expect(crossOrigin.status).toBe(403);
      await expect(crossOrigin.json()).resolves.toMatchObject({ code: "server.fileSearchLocalOnly" });

      const missing = await fetch(`${daemon.baseUrl}/api/v1/channels/ch_missing/files/search`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "needle" }),
      });
      expect(missing.status).toBe(404);
    } finally {
      await daemon.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects remote search requests without the desktop capability before touching SSH", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-file-search-remote-"));
    const dbPath = path.join(root, "daemon.db");
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: path.join(root, ".data"),
      dbPath,
      seedDefaults: false,
      watchMemoryFiles: false,
    });
    try {
      const hostId = "rh_000000000043";
      const db = openDaemonDatabase(dbPath);
      try {
        const now = new Date().toISOString();
        db.prepare(
          `INSERT INTO remote_hosts (id, label, host, port, username, auth_method, source, created_at, updated_at)
           VALUES (?, 'Remote', '127.0.0.1', 22, 'ubuntu', 'password', 'manual', ?, ?)`
        ).run(hostId, now, now);
        db.prepare("INSERT INTO projects (id, name, root, host_id) VALUES ('rp-file-search', 'rsearch', '/srv/plain', ?)").run(hostId);
      } finally {
        db.close();
      }
      const channel = daemon.collabEngine.createChannel({
        type: "group",
        name: "RemoteGroup",
        projectId: "rp-file-search",
        masterBotId: null,
        memberBotIds: [],
      });
      expect(channel.hostId).toBe(hostId);
      const fsSpy = vi.spyOn(SshGateway.prototype, "withWorkspaceFs").mockRejectedValue(new Error("ssh must not be reached"));
      const url = `${daemon.baseUrl}/api/v1/channels/${channel.id}/files/search`;
      const unauthorized = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "needle" }),
      });
      expect(unauthorized.status).toBe(403);
      const wrongToken = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: "Bearer wrong-token" },
        body: JSON.stringify({ query: "needle" }),
      });
      expect(wrongToken.status).toBe(403);
      expect(fsSpy).not.toHaveBeenCalled();
      fsSpy.mockRestore();
    } finally {
      await daemon.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("checks candidate workspace paths via POST /files/exists with traversal and origin guards", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-paths-exist-api-"));
    const ws = path.join(root, "ws");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.writeFileSync(path.join(ws, "src", "callee.ts"), "export const x = 1;\n");
    const dbPath = path.join(root, "daemon.db");
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: path.join(root, ".data"),
      dbPath,
      seedDefaults: false,
      watchMemoryFiles: false,
    });
    try {
      const db = openDaemonDatabase(dbPath);
      try {
        db.prepare("INSERT INTO projects (id, name, root) VALUES ('p-exists', 'pexists', ?)").run(ws);
      } finally {
        db.close();
      }
      const channel = daemon.collabEngine.createChannel({
        type: "group",
        name: "ExistsGroup",
        projectId: "p-exists",
        masterBotId: null,
        memberBotIds: [],
      });
      const res = await fetch(`${daemon.baseUrl}/api/v1/channels/${channel.id}/files/exists`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ paths: ["src/missing.ts", "src/callee.ts", "../outside.ts"] }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ channelId: channel.id, existing: ["src/callee.ts"] });

      const badOrigin = await fetch(`${daemon.baseUrl}/api/v1/channels/${channel.id}/files/exists`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: JSON.stringify({ paths: ["src/callee.ts"] }),
      });
      expect(badOrigin.status).toBe(403);
    } finally {
      await daemon.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
