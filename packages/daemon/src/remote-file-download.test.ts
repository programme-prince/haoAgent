import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SFTPWrapper } from "ssh2";
import { openDaemonDatabase } from "./db/schema.js";
import { isValidDownloadFilename } from "./server.js";
import { startDaemonServer, type DaemonInstance } from "./server.js";
import { SshGateway } from "./core/ssh/ssh-gateway.js";

let temp: string;
let daemon: DaemonInstance;

const HOST_ID = "rh_dl00000001";

function seedRemoteProject(): void {
  const db = openDaemonDatabase(path.join(temp, "haoagent.db"));
  try {
    db.prepare(
      `INSERT INTO remote_hosts (id, label, host, port, username, auth_method, source, created_at, updated_at)
       VALUES (?, '下载测试主机', '127.0.0.1', 22, 'ubuntu', 'password', 'manual', '2026-01-01', '2026-01-01')`
    ).run(HOST_ID);
    db.prepare("INSERT INTO projects (id, name, root, host_id) VALUES ('rp_dl', 'app', '/srv/app', ?)").run(HOST_ID);
  } finally {
    db.close();
  }
}

describe("remote file streaming download", () => {
  beforeEach(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-remote-dl-"));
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

  it("validates download filenames strictly", () => {
    expect(isValidDownloadFilename("report.pdf")).toBe(true);
    expect(isValidDownloadFilename("数据-文件 名.tar.gz")).toBe(true);
    expect(isValidDownloadFilename("")).toBe(false);
    expect(isValidDownloadFilename(".")).toBe(false);
    expect(isValidDownloadFilename("..")).toBe(false);
    expect(isValidDownloadFilename("a/b")).toBe(false);
    expect(isValidDownloadFilename("a\\b")).toBe(false);
    expect(isValidDownloadFilename("a:b")).toBe(false);
    expect(isValidDownloadFilename("con")).toBe(false);
    expect(isValidDownloadFilename("CON.txt")).toBe(false);
    expect(isValidDownloadFilename("nul ")).toBe(false);
    expect(isValidDownloadFilename("a\u0000b")).toBe(false);
    expect(isValidDownloadFilename("a\u2028b")).toBe(false);
    expect(isValidDownloadFilename("x".repeat(201))).toBe(false);
  });

  it("requires the desktop capability token and a remote host binding", async () => {
    seedRemoteProject();
    const bot = daemon.botRegistry.createBot({
      id: "dl_bot",
      name: "下载测试Bot",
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
    // A local (non-remote) channel: download is rejected even with a token.
    const localChannel = daemon.collabEngine.createChannel({
      type: "group",
      name: "本地群",
      masterBotId: bot.id,
      memberBotIds: [bot.id],
    });
    const headers = { Authorization: `Bearer ${daemon.sshDesktop.control}` };
    const localUrl = `${daemon.baseUrl}/api/v1/channels/${localChannel.id}/file/download?path=a.txt`;
    expect((await fetch(localUrl, { headers })).status).toBe(400);

    const remoteChannel = daemon.collabEngine.createChannel({
      type: "group",
      name: "远程群",
      projectId: "rp_dl",
      masterBotId: bot.id,
      memberBotIds: [bot.id],
    });
    const url = `${daemon.baseUrl}/api/v1/channels/${remoteChannel.id}/file/download?path=notes.txt`;
    // Remote channel without a desktop token -> 403.
    expect((await fetch(url)).status).toBe(403);
  });

  it("streams the remote file with attachment headers and rejects traversal and symlinks", async () => {
    seedRemoteProject();
    const hostId = HOST_ID;
    const bytes = Buffer.from("line-1\nline-2\n");
    const largeBytes = Buffer.alloc(64 * 1024, 7);
    const sftp = {
      realpath: (target: string, cb: (error: null, path: string) => void) => cb(null, target),
      lstat: (target: string, cb: (error: Error | null, info?: { size: number; mode: number; mtime: number }) => void) => {
        const mode = target.endsWith("/link.txt") ? 0o120777 : 0o100644;
        const size = target.endsWith("/big.bin") ? largeBytes.length : bytes.length;
        if (target.endsWith("/missing.txt")) return cb(new Error("SFTP fixture no such file"));
        cb(null, { size, mode, mtime: 0 });
      },
      stat: (target: string, cb: (error: null, info: { size: number; mode: number; mtime: number }) => void) =>
        cb(null, { size: bytes.length, mode: 0o100644, mtime: 0 }),
      createReadStream: (target: string) => {
        const content = target.endsWith("/big.bin") ? largeBytes : bytes;
        return Readable.from(content);
      },
    } as unknown as SFTPWrapper;
    const withSftp = vi.spyOn(SshGateway.prototype, "withSftp").mockImplementation((_id, run) => run(sftp));
    try {
      const bot = daemon.botRegistry.createBot({
        id: "dl_stream_bot",
        name: "流式下载Bot",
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
      // Bind the channel to the remote project seeded above so it carries hostId.
      const channel = daemon.collabEngine.createChannel({
        type: "group",
        name: "远程流群",
        projectId: "rp_dl",
        masterBotId: bot.id,
        memberBotIds: [bot.id],
      });
      const headers = { Authorization: `Bearer ${daemon.sshDesktop.control}` };
      const base = `${daemon.baseUrl}/api/v1/channels/${channel.id}/file/download`;

      // Path traversal is rejected by resolveSafeRemotePath.
      expect((await fetch(`${base}?path=${encodeURIComponent("../escape.txt")}`, { headers })).status).toBe(400);
      // Symlinks are rejected before any bytes move.
      const symlinkRes = await fetch(`${base}?path=link.txt`, { headers });
      expect(symlinkRes.status).toBe(400);
      expect(await symlinkRes.json()).toMatchObject({ error: expect.stringContaining("符号链接") });
      // Upstream read errors surface as localized failures.
      const missingRes = await fetch(`${base}?path=missing.txt`, { headers });
      expect(missingRes.status).toBe(400);

      const ok = await fetch(`${base}?path=notes.txt`, { headers });
      expect(ok.status).toBe(200);
      expect(ok.headers.get("Content-Type")).toBe("application/octet-stream");
      expect(ok.headers.get("Content-Length")).toBe(String(bytes.length));
      expect(ok.headers.get("Content-Disposition")).toContain("attachment");
      expect(ok.headers.get("Content-Disposition")).toContain("notes.txt");
      expect(Buffer.from(await ok.arrayBuffer()).equals(bytes)).toBe(true);

      const big = await fetch(`${base}?path=big.bin`, { headers });
      expect(big.status).toBe(200);
      const bigBytes = new Uint8Array(await big.arrayBuffer());
      expect(bigBytes.byteLength).toBe(largeBytes.length);
      expect(bigBytes[0]).toBe(7);
      expect(bigBytes[largeBytes.length - 1]).toBe(7);
    } finally {
      withSftp.mockRestore();
    }
  });
});
