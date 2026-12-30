import { describe, expect, it, vi, afterEach } from "vitest";
import { SshGateway } from "./core/ssh/ssh-gateway.js";
import {
  quoteRemoteShellPath,
  resolveTerminalDropTargetDir,
  TERMINAL_DROP_MAX_FILE_BYTES,
  uploadFilesToRemoteDir,
} from "./terminal-drop-upload.js";
import type { WorkspaceFs } from "./core/workspace-fs.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startDaemonServer } from "./server.js";

function fakeRemoteFs(initialFiles: Record<string, string> = {}): WorkspaceFs & { files: Map<string, string> } {
  const files = new Map(Object.entries(initialFiles));
  const dirs = new Set(["/", "/home/dev", "/home/dev/proj", "/tmp"]);
  return {
    kind: "remote",
    files,
    async readdir() { return []; },
    async stat(target: string) {
      if (dirs.has(target)) return { isDirectory: true, isFile: false, isSymbolicLink: false, size: 0, mtimeMs: 0 };
      if (files.has(target)) return { isDirectory: false, isFile: true, isSymbolicLink: false, size: files.get(target)!.length, mtimeMs: 0 };
      throw new Error("not found");
    },
    async lstat(target: string) {
      return this.stat(target);
    },
    async realpath(target: string) {
      if (target === ".") return "/home/dev";
      return target;
    },
    async readFile(target: string) {
      const v = files.get(target);
      if (v === undefined) throw new Error("not found");
      return Buffer.from(v);
    },
    async writeFile(target: string, data: Buffer | string) {
      files.set(target, data.toString());
    },
    async mkdir(target: string) { dirs.add(target); },
    async rename() {},
    async unlink(target: string) { files.delete(target); },
    async rmdir() {},
  };
}

describe("SSH terminal drop upload helpers", () => {
  it("quotes POSIX paths safely for bash/zsh/sh including spaces, quotes and Chinese", () => {
    expect(quoteRemoteShellPath("/home/dev/a b.md")).toBe("'/home/dev/a b.md'");
    expect(quoteRemoteShellPath("/tmp/中文 文件'名.txt")).toBe("'/tmp/中文 文件'\\''名.txt'");
    expect(quoteRemoteShellPath("/tmp/$(touch pwn);`id`")).toBe("'/tmp/$(touch pwn);`id`'");
    expect(quoteRemoteShellPath("/tmp/bad\nname")).toBe("");
  });

  it("resolves target dir to requested valid dir or home fallback", async () => {
    const fsImpl = fakeRemoteFs();
    expect(await resolveTerminalDropTargetDir(fsImpl, "/home/dev/proj")).toBe("/home/dev/proj");
    expect(await resolveTerminalDropTargetDir(fsImpl, undefined)).toBe("/home/dev");
    expect(await resolveTerminalDropTargetDir(fsImpl, "")).toBe("/home/dev");
    await expect(resolveTerminalDropTargetDir(fsImpl, "/nonexistent")).rejects.toThrow();
    expect(await resolveTerminalDropTargetDir(fsImpl, "proj")).toBe("/home/dev/proj");
  });

  it("uploads files without overwriting, and enforces workspace containment & size limits", async () => {
    const fsImpl = fakeRemoteFs({ "/home/dev/proj/report.md": "existing" });
    const content = Buffer.from("hello world").toString("base64");
    const res = await uploadFilesToRemoteDir(fsImpl, "/home/dev/proj", [
      { name: "report.md", dataBase64: content },
      { name: "中文 备注.txt", dataBase64: content },
    ]);
    expect(res.paths).toEqual(["/home/dev/proj/report 副本.md", "/home/dev/proj/中文 备注.txt"]);
    expect(fsImpl.files.get("/home/dev/proj/report.md")).toBe("existing");

    await expect(
      uploadFilesToRemoteDir(fsImpl, "/tmp", [{ name: "a.txt", dataBase64: content }], { workspaceRoot: "/home/dev/proj" })
    ).rejects.toThrow(/工作区/);
    await expect(
      uploadFilesToRemoteDir(fsImpl, "/home/dev/proj", [{ name: "../evil", dataBase64: content }])
    ).rejects.toThrow();
    const big = Buffer.alloc(TERMINAL_DROP_MAX_FILE_BYTES + 1).toString("base64");
    await expect(uploadFilesToRemoteDir(fsImpl, "/tmp", [{ name: "big.bin", dataBase64: big }])).rejects.toThrow(/15MB/);
  });

  it("rejects symlink upload directories and removes files written before a later failure", async () => {
    const fsImpl = fakeRemoteFs();
    const originalWrite = fsImpl.writeFile.bind(fsImpl);
    let writes = 0;
    fsImpl.writeFile = async (target, data) => {
      writes++;
      if (writes === 2) throw new Error("disk full");
      await originalWrite(target, data);
    };
    await expect(uploadFilesToRemoteDir(fsImpl, "/home/dev/proj", [
      { name: "one.txt", dataBase64: "MQ==" },
      { name: "two.txt", dataBase64: "Mg==" },
    ])).rejects.toThrow("disk full");
    expect(fsImpl.files.has("/home/dev/proj/one.txt")).toBe(false);

    const symlinkFs = fakeRemoteFs();
    const originalLstat = symlinkFs.lstat.bind(symlinkFs);
    symlinkFs.lstat = async (target) => target === "/tmp" ? {
      isDirectory: true, isFile: false, isSymbolicLink: true, size: 0, mtimeMs: 0,
    } : originalLstat(target);
    await expect(resolveTerminalDropTargetDir(symlinkFs, "/tmp")).rejects.toThrow();
  });
});

describe("POST /api/v1/remote-hosts/:id/upload", () => {
  afterEach(() => vi.restoreAllMocks());

  it("requires desktop capability token and uploads via SFTP workspace fs with validation", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-term-drop-"));
    const fixture = await startDaemonServer({
      dataDir: path.join(temp, "data"),
      dbPath: path.join(temp, "haoagent.db"),
      port: 0,
      seedDefaults: false,
      startAutomationScheduler: false,
      watchMemoryFiles: false,
    });
    try {
      const hostId = "rh_012345abcdef";
      const memFs = fakeRemoteFs();
      vi.spyOn(SshGateway.prototype, "withWorkspaceFs").mockImplementation(async (_id, run) => run(memFs));
      const url = `${fixture.baseUrl}/api/v1/remote-hosts/${hostId}/upload`;
      const payload = { dir: "/tmp", files: [{ name: "测试 a.txt", dataBase64: Buffer.from("hi").toString("base64") }] };

      const denied = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(denied.status).toBe(403);

      const headers = { "Content-Type": "application/json", Authorization: `Bearer ${fixture.sshDesktop.control}` };
      const ok = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload) });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ dir: "/tmp", paths: ["/tmp/测试 a.txt"] });

      const medium = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          dir: "/tmp",
          files: [{ name: "medium.bin", dataBase64: Buffer.alloc(5 * 1024 * 1024).toString("base64") }],
        }),
      });
      expect(medium.status).toBe(200);

      // Over-limit size rejected before any partial write.
      const countBefore = memFs.files.size;
      const tooBig = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          dir: "/tmp",
          files: [{ name: "big.bin", dataBase64: Buffer.alloc(TERMINAL_DROP_MAX_FILE_BYTES + 1).toString("base64") }],
        }),
      });
      expect(tooBig.status).toBe(400);
      expect(memFs.files.size).toBe(countBefore);
    } finally {
      await fixture.close();
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
