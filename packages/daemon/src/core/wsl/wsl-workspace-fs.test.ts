import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  buildWslFsWorkerBootstrapScript,
  parsePosixStatLine,
  WslWorkspaceFsManager,
  type WslSpawnProcessLike,
} from "./wsl-workspace-fs.js";

function createFakeWorkerProcess(
  handler: (req: { id: number; op: string; [k: string]: unknown }) => { ok: boolean; result?: unknown; error?: string }
): WslSpawnProcessLike {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let buf = "";
  stdin.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const req = JSON.parse(line);
      const reply = handler(req);
      stdout.write(JSON.stringify({ id: req.id, ...reply }) + "\n");
    }
  });
  return Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    kill: vi.fn(() => {
      emitter.emit("close", 0);
      return true;
    }),
  });
}

describe("wsl-workspace-fs", () => {
  it("builds a bootstrap script that tries python3, node, then emits fallback sentinel and preserves mode", () => {
    const script = buildWslFsWorkerBootstrapScript();
    expect(script).toContain("command -v python3");
    expect(script).toContain("command -v node");
    expect(script).toContain("HAOAGENT_NO_WORKER_RUNTIME");
    expect(script).toContain("os.chmod(tmp, existing_mode)");
    expect(script).toContain("fs.chmodSync(tmp, st.mode");
  });

  it("parses POSIX stat output lines", () => {
    expect(parsePosixStatLine("directory\t4096\t1700000000")).toEqual({
      isDirectory: true,
      isFile: false,
      isSymbolicLink: false,
      size: 4096,
      mtimeMs: 1700000000 * 1000,
    });
    expect(parsePosixStatLine("regular file\t128\t1700000001")).toEqual({
      isDirectory: false,
      isFile: true,
      isSymbolicLink: false,
      size: 128,
      mtimeMs: 1700000001 * 1000,
    });
    expect(parsePosixStatLine("symbolic link\t12\t1700000002")).toEqual({
      isDirectory: false,
      isFile: false,
      isSymbolicLink: true,
      size: 12,
      mtimeMs: 1700000002 * 1000,
    });
  });

  it("reuses a single long-lived worker per distro for CRUD ops", async () => {
    const spawnFn = vi.fn(() =>
      createFakeWorkerProcess((req) => {
        if (req.op === "readdir") {
          return { ok: true, result: [{ name: "src", isDirectory: true, isSymbolicLink: false }] };
        }
        if (req.op === "realpath") {
          return { ok: true, result: "/home/demo" };
        }
        if (req.op === "readFile") {
          return { ok: true, result: Buffer.from("hello wsl", "utf8").toString("base64") };
        }
        if (req.op === "writeFile") {
          expect(Buffer.from(String(req.data), "base64").toString("utf8")).toBe("updated");
          return { ok: true, result: true };
        }
        if (req.op === "stat") {
          return { ok: true, result: { isDirectory: true, isFile: false, isSymbolicLink: false, size: 4096, mtimeMs: 1 } };
        }
        return { ok: true, result: true };
      })
    );

    const manager = new WslWorkspaceFsManager({
      resolveExecutable: () => "C:\\Windows\\System32\\wsl.exe",
      spawnFn,
    });
    const fs = manager.getWorkspaceFs("Ubuntu");
    expect(fs.kind).toBe("remote");
    expect(await fs.realpath(".")).toBe("/home/demo");
    expect(await fs.readdir("/home/demo/app")).toEqual([{ name: "src", isDirectory: true, isSymbolicLink: false }]);
    expect((await fs.readFile("/home/demo/app/a.txt")).toString("utf8")).toBe("hello wsl");
    await fs.writeFile("/home/demo/app/a.txt", "updated");
    await fs.mkdir("/home/demo/app/new");
    await fs.rename("/home/demo/app/a.txt", "/home/demo/app/b.txt");
    await fs.unlink("/home/demo/app/b.txt");
    await fs.rmdir("/home/demo/app/new");
    expect(spawnFn).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it("falls back to POSIX coreutils when worker reports HAOAGENT_NO_WORKER_RUNTIME", async () => {
    let call = 0;
    const spawnFn = vi.fn((_file, args) => {
      call++;
      const emitter = new EventEmitter();
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const proc: WslSpawnProcessLike = Object.assign(emitter, {
        stdin,
        stdout,
        stderr,
        kill: vi.fn(() => true),
      });
      if (call === 1) {
        queueMicrotask(() => {
          stdout.write("HAOAGENT_NO_WORKER_RUNTIME\n");
          emitter.emit("close", 127);
        });
      } else {
        const script = args[args.length - 1] ?? "";
        queueMicrotask(() => {
          if (script.includes("realpath")) stdout.write("/root\n");
          else if (script.includes("stat -L")) stdout.write("directory\t4096\t1700000000\n");
          else if (script.includes("cat --")) stdout.write("posix-data");
          emitter.emit("close", 0);
        });
      }
      return proc;
    });

    const manager = new WslWorkspaceFsManager({
      resolveExecutable: () => "C:\\Windows\\System32\\wsl.exe",
      spawnFn,
    });
    const fs = manager.getWorkspaceFs("Alpine");
    expect(await fs.realpath(".")).toBe("/root");
    expect((await fs.stat("/root")).isDirectory).toBe(true);
    expect((await fs.readFile("/root/a.txt")).toString("utf8")).toBe("posix-data");
    expect(spawnFn).toHaveBeenCalledTimes(4);
    manager.dispose();
  });

  it("rejects invalid distro names", () => {
    const manager = new WslWorkspaceFsManager({ resolveExecutable: () => "wsl.exe" });
    expect(() => manager.getWorkspaceFs("../evil")).toThrow();
    manager.dispose();
  });
});
