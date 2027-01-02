import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

interface SmokeResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: (Error & { killed?: boolean }) | null;
  stdout: string;
  stderr: string;
}

interface ExecCall {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

interface BundleNodeModule {
  REQUIRED_UNPACKED_TERMINAL_FILES: string[];
  resolvePackagedElectronBinary(
    appOutDir: string,
    platform: string,
    productFilename?: string,
    executableName?: string,
  ): string;
  afterPack(
    context: {
      appOutDir: string;
      electronPlatformName: string;
      arch?: string | number;
      packager: {
        getResourcesDir(appOutDir: string): string;
        appInfo?: { productFilename?: string };
        executableName?: string;
      };
    },
    options?: {
      runtimeExecPath?: string;
      skipSmoke?: boolean;
      execImpl?: (file: string, args: string[], options: { env: NodeJS.ProcessEnv }) => Promise<SmokeResult>;
    },
  ): Promise<void>;
  verifyUnpackedTerminalRuntime(
    resourcesDir: string,
    options?: {
      appOutDir?: string;
      platform?: string;
      arch?: string;
      productFilename?: string;
      executableName?: string;
      runtimeExecPath?: string;
      skipSmoke?: boolean;
      env?: NodeJS.ProcessEnv;
      execImpl?: (file: string, args: string[], options: { env: NodeJS.ProcessEnv }) => Promise<SmokeResult>;
    },
  ): Promise<void>;
}

const moduleUrl = pathToFileURL(path.resolve(import.meta.dirname, "../scripts/bundle-node-runtime.mjs")).href;

async function loadBundleModule(): Promise<BundleNodeModule> {
  return (await import(moduleUrl)) as BundleNodeModule;
}

const tempDirs: string[] = [];

async function makePackFixture(platform: NodeJS.Platform = process.platform) {
  const appOutDir = await mkdtemp(path.join(os.tmpdir(), "hao-afterpack-"));
  tempDirs.push(appOutDir);
  const resourcesDir = path.join(appOutDir, "resources");
  const windows = platform === "win32";
  const nodeRoot = path.join(resourcesDir, "node-runtime");
  const npmRoot = path.join(nodeRoot, ...(windows ? [] : ["lib"]), "node_modules", "npm");
  const nodeFiles = [
    path.join(nodeRoot, windows ? "node.exe" : "bin/node"),
    path.join(nodeRoot, "LICENSE"),
    path.join(npmRoot, "LICENSE"),
    path.join(npmRoot, "bin", "npm-cli.js"),
    path.join(npmRoot, "node_modules", "npm-registry-fetch", "package.json"),
  ];
  for (const file of nodeFiles) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "fixture");
  }

  const mod = await loadBundleModule();
  const unpackedDir = path.join(resourcesDir, "app.asar.unpacked");
  for (const rel of mod.REQUIRED_UNPACKED_TERMINAL_FILES) {
    const file = path.join(unpackedDir, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "fixture");
  }

  const execName = windows ? "haoAgent.exe" : platform === "darwin" ? "haoAgent.app/Contents/MacOS/haoAgent" : "haoAgent";
  const execFile = path.join(appOutDir, execName);
  await mkdir(path.dirname(execFile), { recursive: true });
  await writeFile(execFile, "fixture");

  const context = {
    appOutDir,
    electronPlatformName: platform,
    arch: process.arch,
    packager: {
      getResourcesDir: (dir: string) => path.join(dir, "resources"),
      appInfo: { productFilename: "haoAgent" },
    },
  };
  return { mod, appOutDir, resourcesDir, unpackedDir, execFile, context };
}

describe("afterPack terminal unpacked verification", () => {
  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("declares all required terminal runtime files in electron-builder.yml asarUnpack", async () => {
    const ymlPath = path.resolve(import.meta.dirname, "../electron-builder.yml");
    const yml = await readFile(ymlPath, "utf8");
    for (const entry of [
      "package.json",
      "dist/terminal-host.js",
      "dist/terminal-daemon.js",
      "dist/terminal-pty-safety.js",
      "dist/terminal-redaction.js",
      "dist/desktop-locale.js",
      "node_modules/node-pty/**/*",
      "node_modules/@haoagent/shared/**/*",
    ]) {
      expect(yml).toContain(`- ${entry}`);
    }
  });

  it("passes when all unpacked files exist and daemon/host smoke checks succeed under ELECTRON_RUN_AS_NODE=1", async () => {
    const { mod, context, execFile, unpackedDir } = await makePackFixture();
    const calls: ExecCall[] = [];
    const execImpl = vi.fn(async (file: string, args: string[], options: { env: NodeJS.ProcessEnv }): Promise<SmokeResult> => {
      calls.push({ file, args, env: options.env });
      const isDaemon = args[0] === path.join(unpackedDir, "dist", "terminal-daemon.js");
      return { code: isDaemon ? 2 : 0, signal: null, stdout: "", stderr: "" };
    });

    await expect(mod.afterPack(context, { execImpl })).resolves.toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(calls[0]!.file).toBe(execFile);
    expect(calls[0]!.env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(calls[0]!.env.HAOAGENT_PTY_STATE_DIR).toBeUndefined();
    expect(calls[0]!.env.HAOAGENT_PTY_PIPE).toBeUndefined();
    expect(calls[0]!.env.HAOAGENT_PTY_TOKEN).toBeUndefined();
    expect(calls[1]!.env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(calls[1]!.env.HAOAGENT_VERIFY_HOST_URL).toBe(
      pathToFileURL(path.join(unpackedDir, "dist", "terminal-host.js")).href,
    );
  });

  it("fails when a required unpacked dependency file is missing", async () => {
    const { mod, context, unpackedDir } = await makePackFixture();
    await rm(path.join(unpackedDir, "node_modules/@haoagent/shared/dist/local-executable.js"));
    const execImpl = vi.fn();
    await expect(mod.afterPack(context, { execImpl })).rejects.toThrow(
      /node_modules\/@haoagent\/shared\/dist\/local-executable\.js/,
    );
    expect(execImpl).not.toHaveBeenCalled();
  });

  it("fails when terminal-daemon.js smoke check exits unexpectedly", async () => {
    const { mod, context } = await makePackFixture();
    const execImpl = vi.fn(async (): Promise<SmokeResult> => ({
      code: 1,
      signal: null,
      stdout: "",
      stderr: "ERR_MODULE_NOT_FOUND: Cannot find module './desktop-locale.js'",
    }));
    await expect(mod.afterPack(context, { execImpl })).rejects.toThrow(
      /terminal-daemon\.js unpacked smoke test failed[\s\S]*ERR_MODULE_NOT_FOUND/,
    );
  });

  it("fails when terminal-host.js smoke check exits unexpectedly", async () => {
    const { mod, context, unpackedDir } = await makePackFixture();
    const execImpl = vi.fn(async (_file: string, args: string[]): Promise<SmokeResult> => {
      if (args[0] === path.join(unpackedDir, "dist", "terminal-daemon.js")) {
        return { code: 2, signal: null, stdout: "", stderr: "" };
      }
      return {
        code: 1,
        signal: null,
        stdout: "",
        stderr: "ERR_MODULE_NOT_FOUND: Cannot find package '@haoagent/shared'",
      };
    });
    await expect(mod.afterPack(context, { execImpl })).rejects.toThrow(
      /terminal-host\.js unpacked smoke test failed[\s\S]*@haoagent\/shared/,
    );
  });

  it("still checks file existence but skips binary execution on cross-platform targets", async () => {
    const crossPlatform: NodeJS.Platform = process.platform === "win32" ? "linux" : "win32";
    const { mod, context } = await makePackFixture(crossPlatform);
    const execImpl = vi.fn();
    await expect(mod.afterPack(context, { execImpl })).resolves.toBeUndefined();
    expect(execImpl).not.toHaveBeenCalled();
  });

  it("resolves packaged binary paths across win32, darwin, mas, and linux executableName", async () => {
    const mod = await loadBundleModule();
    const out = path.join(os.tmpdir(), "pack-out");
    expect(mod.resolvePackagedElectronBinary(out, "win32", "haoAgent")).toBe(path.join(out, "haoAgent.exe"));
    expect(mod.resolvePackagedElectronBinary(out, "darwin", "haoAgent")).toBe(
      path.join(out, "haoAgent.app", "Contents", "MacOS", "haoAgent"),
    );
    expect(mod.resolvePackagedElectronBinary(out, "mas", "haoAgent")).toBe(
      path.join(out, "haoAgent.app", "Contents", "MacOS", "haoAgent"),
    );
    expect(mod.resolvePackagedElectronBinary(out, "linux", "haoAgent", "@haoagentdesktop")).toBe(
      path.join(out, "@haoagentdesktop"),
    );
    expect(mod.resolvePackagedElectronBinary(out, "linux", "haoAgent")).toBe(path.join(out, "haoAgent"));
  });

  it("fails when a smoke check process is killed by timeout even if exit code matches", async () => {
    const { mod, context } = await makePackFixture();
    const timeoutErr = Object.assign(new Error("Command timed out"), { killed: true });
    const execImpl = vi.fn(async (): Promise<SmokeResult> => ({
      code: 2,
      signal: null,
      error: timeoutErr,
      stdout: "",
      stderr: "",
    }));
    await expect(mod.afterPack(context, { execImpl })).rejects.toThrow(
      /terminal-daemon\.js unpacked smoke test failed[\s\S]*Command timed out/,
    );
  });

  it("passes packager.executableName through afterPack on linux", async () => {
    const { mod, appOutDir, unpackedDir } = await makePackFixture("linux");
    const linuxExec = path.join(appOutDir, "@haoagentdesktop");
    await writeFile(linuxExec, "fixture");
    const execImpl = vi.fn(async (_file: string, args: string[]): Promise<SmokeResult> => {
      const isDaemon = args[0] === path.join(unpackedDir, "dist", "terminal-daemon.js");
      return { code: isDaemon ? 2 : 0, signal: null, stdout: "", stderr: "" };
    });
    await expect(
      mod.afterPack(
        {
          appOutDir,
          electronPlatformName: "linux",
          arch: process.arch,
          packager: {
            getResourcesDir: (dir: string) => path.join(dir, "resources"),
            appInfo: { productFilename: "haoAgent" },
            executableName: "@haoagentdesktop",
          },
        },
        { execImpl },
      ),
    ).resolves.toBeUndefined();
    if (process.platform === "linux") {
      expect(execImpl).toHaveBeenCalledTimes(2);
      expect(execImpl.mock.calls[0]?.[0]).toBe(linuxExec);
    } else {
      expect(execImpl).not.toHaveBeenCalled();
    }
  });
});
