import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  discoverCodexInstall,
  isCodexStoreManagedPath,
  resetCodexInstallCache,
} from "./codex-store.js";

describe("codex-store discovery", () => {
  let root: string;
  let home: string;
  let localData: string;
  let programFiles: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "hao-codex-store-"));
    home = path.join(root, "home");
    localData = path.join(root, "LocalAppData");
    programFiles = path.join(root, "ProgramFiles");
    mkdirSync(home, { recursive: true });
    mkdirSync(localData, { recursive: true });
    mkdirSync(programFiles, { recursive: true });
    resetCodexInstallCache();
  });

  afterEach(() => {
    resetCodexInstallCache();
    rmSync(root, { recursive: true, force: true });
  });

  function writeFileFixture(filePath: string, content = "binary", mode = 0o755): string {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, content, { mode });
    return path.resolve(filePath);
  }

  it("returns empty Windows install fields on non-Windows while still honoring executable CODEX_CLI_PATH", () => {
    writeFileFixture(path.join(localData, "OpenAI", "Codex", "bin", "codex.exe"));
    writeFileFixture(path.join(localData, "Programs", "OpenAI", "Codex", "bin", "codex.exe"));
    const customCli = writeFileFixture(path.join(root, "custom-codex"));
    const env = { LOCALAPPDATA: localData, ProgramFiles: programFiles, CODEX_CLI_PATH: customCli };

    const result = discoverCodexInstall({ platform: "linux", home, env });
    expect(result).toEqual({
      envCliPath: customCli,
      storeAppInstalled: false,
      storePackageDirs: [],
      storeDataDirs: [],
    });

    const withoutEnv = discoverCodexInstall({
      platform: "darwin",
      home,
      env: { LOCALAPPDATA: localData, ProgramFiles: programFiles },
    });
    expect(withoutEnv).toEqual({
      storeAppInstalled: false,
      storePackageDirs: [],
      storeDataDirs: [],
    });
  });

  it("discovers standalone CLI, Store relocated CLI, and CODEX_CLI_PATH while ignoring 0-byte WindowsApps stub", () => {
    const standalone = writeFileFixture(path.join(localData, "Programs", "OpenAI", "Codex", "bin", "codex.exe"));
    const relocated = writeFileFixture(path.join(localData, "OpenAI", "Codex", "bin", "codex.exe"));
    const stub = writeFileFixture(path.join(localData, "Microsoft", "WindowsApps", "codex.exe"), "");

    const withStubEnv = discoverCodexInstall({
      platform: "win32",
      home,
      env: { LOCALAPPDATA: localData, ProgramFiles: programFiles, CODEX_CLI_PATH: stub },
      skipAppxProbe: true,
    });
    expect(withStubEnv.envCliPath).toBeUndefined();
    expect(withStubEnv.standaloneCliPath).toBe(standalone);
    expect(withStubEnv.storeRelocatedCliPath).toBe(relocated);
    expect(withStubEnv.storeDataDirs).toEqual([path.resolve(localData, "OpenAI", "Codex")]);

    const envCli = writeFileFixture(path.join(root, "override", "codex.exe"));
    const withValidEnv = discoverCodexInstall({
      platform: "win32",
      home,
      env: { LOCALAPPDATA: localData, ProgramFiles: programFiles, CODEX_CLI_PATH: envCli },
      skipAppxProbe: true,
    });
    expect(withValidEnv.envCliPath).toBe(envCli);
  });

  it("falls back to home/AppData/Local when LOCALAPPDATA is missing", () => {
    const relocated = writeFileFixture(path.join(home, "AppData", "Local", "OpenAI", "Codex", "bin", "codex.exe"));
    const result = discoverCodexInstall({
      platform: "win32",
      home,
      env: { ProgramFiles: programFiles },
      skipAppxProbe: true,
    });
    expect(result.storeRelocatedCliPath).toBe(relocated);
  });

  it("detects Store package from WindowsApps alias dir, ProgramFiles WindowsApps, and Packages sandbox dir without invoking PowerShell", () => {
    const pkgFullName = "OpenAI.Codex_99.0.1.0_x64__abc123";
    const pkgFamilyName = "OpenAI.Codex_abc123";
    mkdirSync(path.join(localData, "Microsoft", "WindowsApps", pkgFamilyName), { recursive: true });
    const pfPkgDir = path.join(programFiles, "WindowsApps", pkgFullName);
    mkdirSync(pfPkgDir, { recursive: true });
    const sandboxCache = path.join(localData, "Packages", pkgFamilyName, "LocalCache", "Local", "OpenAI", "Codex");
    const sandboxState = path.join(localData, "Packages", pkgFamilyName, "LocalState");
    mkdirSync(sandboxCache, { recursive: true });
    mkdirSync(sandboxState, { recursive: true });

    const runPowerShell = vi.fn(() => "should-not-be-called");
    const result = discoverCodexInstall({
      platform: "win32",
      home,
      env: { LOCALAPPDATA: localData, ProgramFiles: programFiles },
      runPowerShell,
    });

    expect(result.storeAppInstalled).toBe(true);
    expect(result.storePackageDirs).toEqual([path.resolve(pfPkgDir)]);
    expect(result.storeDataDirs).toContain(path.resolve(sandboxCache));
    expect(result.storeDataDirs).toContain(path.resolve(sandboxState));
    expect(result.storeDataDirs.indexOf(path.resolve(sandboxCache))).toBeLessThan(
      result.storeDataDirs.indexOf(path.resolve(localData, "Packages", pkgFamilyName, "LocalCache")),
    );
    expect(runPowerShell).not.toHaveBeenCalled();
  });

  it("handles mixed-case localappdata and avoids matching unrelated OpenAI.CodexHelper entries", () => {
    const relocated = writeFileFixture(path.join(localData, "OpenAI", "Codex", "bin", "codex.exe"));
    mkdirSync(path.join(localData, "Microsoft", "WindowsApps", "OpenAI.CodexHelper_xyz"), { recursive: true });

    const result = discoverCodexInstall({
      platform: "win32",
      home,
      env: { localappdata: localData, ProgramFiles: programFiles },
      skipAppxProbe: true,
    });
    expect(result.storeRelocatedCliPath).toBe(relocated);
    expect(result.storeAppInstalled).toBe(false);

    writeFileFixture(path.join(localData, "Microsoft", "WindowsApps", "OpenAI.Codex.exe"), "");
    const withExactAlias = discoverCodexInstall({
      platform: "win32",
      home,
      env: { localappdata: localData, ProgramFiles: programFiles },
      skipAppxProbe: true,
    });
    expect(withExactAlias.storeAppInstalled).toBe(true);
  });

  it("uses Get-AppxPackage fallback with capped timeout and tolerates errors/timeouts silently", () => {
    const fakeInstallLoc = path.join(root, "StorePkg", "OpenAI.Codex_1.2.3_x64__xyz");
    const runOk = vi.fn(() => `${fakeInstallLoc}\r\n`);
    const found = discoverCodexInstall({
      platform: "win32",
      home,
      env: { LOCALAPPDATA: localData, ProgramFiles: programFiles },
      appxTimeoutMs: 10_000,
      runPowerShell: runOk,
    });
    expect(runOk).toHaveBeenCalledWith(
      expect.stringContaining("Get-AppxPackage -Name OpenAI.Codex"),
      2000,
    );
    expect(found.storeAppInstalled).toBe(true);
    expect(found.storePackageDirs).toEqual([path.resolve(fakeInstallLoc)]);

    const runFail = vi.fn(() => {
      throw new Error("ETIMEDOUT");
    });
    const failed = discoverCodexInstall({
      platform: "win32",
      home,
      env: { LOCALAPPDATA: localData, ProgramFiles: programFiles },
      runPowerShell: runFail,
    });
    expect(failed.storeAppInstalled).toBe(false);
    expect(failed.storePackageDirs).toEqual([]);
  });

  it("classifies Store-managed and standalone Windows Codex binary paths accurately", () => {
    const env = { LOCALAPPDATA: localData };
    expect(
      isCodexStoreManagedPath(path.join(localData, "OpenAI", "Codex", "bin", "codex.exe"), env, home, "win32"),
    ).toBe("store-relocated");
    expect(
      isCodexStoreManagedPath(path.join(localData, "Programs", "OpenAI", "Codex", "bin", "codex.exe"), env, home, "win32"),
    ).toBe("standalone");
    expect(
      isCodexStoreManagedPath(path.join(programFiles, "WindowsApps", "OpenAI.Codex_1.0_x64__abc", "app", "resources", "codex.exe"), env, home, "win32"),
    ).toBe("msix-package");
    expect(
      isCodexStoreManagedPath(path.join(root, "Roaming", "npm", "codex.cmd"), env, home, "win32"),
    ).toBeUndefined();
    expect(
      isCodexStoreManagedPath(path.join(localData, "OpenAI", "Codex", "bin", "codex.exe"), env, home, "linux"),
    ).toBeUndefined();
  });
});
