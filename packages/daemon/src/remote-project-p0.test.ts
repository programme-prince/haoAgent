import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { remoteProjectRoot } from "@haoagent/shared";
import { openDaemonDatabase } from "./db/schema.js";
import {
  buildRemoteFileTree,
  resolveSafeRemotePath,
  type WorkspaceFs,
} from "./core/workspace-fs.js";
import { startDaemonServer, type DaemonInstance } from "./server.js";
import { SshGateway } from "./core/ssh/ssh-gateway.js";
import type { SFTPWrapper } from "ssh2";

let temp: string;
let daemon: DaemonInstance;

function openDb() {
  return new DatabaseSync(path.join(temp, "haoagent.db"));
}

function seedRemoteHost(db: DatabaseSync, id: string, label = "测试主机") {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO remote_hosts (id, label, host, port, username, auth_method, source, created_at, updated_at)
     VALUES (?, ?, '127.0.0.1', 22, 'ubuntu', 'password', 'manual', ?, ?)`
  ).run(id, label, now, now);
}

describe("M2 remote project P0", () => {
  beforeEach(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-remote-p0-"));
    daemon = await startDaemonServer({
      dataDir: path.join(temp, "data"),
      dbPath: path.join(temp, "haoagent.db"),
      port: 0,
      seedDefaults: false,
      startAutomationScheduler: false,
      watchMemoryFiles: false,
    });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("enforces SQLite uniqueness for local NULL host_id while allowing same remote path across hosts", () => {
    const db = openDb();
    try {
      seedRemoteHost(db, "rh_000000000001", "主机A");
      seedRemoteHost(db, "rh_000000000002", "主机B");

      db.prepare("INSERT INTO projects (id, name, root, host_id) VALUES ('p1', 'local', 'C:\\repo', NULL)").run();
      expect(() =>
        db.prepare("INSERT INTO projects (id, name, root, host_id) VALUES ('p2', 'local2', 'C:\\repo', NULL)").run()
      ).toThrow();

      db.prepare("INSERT INTO projects (id, name, root, host_id) VALUES ('p3', 'a', '/srv/app', 'rh_000000000001')").run();
      db.prepare("INSERT INTO projects (id, name, root, host_id) VALUES ('p4', 'b', '/srv/app', 'rh_000000000002')").run();
      expect(() =>
        db.prepare("INSERT INTO projects (id, name, root, host_id) VALUES ('p5', 'a2', '/srv/app', 'rh_000000000001')").run()
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it("migrates legacy projects table with column UNIQUE(root) and no host_id", () => {
    const legacyPath = path.join(temp, "legacy.db");
    const legacy = new DatabaseSync(legacyPath);
    legacy.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, root TEXT NOT NULL UNIQUE, preferences TEXT NOT NULL DEFAULT '{}');`);
    legacy.prepare("INSERT INTO projects (id, name, root) VALUES ('lp1', '旧项目', 'D:\\old')").run();
    legacy.close();

    const migrated = openDaemonDatabase(legacyPath);
    try {
      const row = migrated.prepare("SELECT id, name, root, host_id FROM projects WHERE id = 'lp1'").get() as {
        id: string;
        name: string;
        root: string;
        host_id: string | null;
      };
      expect(row).toEqual({ id: "lp1", name: "旧项目", root: "D:\\old", host_id: null });
      expect(() =>
        migrated.prepare("INSERT INTO projects (id, name, root, host_id) VALUES ('lp2', '重复旧项目', 'D:\\old', NULL)").run()
      ).toThrow();
    } finally {
      migrated.close();
    }
  });

  it("blocks deleting a remote host referenced by projects before touching connection state", async () => {
    const hostId = "rh_0000000000aa";
    const db = openDb();
    try {
      seedRemoteHost(db, hostId, "生产主机");
      db.prepare("INSERT INTO projects (id, name, root, host_id) VALUES ('rp1', 'srv', '/home/u/srv', ?)").run(hostId);
    } finally {
      db.close();
    }

    const res = await fetch(`${daemon.baseUrl}/api/v1/remote-hosts/${hostId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${daemon.sshDesktop.control}` },
    });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error?: string };
    expect(json.error).toContain("仍有 1 个远程项目");

    const db2 = openDb();
    try {
      expect(db2.prepare("SELECT id FROM remote_hosts WHERE id = ?").get(hostId)).toBeTruthy();
    } finally {
      db2.close();
    }
  });

  it("requires desktop capability token for remote project registration and remote channel files", async () => {
    const hostId = "rh_0000000000bb";
    const bot = daemon.botRegistry.createBot({
      id: "m2_bot",
      name: "远程测试Bot",
      avatar: "",
      role: "测试",
      persona: "简洁",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: temp,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
      enabled: true,
    });
    const db = openDb();
    try {
      seedRemoteHost(db, hostId, "开发机");
      db.prepare("INSERT INTO projects (id, name, root, host_id) VALUES ('rp2', 'app', '/home/u/app', ?)").run(hostId);
    } finally {
      db.close();
    }

    // Creating a remote project without desktop token -> 403
    const addRes = await fetch(`${daemon.baseUrl}/api/v1/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hostId, root: "/home/u/app2" }),
    });
    expect(addRes.status).toBe(403);

    // Group and DM sessions can both bind remote projects and inherit hostId
    const group = daemon.collabEngine.createChannel({
      type: "group",
      name: "远程项目群",
      projectId: "rp2",
      masterBotId: bot.id,
      memberBotIds: [bot.id],
    });
    expect(group.hostId).toBe(hostId);
    const dm = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "mock", projectId: "rp2" });
    expect(dm.hostId).toBe(hostId);
    expect(dm.workspaceRoot).toBe("/home/u/app");

    // Creating a remote project Bot session via HTTP without desktop token -> 403
    expect(
      (
        await fetch(`${daemon.baseUrl}/api/v1/bots/${bot.id}/sessions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ runtimeType: "claude-sdk", projectId: "rp2" }),
        })
      ).status
    ).toBe(403);

    // The project tree and remote files still require a desktop token.
    expect((await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/files`)).status).toBe(403);
    const file = `${daemon.baseUrl}/api/v1/channels/${group.id}/file`;
    const raw = `${file}/raw?path=`;
    expect((await fetch(`${file}?path=README.md&scope=workspace`)).status).toBe(403);
    const localScaffold = await fetch(`${file}?path=README.md`);
    expect(localScaffold.status).toBe(200);
    expect(await localScaffold.json()).toMatchObject({ readonly: true, content: expect.stringContaining(group.name) });
    const scaffoldRaw = await fetch(raw + "README.md");
    expect(scaffoldRaw.status).toBe(200);
    const preview = await fetch(`${daemon.previewBaseUrl}/preview/channels/${group.id}/channel/README.md`);
    expect(preview.status).toBe(200);
    expect(await preview.text()).toBe(await scaffoldRaw.text());
    const denied = await fetch(`${raw}project.pdf`);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: "server.remoteFilesReadDesktopOnly" });

    const bytes = Buffer.from("fixture contents");
    const sftp = {
      realpath: (target: string, cb: (error: null, path: string) => void) => cb(null, target),
      stat: (target: string, cb: (error: null, info: { size: number; mode: number; mtime: number }) => void) =>
        cb(null, { size: target.endsWith("/large.pdf") ? 51 * 1024 * 1024 : bytes.length, mode: 0o100644, mtime: 0 }),
      readFile: (target: string, cb: (error: Error | null, content?: Buffer) => void) => {
        if (target.endsWith("/denied.pdf")) return cb(new Error("SFTP fixture permission denied"));
        cb(null, target.endsWith("/empty.pdf") ? Buffer.alloc(0) : bytes);
      },
    } as unknown as SFTPWrapper;
    const withSftp = vi.spyOn(SshGateway.prototype, "withSftp").mockImplementation((_id, run) => run(sftp));
    try {
      const headers = { Authorization: `Bearer ${daemon.sshDesktop.control}`, Origin: "null" };
      const metadata = await fetch(`${file}?path=project.pdf&scope=workspace`, { headers });
      expect(metadata.status).toBe(200);
      expect(await metadata.json()).toMatchObject({ hostId, documentFormat: "pdf", rawUrl: expect.stringContaining("/file/raw?") });
      for (const [name, mime] of [["project.pdf", "application/pdf"], ["texture.ktx2", "application/octet-stream"]]) {
        const response = await fetch(raw + name, { headers });
        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toBe(mime);
        expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
        expect(await response.text()).toBe(bytes.toString());
      }
      const empty = await fetch(raw + "empty.pdf", { headers });
      expect(empty.headers.get("Content-Length")).toBe("0");
      expect(await empty.text()).toBe("");
      for (const locale of ["zh-CN", "en-US"] as const) {
        const localizedHeaders = { ...headers, "X-HaoAgent-Locale": locale };
        const deniedRead = await fetch(raw + "denied.pdf", { headers: localizedHeaders });
        expect(deniedRead.status).toBe(400);
        expect(await deniedRead.json()).toMatchObject({
          code: "server.remotePreviewReadFailed",
          error: expect.stringContaining(locale === "zh-CN" ? "无法读取远程文件" : "Unable to read the remote file"),
        });
        const large = await fetch(`${file}?path=large.pdf`, { headers: localizedHeaders });
        expect(large.status).toBe(413);
        expect(await large.json()).toMatchObject({ code: "server.fileTooLargePreview" });
      }
      const uploaded = await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ files: [{ name: "attached.pdf", dataBase64: Buffer.from("local attachment").toString("base64") }] }),
      });
      expect(uploaded.status).toBe(201);
      const { attachments: [attachment] } = await uploaded.json();
      expect(attachment.path).toBe("workspace/uploads/attached.pdf");
      const localFile = await fetch(`${file}?path=${encodeURIComponent(attachment.path)}&scope=group`);
      expect(localFile.status).toBe(200);
      const localMetadata = await localFile.json();
      expect(localMetadata).toMatchObject({ readonly: true, documentFormat: "pdf", rawUrl: expect.stringContaining("scope=group") });
      const localRaw = await fetch(daemon.baseUrl + localMetadata.rawUrl);
      expect(await localRaw.text()).toBe("local attachment");
      expect((await fetch(raw + "SOUL.md&scope=group")).status).toBe(403);
    } finally {
      withSftp.mockRestore();
    }
  });

  it("validates remote project paths and builds lazy remote file trees", async () => {
    expect(remoteProjectRoot("/home/u/app/")).toBe("/home/u/app");
    expect(() => remoteProjectRoot("/")).toThrow();
    expect(() => remoteProjectRoot("C:\\repo")).toThrow();
    expect(resolveSafeRemotePath("/home/u/app", "src/index.ts")).toBe("/home/u/app/src/index.ts");
    expect(resolveSafeRemotePath("/home/u/app", "../etc/passwd")).toBeNull();
    expect(resolveSafeRemotePath("/home/u/app", "src\\index.ts")).toBeNull();

    const fakeFs: WorkspaceFs = {
      kind: "remote",
      async readdir() {
        return [
          { name: ".git", isDirectory: true, isSymbolicLink: false },
          { name: "src", isDirectory: true, isSymbolicLink: false },
          { name: "README.md", isDirectory: false, isSymbolicLink: false },
        ];
      },
      async stat() {
        return { isDirectory: false, isFile: true, isSymbolicLink: false, size: 10, mtimeMs: 0 };
      },
      async lstat() {
        return { isDirectory: false, isFile: true, isSymbolicLink: false, size: 10, mtimeMs: 0 };
      },
      async realpath(p) {
        return p;
      },
      async readFile() {
        return Buffer.from("hello");
      },
    };
    const tree = await buildRemoteFileTree(fakeFs, "/home/u/app");
    expect(tree).toEqual([
      { name: "src", path: "src", type: "dir", lazy: true },
      { name: "README.md", path: "README.md", type: "file" },
    ]);
  });
});
