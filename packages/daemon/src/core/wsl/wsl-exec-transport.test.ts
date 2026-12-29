import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  buildWslProbeScript,
  buildWslSpawnCommand,
  createWslProcessTransport,
  filterWslWindowsPaths,
  probeWslRuntimes,
} from "./wsl-exec-transport.js";

describe("wsl-exec-transport", () => {
  it("filters Windows /mnt/* and custom automount root entries from PATH", () => {
    const raw = "/usr/local/bin:/home/u/.local/bin:/mnt/c/Windows/System32:/mnt/c/Users/u/AppData/Roaming/npm:/usr/bin:/mnt/d/tools";
    expect(filterWslWindowsPaths(raw)).toBe("/usr/local/bin:/home/u/.local/bin:/usr/bin");

    const custom = "/c/Windows:/c/npm:/usr/bin:/home/u/.cargo/bin:/mnt/c/foo";
    expect(filterWslWindowsPaths(custom, "/")).toBe("/usr/bin:/home/u/.cargo/bin");
  });

  it("builds a sanitized WSL spawn command that strips Windows env and rejects /mnt/* binaries", () => {
    const cmd = buildWslSpawnCommand({
      command: "claude",
      args: ["--version"],
      cwd: "/home/demo/app",
      env: {
        APPDATA: "C:\\Users\\demo\\AppData\\Roaming",
        PATH: "/mnt/c/Windows",
        FOO_DIR: "C:\\foo\\bar",
        CUSTOM_FLAG: "ok",
      },
    });
    expect(cmd).toContain("CUSTOM_FLAG='ok'");
    expect(cmd).not.toContain("APPDATA=");
    expect(cmd).not.toContain("FOO_DIR=");
    expect(cmd).toContain('"/mnt/"[a-zA-Z]');
    expect(cmd).toContain("cd -- '/home/demo/app' && exec");

    expect(() =>
      buildWslSpawnCommand({ command: "/mnt/c/Users/demo/AppData/Roaming/npm/codex", args: [], cwd: "/home/demo" })
    ).toThrow();
    expect(() =>
      buildWslSpawnCommand({ command: "C:\\Windows\\System32\\cmd.exe", args: [], cwd: "/home/demo" })
    ).toThrow();
    expect(() =>
      buildWslSpawnCommand({
        command: "claude",
        args: [],
        cwd: "/home/demo",
        env: { ANTHROPIC_MODEL: "group/default" },
      })
    ).toThrow();
  });

  it("strips Windows interop PATHs inside buildWslProbeScript", () => {
    const script = buildWslProbeScript({
      path: "/home/u/.nvm/bin:/mnt/c/Users/u/AppData/Roaming/npm",
      env: {},
    });
    expect(script).toContain('"/mnt/"[a-zA-Z]');
    expect(script).toContain("set -f");
    expect(script).not.toContain("do; ");
    expect(script).not.toContain('case "$_hao_p" in;');
    expect(script).toContain("/home/u/.nvm/bin");
    expect(script).not.toContain("/mnt/c/Users/u/AppData/Roaming/npm");
  });

  it("spawns via ProcessTransport with kind='wsl' and passes stdout/exit", async () => {
    const fakeChild = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true),
    });
    const spawnFn = vi.fn(() => fakeChild as never);
    const transport = createWslProcessTransport("Ubuntu", "rh_0123456789ab", {
      resolveExecutable: () => "C:\\Windows\\System32\\wsl.exe",
      spawnFn,
    });
    expect(transport.kind).toBe("wsl");
    expect(transport.hostId).toBe("rh_0123456789ab");

    const proc = transport.spawn({ command: "echo", args: ["hi"], cwd: "/home/demo" });
    let out = "";
    proc.stdout.on("data", (c: Buffer) => { out += c.toString("utf8"); });
    const exitCode = await new Promise<number | null>((resolve) => {
      proc.once("close", (code) => resolve(code));
      queueMicrotask(() => {
        fakeChild.stdout.write("hi\n");
        fakeChild.emit("exit", 0, null);
        fakeChild.emit("close", 0, null);
      });
    });
    expect(out).toBe("hi\n");
    expect(exitCode).toBe(0);
    expect(spawnFn).toHaveBeenCalledWith(
      "C:\\Windows\\System32\\wsl.exe",
      expect.arrayContaining(["-d", "Ubuntu", "--cd", "/home/demo", "--exec", "sh", "-lc"]),
      expect.objectContaining({ windowsHide: true, shell: false })
    );
  });

  it("removes abort signal listeners when process finishes", async () => {
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    const fakeChild = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true),
    });
    const transport = createWslProcessTransport("Ubuntu", "rh_0123456789ab", {
      resolveExecutable: () => "wsl.exe",
      spawnFn: () => fakeChild as never,
    });
    const proc = transport.spawn({ command: "echo", args: ["ok"], cwd: "/home/demo", signal: controller.signal });
    await new Promise<void>((resolve) => {
      proc.once("close", () => resolve());
      queueMicrotask(() => {
        fakeChild.emit("exit", 0, null);
        fakeChild.emit("close", 0, null);
      });
    });
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("parses probed WSL runtimes using shared parseRemoteProbeOutput", async () => {
    const spawnFn = vi.fn(() => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn(() => true),
      });
      queueMicrotask(() => {
        child.stdout.write([
          "PLATFORM=Linux",
          "BIN=claude\t/home/demo/.local/bin/claude\t1.0.2",
          "BIN=git\t/usr/bin/git\t",
          "BIN=tmux\t/usr/bin/tmux\t",
        ].join("\n") + "\n");
        child.emit("close", 0);
      });
      return child as never;
    });
    const probe = await probeWslRuntimes("Ubuntu", {
      resolveExecutable: () => "wsl.exe",
      mountRoot: "/mnt/",
      spawnFn,
    });
    expect(probe.capabilities.platform).toBe("linux");
    expect(probe.capabilities.hasGit).toBe(true);
    expect(probe.capabilities.hasTmux).toBe(true);
    expect(probe.runtimes.find((r) => r.type === "claude-sdk")?.available).toBe(true);
  });
});
