import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appendFallbackRuntimePath,
  applyTerminalRuntimeEnv,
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
    expect(mergePathLists("/usr/bin/:/", "/usr/bin:/:/opt/bin", "linux")).toBe("/usr/bin/:/:/opt/bin");
    expect(mergePathLists("C:\\Tools\\;C:\\", "c:\\tools;c:\\;C:\\Node", "win32")).toBe("C:\\Tools\\;C:\\;C:\\Node");
  });

  it("searches caller-supplied extraDirs", () => {
    const extra = path.join(home, "vendor-bin");
    const bin = executable(extra, process.platform === "win32" ? "hao-extra.exe" : "hao-extra");
    expect(locateLocalExecutables("hao-extra", { home, env: { PATH: "" }, extraDirs: [extra] })).toEqual([bin]);
  });

  it("finds Windows Codex standalone and Store relocated dirs with PATH/npm priority", () => {
    const localData = path.join(home, "LocalApp");
    const appData = path.join(home, "Roaming");
    const pathDir = path.join(home, "path-bin");
    const pathBin = executable(pathDir, "codex.exe");
    const npmBin = executable(path.join(appData, "npm"), "codex.cmd");
    const standaloneBin = executable(path.join(localData, "Programs", "OpenAI", "Codex", "bin"), "codex.exe");
    const relocatedBin = executable(path.join(localData, "OpenAI", "Codex", "bin"), "codex.exe");

    const allEnv = { PATH: pathDir, APPDATA: appData, LOCALAPPDATA: localData, PATHEXT: ".CMD;.EXE" };
    expect(locateLocalExecutables("codex", { platform: "win32", home, env: allEnv })).toEqual([
      pathBin,
      npmBin,
      standaloneBin,
      relocatedBin,
    ]);

    const storeOnlyEnv = { PATH: "", APPDATA: appData, LOCALAPPDATA: localData, PATHEXT: ".CMD;.EXE" };
    rmSync(npmBin);
    rmSync(standaloneBin);
    expect(locateLocalExecutables("codex", { platform: "win32", home, env: storeOnlyEnv })).toEqual([relocatedBin]);
  });

  it("falls back to home/AppData/Local when LOCALAPPDATA is unset on Windows", () => {
    const relocatedBin = executable(path.join(home, "AppData", "Local", "OpenAI", "Codex", "bin"), "codex.exe");
    expect(locateLocalExecutables("codex", { platform: "win32", home, env: { PATH: "", PATHEXT: ".EXE" } })).toEqual([
      relocatedBin,
    ]);
  });

  it("ignores 0-byte WindowsApps App Execution Alias stubs without filtering normal empty files", () => {
    const aliasDir = path.join(home, "Microsoft", "WindowsApps");
    mkdirSync(aliasDir, { recursive: true });
    const stubPath = path.join(aliasDir, "codex.exe");
    writeFileSync(stubPath, "");

    const normalDir = path.join(home, "normal-bin");
    mkdirSync(normalDir, { recursive: true });
    const emptyNormal = path.join(normalDir, "codex.exe");
    writeFileSync(emptyNormal, "");

    const realAlias = path.join(aliasDir, "real-codex.exe");
    writeFileSync(realAlias, "non-empty");

    const env = { PATH: `${aliasDir};${normalDir}`, PATHEXT: ".EXE" };
    expect(locateLocalExecutables("codex", { platform: "win32", home, env })).toEqual([emptyNormal]);
    expect(locateLocalExecutables("real-codex", { platform: "win32", home, env })).toEqual([realAlias]);
  });

  it.skipIf(process.platform === "win32")("does not search Windows Codex dirs or filter WindowsApps stubs on non-Windows", () => {
    const localData = path.join(home, "LocalApp");
    executable(path.join(localData, "Programs", "OpenAI", "Codex", "bin"), "codex");
    executable(path.join(localData, "OpenAI", "Codex", "bin"), "codex");
    expect(locateLocalExecutables("codex", { platform: "linux", home, env: { PATH: "", LOCALAPPDATA: localData } })).toEqual([]);

    const aliasDir = path.join(home, "Microsoft", "WindowsApps");
    const emptyStub = executable(aliasDir, "codex");
    writeFileSync(emptyStub, "", { mode: 0o755 });
    expect(locateLocalExecutables("codex", { platform: "linux", home, env: { PATH: aliasDir } })).toEqual([emptyStub]);
  });

  it("orders runtime fallbacks strictly: system PATH > managed npm CLI > bundled node-runtime", () => {
    const win = process.platform === "win32";
    const sysDir = path.join(home, "sys-bin");
    const managedPrefix = path.join(home, "managed-npm");
    const managedBin = win ? managedPrefix : path.join(managedPrefix, "bin");
    const bundledRoot = path.join(home, "bundled-node");
    const bundledBin = win ? bundledRoot : path.join(bundledRoot, "bin");
    const name = win ? "hao-order.exe" : "hao-order";
    const sysBin = executable(sysDir, name);
    const managedExe = executable(managedBin, name);
    const bundledExe = executable(bundledBin, name);

    const env = {
      PATH: sysDir,
      PATHEXT: ".EXE",
      HAOAGENT_RUNTIME_NPM_DIR: managedPrefix,
      HAOAGENT_BUNDLED_NODE_DIR: bundledRoot,
    };
    expect(locateLocalExecutables("hao-order", { home, env })).toEqual([sysBin, managedExe, bundledExe]);

    const appended = appendFallbackRuntimePath(
      win ? { Path: sysDir } : { PATH: sysDir },
      {
        home,
        bundledNodeDir: bundledRoot,
        managedNpmPrefix: managedPrefix,
        requireExisting: true,
      },
    );
    const pathKey = win ? "Path" : "PATH";
    expect(appended[pathKey]).toBe([sysDir, managedBin, bundledBin].join(win ? ";" : ":"));
  });

  it("sets NPM_CONFIG_PREFIX in terminal env only when system node/npm is missing or falls inside bundled dir", () => {
    const win = process.platform === "win32";
    const bundledRoot = path.join(home, "bundled-node");
    const bundledBin = win ? bundledRoot : path.join(bundledRoot, "bin");
    const managedPrefix = path.join(home, "managed-npm");
    const managedBin = win ? managedPrefix : path.join(managedPrefix, "bin");
    const sysDir = path.join(home, "system-bin");
    executable(bundledBin, win ? "node.exe" : "node");
    executable(bundledBin, win ? "npm.cmd" : "npm");
    executable(managedBin, win ? "codex.cmd" : "codex");

    // 1. Empty PATH -> sets NPM_CONFIG_PREFIX and appends managed + bundled at tail
    const emptyEnv = applyTerminalRuntimeEnv(
      { PATH: "", ...(win ? { PATHEXT: ".EXE;.CMD" } : {}) },
      { home, bundledNodeDir: bundledRoot, managedNpmPrefix: managedPrefix },
    );
    expect(emptyEnv.NPM_CONFIG_PREFIX).toBe(managedPrefix);
    expect(emptyEnv.PATH).toBe([managedBin, bundledBin].join(win ? ";" : ":"));

    // 2. PATH points only to bundled node -> still treated as no system node, sets NPM_CONFIG_PREFIX
    const bundledOnlyEnv = applyTerminalRuntimeEnv(
      { PATH: bundledBin, ...(win ? { PATHEXT: ".EXE;.CMD" } : {}) },
      { home, bundledNodeDir: bundledRoot, managedNpmPrefix: managedPrefix },
    );
    expect(bundledOnlyEnv.NPM_CONFIG_PREFIX).toBe(managedPrefix);

    // 3. Explicit NPM_CONFIG_PREFIX / npm_config_prefix is preserved
    const explicitEnv = applyTerminalRuntimeEnv(
      { PATH: "", npm_config_prefix: path.join(home, "user-prefix") },
      { home, bundledNodeDir: bundledRoot, managedNpmPrefix: managedPrefix },
    );
    expect(explicitEnv.NPM_CONFIG_PREFIX).toBeUndefined();
    expect(explicitEnv.npm_config_prefix).toBe(path.join(home, "user-prefix"));

    // 3b. Whitespace-only NPM_CONFIG_PREFIX does not block managed fallback
    const whitespacePrefixEnv = applyTerminalRuntimeEnv(
      { PATH: "", NPM_CONFIG_PREFIX: "   ", ...(win ? { PATHEXT: ".EXE;.CMD" } : {}) },
      { home, bundledNodeDir: bundledRoot, managedNpmPrefix: managedPrefix },
    );
    expect(whitespacePrefixEnv.NPM_CONFIG_PREFIX).toBe(managedPrefix);

    // 4. Both system node and npm present outside bundled dir -> does not set NPM_CONFIG_PREFIX
    executable(sysDir, win ? "node.exe" : "node");
    executable(sysDir, win ? "npm.cmd" : "npm");
    const systemEnv = applyTerminalRuntimeEnv(
      { PATH: sysDir, ...(win ? { PATHEXT: ".EXE;.CMD" } : {}) },
      { home, bundledNodeDir: bundledRoot, managedNpmPrefix: managedPrefix },
    );
    expect(systemEnv.NPM_CONFIG_PREFIX).toBeUndefined();
    expect(systemEnv.PATH).toBe([sysDir, managedBin, bundledBin].join(win ? ";" : ":"));
  });

  it("includes managed npm bin in terminal PATH even when the directory does not exist yet", () => {
    const win = process.platform === "win32";
    const bundledRoot = path.join(home, "bundled-only");
    const bundledBin = win ? bundledRoot : path.join(bundledRoot, "bin");
    const missingManagedPrefix = path.join(home, "never-created-runtime", "npm");
    const missingManagedBin = win ? missingManagedPrefix : path.join(missingManagedPrefix, "bin");
    const sysDir = path.join(home, "sys-only");
    executable(bundledBin, win ? "node.exe" : "node");
    executable(bundledBin, win ? "npm.cmd" : "npm");

    // appendFallbackRuntimePath keeps its default requireExisting: true behavior.
    const defaultAppended = appendFallbackRuntimePath(
      { PATH: sysDir },
      { home, bundledNodeDir: bundledRoot, managedNpmPrefix: missingManagedPrefix },
    );
    expect(defaultAppended.PATH).toBe([sysDir, bundledBin].join(win ? ";" : ":"));

    // applyTerminalRuntimeEnv keeps the managed npm bin directory before bundled node.
    const terminalEnv = applyTerminalRuntimeEnv(
      { PATH: sysDir, ...(win ? { PATHEXT: ".EXE;.CMD" } : {}) },
      { home, bundledNodeDir: bundledRoot, managedNpmPrefix: missingManagedPrefix },
    );
    expect(terminalEnv.NPM_CONFIG_PREFIX).toBe(missingManagedPrefix);
    expect(terminalEnv.PATH).toBe([sysDir, missingManagedBin, bundledBin].join(win ? ";" : ":"));
  });
});
