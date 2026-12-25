import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  locateLocalExecutables,
  mergePathLists,
  parseLoginShellPathOutput,
} from "./local-executable.js";

describe("local CLI discovery", () => {
  let home: string;
  beforeEach(() => { home = mkdtempSync(path.join(os.tmpdir(), "hao-cli-discovery-")); });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  function executable(dir: string, name: string, mode = 0o755) {
    mkdirSync(dir, { recursive: true });
    const filename = path.join(dir, name);
    writeFileSync(filename, "fixture", { mode });
    return filename;
  }

  it("finds Windows npm and pnpm entries without where.exe or a populated PATH", () => {
    const appData = path.join(home, "Roaming 中文");
    const pnpmHome = path.join(home, "custom pnpm");
    const npmShim = executable(path.join(appData, "npm"), "hao-cli-fixture.cmd");
    const pnpmShim = executable(pnpmHome, "hao-cli-fixture.exe");
    const env = { Path: "", AppData: appData, PNPM_HOME: pnpmHome, PathExt: ".CMD;.EXE" };
    expect(locateLocalExecutables("hao-cli-fixture", { platform: "win32", home, env })).toEqual([pnpmShim, npmShim]);
    expect(locateLocalExecutables(npmShim, { platform: "win32", home, env })).toEqual([npmShim]);
  });

  it("honors Windows PATH order and PATHEXT without returning repeated paths", () => {
    const first = path.join(home, "first");
    const second = path.join(home, "second");
    const cmd = executable(first, "hao-cli-fixture.cmd");
    const exe = executable(first, "hao-cli-fixture.exe");
    const other = executable(second, "hao-cli-fixture.exe");
    const env = { Path: `"${first}";${first};${second}`, PATHEXT: ".CMD;.EXE" };
    expect(locateLocalExecutables("hao-cli-fixture", { platform: "win32", home, env })).toEqual([cmd, exe, other]);
  });

  it("finds Unix npm prefix and home fallbacks without a which command", () => {
    const prefix = path.join(home, "custom npm prefix");
    const custom = executable(path.join(prefix, "bin"), "hao-cli-fixture");
    const fallback = executable(path.join(home, ".npm-global", "bin"), "hao-cli-fixture");
    const env = { PATH: "", npm_config_prefix: prefix };
    expect(locateLocalExecutables("hao-cli-fixture", { platform: "darwin", home, env })).toEqual([custom, fallback]);
    expect(locateLocalExecutables("./missing/hao-cli-fixture", { platform: "linux", home, env })).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("skips non-executable Unix files and empty PATH entries", () => {
    const dir = path.join(home, "path");
    executable(dir, "hao-cli-fixture", 0o644);
    executable(home, "hao-cli-fixture");
    expect(locateLocalExecutables("hao-cli-fixture", { cwd: home, home, env: { PATH: `:${dir}` } })).toEqual([]);
  });

  it("parses login shell PATH output and merges unique entries", () => {
    const raw = "\x1b[32mwelcome\x1b[0m\n__HAOAGENT_PATH_BEGIN__/opt/homebrew/bin:/usr/local/bin__HAOAGENT_PATH_END__\n";
    const parsed = parseLoginShellPathOutput(raw);
    expect(parsed).toBe("/opt/homebrew/bin:/usr/local/bin");
    expect(mergePathLists("/usr/bin:/usr/local/bin", parsed!, "linux")).toBe("/usr/bin:/usr/local/bin:/opt/homebrew/bin");
  });

  it("searches caller-supplied extraDirs", () => {
    const extra = path.join(home, "vendor-bin");
    const bin = executable(extra, process.platform === "win32" ? "hao-extra.exe" : "hao-extra");
    expect(locateLocalExecutables("hao-extra", { home, env: { PATH: "" }, extraDirs: [extra] })).toEqual([bin]);
  });
});
