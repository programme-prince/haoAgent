import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RUNTIME_METADATA, type RuntimeHealthInfo, type RuntimeType } from "@haoagent/shared";
import { runInstallCommand } from "./installer.js";
import * as processTools from "./shared/process.js";
import * as codexStore from "@haoagent/shared/codex-store";
import {
  buildWindowsLoginScript,
  extractDeviceCode,
  extractLoginUrl,
  extractSemver,
  formatCopyableLoginCommand,
  resolveManifestPlatform,
  RuntimeManager,
  selectInstallFailureHint,
  stripAnsi,
} from "./manager.js";

const execFileAsync = promisify(execFile);

describe("runtime login URL & device code extractors", () => {
  it("strips ANSI color escapes and extracts Claude Code OAuth URL", () => {
    const raw =
      "\x1b[36mOpening browser to sign in...\x1b[0m\n" +
      "Listening on http://localhost:54321/callback\n" +
      "If the browser didn't open, visit: \x1b[4mhttps://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz\x1b[0m.\n";
    expect(stripAnsi(raw)).not.toContain("\x1b[");
    expect(extractLoginUrl(raw)).toBe(
      "https://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz"
    );
  });

  it("extracts OpenAI Codex OAuth URL while ignoring localhost callback URL", () => {
    const raw = [
      "Starting local login server on http://localhost:1455. If your browser did not open, navigate to this URL to authenticate:",
      "",
      "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_123&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback",
    ].join("\n");
    expect(extractLoginUrl(raw)).toBe(
      "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_123&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback"
    );
  });

  it("extracts both URL and one-time device code for Codex --device-auth", () => {
    const raw = [
      "Follow these steps to sign in with ChatGPT using device code authorization:",
      "",
      "1. Open this link in your browser and sign in to your account",
      "   https://auth.openai.com/codex/device",
      "",
      "2. Enter this one-time code (expires in 15 minutes)",
      "   ABCD-12345",
    ].join("\n");
    expect(extractLoginUrl(raw)).toBe("https://auth.openai.com/codex/device");
    expect(extractDeviceCode(raw)).toBe("ABCD-12345");
  });

  it("ignores bare localhost URLs when no external auth URL is present", () => {
    expect(extractLoginUrl("Listening on http://localhost:1455/callback")).toBeUndefined();
  });

  it("reports success vs non-zero failure accurately in the Windows terminal login script", async () => {
    const script = buildWindowsLoginScript("Antigravity CLI 登录", 'agy login');
    expect(script).toContain('if not "%HAOAGENT_LOGIN_EXIT%"=="0" goto :login_failed');
    expect(script).toContain("登录失败（退出码：%HAOAGENT_LOGIN_EXIT%）");
    expect(script).toContain("授权已完成，可关闭此窗口");

    if (process.platform !== "win32") return;

    const dir = await mkdtemp(path.join(os.tmpdir(), "haoagent-login-script-"));
    try {
      const okBat = path.join(dir, "ok.cmd");
      const failBat = path.join(dir, "fail.cmd");
      await writeFile(
        okBat,
        buildWindowsLoginScript("Antigravity CLI 登录", `"${process.execPath}" -e "process.exit(0)"`),
        "utf8"
      );
      await writeFile(
        failBat,
        buildWindowsLoginScript("Antigravity CLI 登录", `"${process.execPath}" -e "process.exit(2)"`),
        "utf8"
      );

      const okRes = await execFileAsync("cmd.exe", ["/c", okBat], { encoding: "utf8", windowsHide: true });
      expect(okRes.stdout).toContain("授权已完成，可关闭此窗口");
      expect(okRes.stdout).not.toContain("登录失败");

      const failRes = await execFileAsync("cmd.exe", ["/c", failBat], { encoding: "utf8", windowsHide: true });
      expect(failRes.stdout).toContain("登录失败（退出码：2）");
      expect(failRes.stdout).not.toContain("授权已完成");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("semver extraction & update detection", () => {
  it("extracts semver from prefixed version strings like `opencode v2.6.6`", () => {
    expect(extractSemver("opencode v2.6.6")).toBe("2.6.6");
    expect(extractSemver("2.1.356 (Claude Code)")).toBe("2.1.356");
    expect(extractSemver("0.179.0")).toBe("0.179.0");
    expect(extractSemver("v1.2.3")).toBe("1.2.3");
    expect(extractSemver("opencode 2.0.0-beta.1")).toBe("2.0.0-beta.1");
    expect(extractSemver("no version here")).toBeNull();
    expect(extractSemver(undefined)).toBeNull();
  });
});

describe("RuntimeManager CLI install/update", () => {
  const isWin = process.platform === "win32";
  let root: string;
  let prefix: string;
  let npmLog: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "haoagent-cli-"));
    prefix = path.join(root, "existing npm & tools %PATH%");
    npmLog = path.join(root, "npm.log");
    const otherNode = path.join(root, "other-node");
    await mkdir(otherNode);
    const npmScript = path.join(otherNode, "npm.cjs");
    await writeFile(npmScript, `
      const args = process.argv.slice(2);
      if (args[0] === "--version") {
        if (process.env.HAOAGENT_TEST_NPM_UNAVAILABLE === "1") process.exit(127);
        process.stdout.write("11.0.0");
        process.exit(0);
      }
      if (args[0] === "config" && args[1] === "list") {
        process.stdout.write(JSON.stringify({ registry: process.env.HAOAGENT_TEST_REGISTRY || "https://registry.npmjs.org" }));
        process.exit(0);
      }
      const fs = require("node:fs");
      const log = process.env.HAOAGENT_TEST_NPM_LOG;
      const retry = !fs.existsSync(log) && process.env.HAOAGENT_TEST_FAIL_ONCE === "1";
      fs.appendFileSync(log, JSON.stringify(args) + "\\n");
      if (retry) {
        console.error("simulated npm failure");
        process.exit(23);
      }
    `);
    await writeFile(path.join(otherNode, isWin ? "npm.cmd" : "npm"), isWin
      ? '@echo off\r\n"%HAOAGENT_TEST_NODE%" "%HAOAGENT_TEST_NPM_SCRIPT%" %*\r\n'
      : '#!/bin/sh\nexec "$HAOAGENT_TEST_NODE" "$HAOAGENT_TEST_NPM_SCRIPT" "$@"\n',
      { mode: 0o755 });
    vi.stubEnv("PATH", otherNode + path.delimiter + process.env.PATH);
    vi.stubEnv("HAOAGENT_TEST_NODE", process.execPath);
    vi.stubEnv("HAOAGENT_TEST_NPM_SCRIPT", npmScript);
    vi.stubEnv("HAOAGENT_TEST_NPM_LOG", npmLog);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ version: "2.0.0" }))));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(root, { force: true, recursive: true });
  });

  async function fakeNpmInstall(packageName: string, bin: string) {
    const modules = isWin ? "node_modules" : path.join("lib", "node_modules");
    const executable = path.join(prefix, modules, packageName, "bin", isWin ? `${bin}.exe` : bin);
    await mkdir(path.dirname(executable), { recursive: true });
    await writeFile(executable, "", { mode: 0o755 });
    if (isWin) {
      const shim = path.join(prefix, bin);
      const contents = path.join("node_modules", packageName, "bin", `${bin}.exe`);
      await writeFile(shim, contents);
      await writeFile(shim + ".cmd", contents);
      return { shim, executable };
    }
    const shim = path.join(prefix, "bin", bin);
    await mkdir(path.dirname(shim), { recursive: true });
    await symlink(path.relative(path.dirname(shim), executable), shim);
    return { shim, executable };
  }

  function withHealth(type: RuntimeHealthInfo["type"], ...checks: Omit<RuntimeHealthInfo, "type">[]) {
    const manager = new RuntimeManager();
    const health = vi.spyOn(manager.getAdapter(type), "checkHealth");
    for (const check of checks) health.mockResolvedValueOnce({ type, ...check });
    return manager;
  }

  async function npmCalls() {
    return (await readFile(npmLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  }

  it.each([false, true])("returns an actionable npm error (updating=%s)", async (updating) => {
    const binaryPath = updating ? (await fakeNpmInstall("@openai/codex", "codex")).shim : undefined;
    const manager = withHealth("codex-app", { available: updating, binaryPath });
    vi.stubEnv("HAOAGENT_TEST_NPM_UNAVAILABLE", "1");

    const result = await manager.installOrUpdate("codex-app");

    expect(result).toMatchObject({
      ok: false,
      command: "",
      failureHintCode: "runtime.install.npmUnavailable",
      failureHintParams: { packageName: "@openai/codex" },
    });
    expect(result.output).toContain("npm install -g @openai/codex");
    expect(existsSync(npmLog)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.skipIf(!isWin)("reports a Store (MSIX) install with a dedicated hint instead of the generic npm error", async () => {
    // The path must exist on disk so findInstalledBinary keeps it over `where` lookup.
    const storeDir = path.join(root, "WindowsApps", "OpenAI.Codex_26.1215.2850.0_x64__2p2nqsd0c76g0", "app", "resources");
    await mkdir(storeDir, { recursive: true });
    const storePath = path.join(storeDir, "codex.exe");
    await writeFile(storePath, "", { mode: 0o755 });
    const manager = withHealth("codex-app",
      { available: true, binaryPath: storePath, version: "0.179.0-alpha.5.1" },
    );
    const result = await manager.installOrUpdate("codex-app");
    expect(result.ok).toBe(false);
    expect(result.output).toContain("Microsoft Store");
    expect(result.output).toContain("npm install -g @openai/codex");
    expect(existsSync(npmLog)).toBe(false);
  });

  it.skipIf(!isWin)("does not run npm for a Store relocated Codex CLI path", async () => {
    vi.stubEnv("LOCALAPPDATA", root);
    const relocatedDir = path.join(root, "OpenAI", "Codex", "bin");
    await mkdir(relocatedDir, { recursive: true });
    const relocatedPath = path.join(relocatedDir, "codex.exe");
    await writeFile(relocatedPath, "fixture", { mode: 0o755 });
    const manager = withHealth("codex-app",
      { available: true, binaryPath: relocatedPath, version: "0.180.0" },
    );
    const result = await manager.installOrUpdate("codex-app");
    expect(result).toMatchObject({
      ok: false,
      command: "",
      failureHintCode: "runtime.install.codexStoreManaged",
      failureHintParams: { bin: relocatedPath, packageName: "@openai/codex" },
    });
    expect(result.output).toContain("Microsoft Store");
    expect(existsSync(npmLog)).toBe(false);
  });

  it.skipIf(!isWin)("does not run npm for an official standalone installer Codex CLI path", async () => {
    vi.stubEnv("LOCALAPPDATA", root);
    const standaloneDir = path.join(root, "Programs", "OpenAI", "Codex", "bin");
    await mkdir(standaloneDir, { recursive: true });
    const standalonePath = path.join(standaloneDir, "codex.exe");
    await writeFile(standalonePath, "fixture", { mode: 0o755 });
    const manager = withHealth("codex-app",
      { available: true, binaryPath: standalonePath, version: "0.180.0" },
    );
    const result = await manager.installOrUpdate("codex-app");
    expect(result).toMatchObject({
      ok: false,
      command: "",
      failureHintCode: "runtime.install.codexStandaloneManaged",
      failureHintParams: { bin: standalonePath, packageName: "@openai/codex" },
    });
    expect(result.output).toContain("独立安装器");
    expect(existsSync(npmLog)).toBe(false);
  });

  it.skipIf(!isWin)("resolves Store relocated Codex binary in launchLogin when health cache is empty", async () => {
    const relocatedDir = path.join(root, "OpenAI", "Codex", "bin");
    await mkdir(relocatedDir, { recursive: true });
    const relocatedPath = path.join(relocatedDir, "codex.exe");
    await writeFile(relocatedPath, "fixture", { mode: 0o755 });
    const fakeChild = {
      stdout: { on: vi.fn() },
      stderr: { on: vi.fn() },
      on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
        if (event === "close") queueMicrotask(() => cb(0));
        return fakeChild;
      }),
      kill: vi.fn(),
      pid: 999999,
    };
    const spawnSpy = vi.spyOn(processTools, "spawnCli").mockReturnValue(fakeChild as unknown as ReturnType<typeof processTools.spawnCli>);
    const manager = new RuntimeManager();
    const res = await manager.launchLogin("codex-app", undefined, {
      mode: "link",
      env: { PATH: "", LOCALAPPDATA: root, PATHEXT: ".EXE" },
    });
    expect(spawnSpy).toHaveBeenCalledWith(relocatedPath, ["login"], expect.anything());
    expect(res.command).toContain(relocatedPath);
    manager.cancelLogin("codex-app");
    spawnSpy.mockRestore();
  });

  it("omits PATH/Path from copyable login command while keeping isolation vars and spawn env PATH", async () => {
    const fakePath = isWin ? "C:\\FakeSystem\\Bin;C:\\Another\\Dir" : "/fake/system/bin:/another/dir";
    const codexHome = path.join(root, "isolated-codex-home");
    const formatted = formatCopyableLoginCommand("codex login", [
      [isWin ? "Path" : "PATH", fakePath],
      ["PATH", fakePath],
      ["CODEX_HOME", codexHome],
      ["XDG_DATA_HOME", path.join(root, "xdg-data")],
    ]);
    expect(formatted).toContain("CODEX_HOME");
    expect(formatted).toContain(codexHome);
    expect(formatted).toContain("XDG_DATA_HOME");
    expect(formatted).not.toContain(fakePath);
    expect(formatted).not.toMatch(/(?:\$env:)?PATH=/i);

    const fakeChild = {
      stdout: { on: vi.fn() },
      stderr: { on: vi.fn() },
      on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
        if (event === "close") queueMicrotask(() => cb(0));
        return fakeChild;
      }),
      kill: vi.fn(),
      pid: 999998,
    };
    const spawnSpy = vi.spyOn(processTools, "spawnCli").mockReturnValue(fakeChild as unknown as ReturnType<typeof processTools.spawnCli>);
    const manager = new RuntimeManager();
    try {
      const inputPathKey = isWin ? "Path" : "PATH";
      const res = await manager.launchLogin("codex-app", path.join(root, isWin ? "codex.exe" : "codex"), {
        mode: "link",
        env: {
          [inputPathKey]: fakePath,
          CODEX_HOME: codexHome,
        },
      });
      expect(res.command).not.toContain(fakePath);
      expect(res.command).not.toMatch(/(?:\$env:)?PATH=/i);

      const spawnEnv = spawnSpy.mock.calls[0]?.[2]?.env as Record<string, string | undefined>;
      expect(spawnEnv[inputPathKey]).toContain(fakePath);
      expect(spawnEnv.CODEX_HOME).toBe(codexHome);
    } finally {
      manager.cancelLogin("codex-app");
      spawnSpy.mockRestore();
    }
  });

  it("resets codex-store discovery cache when invalidating codex-app health cache", () => {
    const resetSpy = vi.spyOn(codexStore, "resetCodexInstallCache");
    const manager = new RuntimeManager();
    manager.invalidateHealthCache("claude-sdk");
    expect(resetSpy).not.toHaveBeenCalled();
    manager.invalidateHealthCache("codex-app");
    expect(resetSpy).toHaveBeenCalledTimes(1);
    manager.invalidateHealthCache();
    expect(resetSpy).toHaveBeenCalledTimes(2);
    resetSpy.mockRestore();
  });

  it("updates the detected global prefix using npm from another PATH entry and keeps both attempts", async () => {
    vi.stubEnv("HAOAGENT_TEST_FAIL_ONCE", "1");
    const { shim } = await fakeNpmInstall("@openai/codex", "codex");
    const manager = withHealth("codex-app",
      { available: true, binaryPath: shim, version: "1.0.0" },
      { available: true, binaryPath: shim, version: "2.0.0", capabilities: RUNTIME_METADATA.mock.capabilities },
    );
    const [result, duplicate] = await Promise.all([
      manager.installOrUpdate("codex-app"),
      manager.installOrUpdate("codex-app"),
    ]);
    const args = ["install", "-g", "@openai/codex@latest", "--prefix", prefix];
    expect(await npmCalls()).toEqual([args, args]);
    expect(duplicate).toBe(result);
    expect(result.runtime.capabilities).toBe(manager.getCapabilities("codex-app"));
    expect(result).toMatchObject({ ok: true, runtime: { binaryPath: shim, version: "2.0.0" } });
    expect(result.output).toMatch(/第 1\/2 次尝试 · exitCode=23 · signal=— · 耗时 \d+ ms/);
    expect(result.output).toContain("simulated npm failure");
    expect(result.output).toMatch(/第 2\/2 次尝试 · exitCode=0/);
  });

  it("probes the latest version from the registry npm installs from", async () => {
    vi.stubEnv("HAOAGENT_TEST_REGISTRY", "https://registry.npmmirror.com/");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ version: "0.178.0" }))));
    const { shim } = await fakeNpmInstall("@openai/codex", "codex");
    const manager = withHealth("codex-app",
      { available: true, binaryPath: shim, version: "0.178.0" },
      { available: true, binaryPath: shim, version: "0.178.0" },
    );
    const result = await manager.installOrUpdate("codex-app");
    expect(vi.mocked(fetch)).toHaveBeenCalledWith(
      "https://registry.npmmirror.com/%40openai%2Fcodex/latest",
      expect.anything()
    );
    expect(result.ok).toBe(true);
    expect(result.runtime.hasUpdate).toBe(false);
  });

  it("tracks DSH prerelease updates from npm without enabling haoAgent install/update", async () => {
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input);
      return new Response(JSON.stringify({ version: url.endsWith("/next") ? "0.3.0-rc.5" : "0.3.0-rc.4" }));
    });
    const manager = withHealth("dsh", {
      available: true,
      binaryPath: "/fake/dsh",
      version: "0.3.0-rc.4",
    });
    const info = await (
      manager as unknown as {
        checkHealthWithUpdates(type: RuntimeType): Promise<RuntimeHealthInfo>;
      }
    ).checkHealthWithUpdates("dsh");
    expect(info).toMatchObject({
      version: "0.3.0-rc.4",
      latestVersion: "0.3.0-rc.5",
      hasUpdate: true,
      canInstall: false,
      canUpdate: false,
    });
    expect(info.installCommand).toBeUndefined();
    expect(vi.mocked(fetch)).toHaveBeenCalledWith(
      "https://registry.npmjs.org/%40deepseek-ai%2Fdsh/latest",
      expect.anything()
    );
    expect(vi.mocked(fetch)).toHaveBeenCalledWith(
      "https://registry.npmjs.org/%40deepseek-ai%2Fdsh/next",
      expect.anything()
    );
  });

  it("detects an update when the CLI version string carries a v prefix (opencode)", async () => {
    const manager = new RuntimeManager();
    for (const rt of ["claude-sdk", "codex-app", "antigravity", "pi", "dsh", "acp", "pty", "mock"] as const) {
      const adapter = manager.getAdapter(rt);
      manager.register({
        ...adapter,
        checkHealth: async () => ({
          type: rt,
          displayName: rt,
          description: "",
          available: false,
          models: [],
          isDebug: false,
        }),
      });
    }
    const base = manager.getAdapter("opencode");
    manager.register({
      ...base,
      checkHealth: async () => ({
        type: "opencode",
        displayName: "OpenCode CLI",
        description: "",
        available: true,
        version: "opencode v2.6.6",
        binaryPath: "/fake/opencode",
        models: [],
        isDebug: false,
      }),
    });
    // Override the beforeEach stub (latest 2.0.0) so npm reports a newer release.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ version: "2.6.7" }))));
    const [runtime] = await manager.checkAllHealth(undefined, { forceRefresh: true })
      .then((all) => all.filter((r) => r.type === "opencode"));
    expect(runtime).toMatchObject({ version: "opencode v2.6.6", latestVersion: "2.6.7", hasUpdate: true });
  });

  it("installs from the official registry when the configured mirror lags behind", async () => {
    vi.stubEnv("HAOAGENT_TEST_REGISTRY", "https://registry.npmmirror.com");
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      // Compare the parsed URL origin so the host cannot be spoofed by an
      // occurrence of the mirror name elsewhere in the URL
      // (CodeQL js/incomplete-url-substring-sanitization).
      const origin = (() => {
        try { return new URL(String(input)).origin; } catch { return ""; }
      })();
      const version = origin === "https://registry.npmmirror.com" ? "0.178.0" : "0.179.0";
      return new Response(JSON.stringify({ version }));
    }));
    const { shim } = await fakeNpmInstall("@openai/codex", "codex");
    const manager = withHealth("codex-app",
      { available: true, binaryPath: shim, version: "0.178.0", latestVersion: "0.179.0", hasUpdate: true },
      { available: true, binaryPath: shim, version: "0.179.0" },
    );
    const result = await manager.installOrUpdate("codex-app");
    expect(await npmCalls()).toEqual([[
      "install", "-g", "@openai/codex@latest",
      "--prefix", prefix,
      "--registry", "https://registry.npmjs.org",
    ]]);
    expect(result.output).toContain("registry.npmmirror.com");
    expect(result.ok).toBe(true);
    expect(result.runtime).toMatchObject({ version: "0.179.0", latestVersion: "0.179.0", hasUpdate: false });
  });

  it("finds the global prefix when Claude health returns the executable inside its npm package", async () => {
    const { executable } = await fakeNpmInstall("@anthropic-ai/claude-code", "claude");
    const manager = withHealth("claude-sdk",
      { available: true, binaryPath: executable, version: "1.0.0" },
      { available: true, binaryPath: executable, version: "2.0.0" },
    );
    const result = await manager.installOrUpdate("claude-sdk", executable);
    expect(await npmCalls()).toEqual([["install", "-g", "@anthropic-ai/claude-code@latest", "--prefix", prefix]]);
    expect(result.ok).toBe(true);
  });

  it("reports both paths and the stale version when the post-install probe resolves a different binary", async () => {
    const { shim } = await fakeNpmInstall("@openai/codex", "codex");
    const other = path.join(root, "other-node", "codex");
    await writeFile(other, "");
    const manager = withHealth("codex-app",
      { available: true, binaryPath: shim, version: "1.0.0" },
      { available: true, binaryPath: other, version: "1.0.0" },
    );
    const result = await manager.installOrUpdate("codex-app");
    expect(result.ok).toBe(false);
    expect(result.output).toContain(`更新前：${shim}\n更新后：${other}`);
    expect(result.output).toContain("当前检测到的 CLI 仍为 1.0.0");
  });

  it("keeps npm's default prefix for a fresh install", async () => {
    const manager = withHealth("codex-app",
      { available: false },
      { available: true, binaryPath: path.join(prefix, "codex"), version: "2.0.0" },
    );
    vi.stubEnv(isWin ? "USERPROFILE" : "HOME", path.join(root, "empty-home"));
    for (const key of ["APPDATA", "LOCALAPPDATA", "NPM_CONFIG_PREFIX", "npm_config_prefix", "PNPM_HOME",
      "VOLTA_HOME", "FNM_MULTISHELL_PATH", "FNM_DIR", "NVM_BIN", "NVM_DIR", "NVM_SYMLINK", "BUN_INSTALL",
      "SCOOP", "SCOOP_GLOBAL", "ProgramFiles", "ProgramFiles(x86)", "XDG_DATA_HOME"]) {
      vi.stubEnv(key, path.join(root, "empty-home", key));
    }
    vi.stubEnv("PATH", path.join(root, "other-node") + (isWin ? `;${process.env.SystemRoot}\\System32` : ":/usr/bin:/bin"));
    const result = await manager.installOrUpdate("codex-app");
    expect(await npmCalls()).toEqual([["install", "-g", "@openai/codex@latest"]]);
    expect(result.ok).toBe(true);
  });

  it("repairs an npm installation when its shim resolves but the version check fails", async () => {
    const { shim } = await fakeNpmInstall("@openai/codex", "codex");
    vi.stubEnv("PATH", path.dirname(shim) + path.delimiter + process.env.PATH);
    const manager = withHealth("codex-app",
      { available: false },
      { available: true, binaryPath: isWin ? `${shim}.cmd` : shim, version: "2.0.0" },
    );
    const result = await manager.installOrUpdate("codex-app");
    expect(result.ok, result.output).toBe(true);
    expect(await npmCalls()).toEqual([["install", "-g", "@openai/codex@latest", "--prefix", prefix]]);
  });

  it("does not create an npm copy when the detected binary belongs to another installer", async () => {
    const binaryPath = path.join(root, isWin ? "codex.exe" : "codex");
    await writeFile(binaryPath, "");
    const manager = withHealth("codex-app", { available: true, binaryPath, capabilities: RUNTIME_METADATA.mock.capabilities });
    const result = await manager.installOrUpdate("codex-app");
    expect(result.runtime.capabilities).toBe(manager.getCapabilities("codex-app"));
    expect(result.ok).toBe(false);
    expect(result.output).toContain("请使用原安装方式更新");
    await expect(readFile(npmLog)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports metadata for both attempts when the installer exits without output", async () => {
    const result = await runInstallCommand({
      command: "silent installer",
      file: process.execPath,
      args: ["-e", isWin ? "process.exit(19)" : "process.kill(process.pid, 'SIGTERM')"],
    });
    expect(result.ok).toBe(false);
    const status = isWin ? "exitCode=19 · signal=—" : "exitCode=— · signal=SIGTERM";
    expect(result.output).toContain(`第 1/2 次尝试 · ${status}`);
    expect(result.output).toContain(`第 2/2 次尝试 · ${status}`);
  });

  it("terminates a timed-out installer before retrying", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const resultPromise = runInstallCommand({
        command: "slow installer",
        file: process.execPath,
        args: ["-e", `
          const fs = require("node:fs");
          const log = process.env.HAOAGENT_TEST_NPM_LOG;
          if (fs.existsSync(log)) process.exit(0);
          fs.writeFileSync(log, String(process.pid));
          setInterval(() => {}, 1000);
        `],
      });
      await vi.waitFor(async () => expect(await readFile(npmLog, "utf8")).toMatch(/^\d+$/));
      await vi.advanceTimersByTimeAsync(360_000);
      const result = await resultPromise;
      const firstPid = Number(await readFile(npmLog, "utf8"));
      expect(() => process.kill(firstPid, 0)).toThrow();
      expect(result.ok).toBe(true);
      expect(result.output).toContain("超时（360 秒）");
      expect(result.output).toContain("第 2/2 次尝试 · exitCode=0");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("RuntimeManager registered CLI adapters", () => {
  it("registers Antigravity CLI, OpenCode CLI, and Pi alongside Claude Code and Codex", async () => {
    const manager = new RuntimeManager();
    for (const rt of ["claude-sdk", "codex-app", "antigravity", "opencode", "pi", "dsh", "acp", "mock"] as const) {
      expect(manager.getAdapter(rt).type).toBe(rt);
    }

    const fakeMissing = "__haoagent_nonexistent_cli_binary__";
    const health = await manager.checkAllHealth(
      {
        antigravity: fakeMissing,
        opencode: fakeMissing,
        pi: fakeMissing,
        dsh: fakeMissing,
      },
      { checkUpdates: false }
    );

    const byType = new Map(health.map((item) => [item.type, item]));
    for (const [type, expectedName] of [
      ["antigravity", "Antigravity CLI"],
      ["opencode", "OpenCode CLI"],
      ["pi", "Pi"],
    ] as const) {
      const info = byType.get(type);
      expect(info).toBeDefined();
      expect(info?.displayName).toBe(expectedName);
      expect(info?.available).toBe(false);
      expect(info?.canInstall).toBe(true);
      expect(info?.installCommand).toBeTruthy();
      expect(info?.isDebug).toBe(false);
    }
    const dsh = byType.get("dsh");
    expect(dsh).toMatchObject({
      displayName: "DeepSeek Harness",
      available: false,
      canInstall: false,
      canUpdate: false,
      canLogin: false,
    });
    expect(dsh?.installCommand).toBeUndefined();
  });

  it("caches checkAllHealth results within TTL, coalesces concurrent probes, and respects forceRefresh/invalidation", async () => {
    const manager = new RuntimeManager();
    for (const rt of ["claude-sdk", "codex-app", "antigravity", "opencode", "pi", "dsh", "acp", "pty"] as const) {
      const adapter = manager.getAdapter(rt);
      manager.register({
        ...adapter,
        checkHealth: async () => ({
          type: rt,
          displayName: rt,
          description: "",
          available: false,
          models: [],
          isDebug: false,
        }),
      });
    }
    const baseAdapter = manager.getAdapter("mock");
    let calls = 0;
    let releaseFirst!: () => void;
    let gate: Promise<void> = Promise.resolve();
    const probeSpy = vi.fn(async (binaryOverride?: string) => {
      calls += 1;
      await gate;
      return {
        type: "mock" as const,
        displayName: "Mock",
        description: "Mock runtime",
        available: true,
        version: `1.0.${calls}`,
        binaryPath: binaryOverride || "mock",
        models: [],
        isDebug: true,
      };
    });
    manager.register({
      ...baseAdapter,
      checkHealth: probeSpy,
    });

    // Coalesce concurrent probes
    gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const p1 = manager.checkAllHealth(undefined, { checkUpdates: false });
    const p2 = manager.checkAllHealth(undefined, { checkUpdates: false });
    // Let both reach the mock adapter check
    await Promise.resolve();
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect(r1.find((r) => r.type === "mock")?.version).toBe("1.0.1");
    expect(r2.find((r) => r.type === "mock")?.version).toBe("1.0.1");

    // Subsequent call within TTL reuses cache
    const r3 = await manager.checkAllHealth(undefined, { checkUpdates: false });
    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect(r3.find((r) => r.type === "mock")?.version).toBe("1.0.1");

    // Different binary override busts cache key
    const r4 = await manager.checkAllHealth({ mock: "custom-mock" }, { checkUpdates: false });
    expect(probeSpy).toHaveBeenCalledTimes(2);
    expect(r4.find((r) => r.type === "mock")?.version).toBe("1.0.2");

    // forceRefresh bypasses cache
    const r5 = await manager.checkAllHealth({ mock: "custom-mock" }, { checkUpdates: false, forceRefresh: true });
    expect(probeSpy).toHaveBeenCalledTimes(3);
    expect(r5.find((r) => r.type === "mock")?.version).toBe("1.0.3");

    // Explicit invalidateHealthCache forces re-probe
    manager.invalidateHealthCache("mock");
    const r6 = await manager.checkAllHealth({ mock: "custom-mock" }, { checkUpdates: false });
    expect(probeSpy).toHaveBeenCalledTimes(4);
    expect(r6.find((r) => r.type === "mock")?.version).toBe("1.0.4");
  });

  it("supports stale-while-revalidate and background latest-version refresh without blocking local probes", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ version: "2.0.0" })));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const manager = new RuntimeManager();
      for (const rt of ["claude-sdk", "codex-app", "opencode", "pi", "dsh", "acp", "pty", "mock"] as const) {
        const adapter = manager.getAdapter(rt);
        manager.register({
          ...adapter,
          checkHealth: async () => ({
            type: rt,
            displayName: rt,
            description: "",
            available: false,
            models: [],
            isDebug: false,
          }),
        });
      }
      let probeCount = 0;
      let releaseSecondProbe!: () => void;
      const secondProbeGate = new Promise<void>((resolve) => {
        releaseSecondProbe = resolve;
      });
      const agyBase = manager.getAdapter("antigravity");
      manager.register({
        ...agyBase,
        checkHealth: vi.fn(async () => {
          probeCount += 1;
          if (probeCount === 2) await secondProbeGate;
          return {
            type: "antigravity" as const,
            displayName: "Antigravity CLI",
            description: "",
            available: true,
            version: `1.0.${probeCount}`,
            binaryPath: "/fake/agy",
            models: [],
            isDebug: false,
          };
        }),
      });

      // Cold local probe skips remote version check
      const initial = await manager.checkAllHealth(undefined, { checkUpdates: false });
      expect(initial.find((r) => r.type === "antigravity")).toMatchObject({
        version: "1.0.1",
        latestVersion: undefined,
        hasUpdate: false,
      });
      expect(fetchMock).toHaveBeenCalledTimes(0);

      // Background version refresh populates latestVersion onto cache
      const changed = await manager.refreshLatestVersions();
      expect(changed).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const afterVersion = await manager.checkAllHealth(undefined, { checkUpdates: false });
      expect(afterVersion.find((r) => r.type === "antigravity")).toMatchObject({
        version: "1.0.1",
        latestVersion: "2.0.0",
        hasUpdate: true,
      });

      // Advance past TTL: allowStale returns cached 1.0.1 immediately while revalidating in background
      vi.advanceTimersByTime(6 * 60 * 1000);
      let revalidated = false;
      const stale = await manager.checkAllHealth(undefined, {
        checkUpdates: false,
        allowStale: true,
        onRevalidated: () => {
          revalidated = true;
        },
      });
      expect(stale.find((r) => r.type === "antigravity")?.version).toBe("1.0.1");
      expect(probeCount).toBe(2);
      expect(revalidated).toBe(false);

      // Once background probe finishes, callback fires and cache has 1.0.2
      releaseSecondProbe();
      await vi.waitFor(() => expect(revalidated).toBe(true));
      const fresh = await manager.checkAllHealth(undefined, { checkUpdates: false });
      expect(fresh.find((r) => r.type === "antigravity")?.version).toBe("1.0.2");
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("probes Antigravity latest version from its official manifest and degrades gracefully offline", async () => {
    const platform = resolveManifestPlatform();
    expect(platform).toBeTruthy();
    expect(resolveManifestPlatform("win32", "x64")).toBe("windows_amd64");
    expect(resolveManifestPlatform("win32", "arm64")).toBe("windows_arm64");
    expect(resolveManifestPlatform("darwin", "arm64")).toBe("darwin_arm64");

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ version: "1.6.2" })));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const manager = new RuntimeManager();
      for (const rt of ["claude-sdk", "codex-app", "opencode", "pi", "dsh", "acp", "pty", "mock"] as const) {
        const adapter = manager.getAdapter(rt);
        manager.register({
          ...adapter,
          checkHealth: async () => ({
            type: rt,
            displayName: rt,
            description: "",
            available: false,
            models: [],
            isDebug: false,
          }),
        });
      }
      const base = manager.getAdapter("antigravity");
      manager.register({
        ...base,
        checkHealth: async () => ({
          type: "antigravity",
          displayName: "Antigravity CLI",
          description: "",
          available: true,
          version: "1.6.1",
          binaryPath: "/fake/agy",
          models: [],
          isDebug: false,
        }),
      });

      const [online] = await manager.checkAllHealth(undefined, { forceRefresh: true })
        .then((all) => all.filter((r) => r.type === "antigravity"));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${platform}.json`,
        expect.anything()
      );
      expect(online).toMatchObject({ latestVersion: "1.6.2", hasUpdate: true });

      // Offline / unreachable manifest degrades to undefined without failing health check
      fetchMock.mockRejectedValueOnce(new Error("network down"));
      const [offline] = await manager.checkAllHealth(undefined, { forceRefresh: true })
        .then((all) => all.filter((r) => r.type === "antigravity"));
      expect(offline?.available).toBe(true);
      expect(offline?.latestVersion).toBeUndefined();
      expect(offline?.hasUpdate).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses native `agy update` instead of re-running the install script when Antigravity is already installed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ version: "1.6.2" }))));
    try {
      const manager = new RuntimeManager();
      const base = manager.getAdapter("antigravity");
      manager.register({
        ...base,
        checkHealth: async () => ({
          type: "antigravity",
          displayName: "Antigravity CLI",
          description: "",
          available: true,
          version: "1.6.1",
          binaryPath: process.execPath,
          models: [],
          isDebug: false,
        }),
      });

      const result = await manager.installOrUpdate("antigravity");
      expect(result.command).toContain("update");
      expect(result.command).not.toContain("install.ps1");
      expect(result.command).not.toContain("install.sh");
      expect(result.ok).toBe(false);
      expect(result.output).toContain("VPN");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not retry or show a VPN hint when the CLI reports `update already in progress`", async () => {
    const result = await runInstallCommand({
      command: "agy update",
      file: process.execPath,
      args: ["-e", "console.error('Error: update already in progress'); process.exit(1);"],
    });
    expect(result.ok).toBe(false);
    expect(result.output).toContain("第 1/2 次尝试");
    expect(result.output).not.toContain("第 2/2 次尝试");

    const lockHint = selectInstallFailureHint({
      ok: false,
      output: result.output,
      versionStillBehind: false,
      requiresProxyHint: "请确认当前网络/代理（VPN）可正常访问 Google 服务后重试。",
    });
    expect(lockHint?.hint).toContain("已有更新任务正在进行");
    expect(lockHint?.hint).not.toContain("VPN");
    expect(lockHint?.code).toBe("runtime.install.lockBusy");

    const proxyHint = selectInstallFailureHint({
      ok: false,
      output: "network timeout",
      versionStillBehind: false,
      requiresProxyHint: "请确认当前网络/代理（VPN）可正常访问 Google 服务后重试。",
    });
    expect(proxyHint?.hint).toContain("VPN");
    expect(proxyHint?.code).toBe("runtime.install.requiresProxy");
  });

  it("uses short TTL for unavailable results, guards healthy cache against transient timeouts, and limits concurrency", async () => {
    vi.useFakeTimers();
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "haoagent-mgr-guard-"));
    const fakeBin = path.join(tmpDir, "agy.exe");
    await writeFile(fakeBin, "");
    try {
      const manager = new RuntimeManager();
      let active = 0;
      let peak = 0;
      for (const rt of ["claude-sdk", "codex-app", "opencode", "pi", "dsh", "acp", "pty", "mock"] as const) {
        const base = manager.getAdapter(rt);
        manager.register({
          ...base,
          checkHealth: async () => {
            active += 1;
            peak = Math.max(peak, active);
            await Promise.resolve();
            await new Promise((resolve) => setTimeout(resolve, 10));
            active -= 1;
            return {
              type: rt,
              displayName: rt,
              description: "",
              available: false,
              models: [],
              isDebug: false,
            };
          },
        });
      }

      let agyCall = 0;
      const agyBase = manager.getAdapter("antigravity");
      manager.register({
        ...agyBase,
        checkHealth: vi.fn(async () => {
          agyCall += 1;
          if (agyCall === 1) {
            return {
              type: "antigravity" as const,
              displayName: "Antigravity CLI",
              description: "",
              available: false,
              binaryPath: fakeBin,
              hintCode: "runtime.hint.antigravityProbeTimeout",
              models: [],
              isDebug: false,
            };
          }
          if (agyCall === 2) {
            return {
              type: "antigravity" as const,
              displayName: "Antigravity CLI",
              description: "",
              available: true,
              version: "1.6.4",
              binaryPath: fakeBin,
              models: [],
              isDebug: false,
            };
          }
          return {
            type: "antigravity" as const,
            displayName: "Antigravity CLI",
            description: "",
            available: false,
            binaryPath: fakeBin,
            hintCode: "runtime.hint.antigravityProbeTimeout",
            models: [],
            isDebug: false,
          };
        }),
      });

      const firstPromise = manager.checkAllHealth(undefined, { checkUpdates: false });
      await vi.runAllTimersAsync();
      const first = await firstPromise;
      expect(first.find((r) => r.type === "antigravity")?.available).toBe(false);
      expect(peak).toBeLessThanOrEqual(2);

      // Transient unavailable result expires after 5s (not 5 min).
      vi.advanceTimersByTime(6_000);
      const secondPromise = manager.checkAllHealth(undefined, { checkUpdates: false });
      await vi.runAllTimersAsync();
      const second = await secondPromise;
      expect(second.find((r) => r.type === "antigravity")?.available).toBe(true);

      // After 5 min healthy TTL, a background transient timeout must NOT overwrite healthy cache.
      vi.advanceTimersByTime(6 * 60_000);
      const thirdPromise = manager.checkAllHealth(undefined, {
        checkUpdates: false,
        allowStale: true,
      });
      await vi.runAllTimersAsync();
      const third = await thirdPromise;
      expect(third.find((r) => r.type === "antigravity")?.available).toBe(true);
      expect(manager.getCachedHealth().find((r) => r.type === "antigravity")?.available).toBe(true);
    } finally {
      vi.useRealTimers();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
