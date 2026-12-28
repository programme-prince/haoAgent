import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSystemConfig, replaceSystemConfig } from "./ai-account-system-write.js";

describe("atomic system configuration replacement", () => {
  let dir: string;
  let file: string;
  let backups: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-ai-write-"));
    file = path.join(dir, "settings.json");
    backups = path.join(dir, "backups");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const replace = (file: string, backups: string) => ({
    file, original: readSystemConfig(file), next: '{"changed":true}', backupRoot: backups,
    backupSubdir: ".claude", now: Date.now(),
  });

  it("stages privately and rechecks the original after backing it up", () => {
    fs.writeFileSync(file, '{"original":true}');
    const inputs = replace(file, backups);
    const fsync = fs.fsyncSync;
    let commits = 0;
    vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      fsync(fd);
      if (++commits === 2) fs.writeFileSync(file, '{"external":true}');
    });
    expect(() => replaceSystemConfig(inputs)).toThrow(expect.objectContaining({ code: "core.aiSystemConfigChanged" }));
    expect(fs.readFileSync(file, "utf8")).toBe('{"external":true}');
    expect(fs.readdirSync(dir).sort()).toEqual(["backups", "settings.json"]);
    const backup = path.join(backups, fs.readdirSync(backups)[0], ".claude", "settings.json");
    expect(fs.readFileSync(backup, "utf8")).toBe('{"original":true}');
    if (process.platform !== "win32") expect(fs.statSync(backup).mode & 0o077).toBe(0);
  });

  it("leaves the original byte-for-byte intact when rename fails", () => {
    const old = Buffer.from('{"original":"secret-in-existing-config"}');
    fs.writeFileSync(file, old);
    vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw new Error("file locked");
    });
    expect(() => replaceSystemConfig(replace(file, backups))).toThrow(
      expect.objectContaining({ code: "core.aiSystemConfigWriteFailed" }),
    );
    expect(fs.readFileSync(file)).toEqual(old);
    expect(fs.readdirSync(dir).sort()).toEqual(["backups", "settings.json"]);
  });

  it("creates a new configuration atomically and records that there was no original", () => {
    const result = replaceSystemConfig(replace(file, backups));
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ changed: true });
    expect(JSON.parse(fs.readFileSync(path.join(backups, result, ".claude", "originally-absent.json"), "utf8")))
      .toEqual({ file: "settings.json" });
  });
});
