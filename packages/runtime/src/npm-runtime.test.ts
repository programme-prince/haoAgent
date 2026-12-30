import { chmod, copyFile, link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { npmInstallCommand, runInstallCommand } from "./installer.js";
import { RuntimeManager } from "./manager.js";
import {
  bundledNodeLayout,
  execNpm,
  resolveNpmCommand,
  withBundledNodeFallbackPath,
  withNpmAgentPath,
} from "./npm-runtime.js";

describe("packaged Node.js and npm", () => {
  const windows = process.platform === "win32";
  let root: string;
  let bundledRoot: string;
  let systemBin: string;
  let systemNpm: string;
  let layout: ReturnType<typeof bundledNodeLayout>;

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "haoagent bundled npm-"));
    bundledRoot = path.join(root, "Node resources");
    layout = bundledNodeLayout(bundledRoot, process.platform);
    await mkdir(layout.binDir, { recursive: true });
    await mkdir(path.dirname(layout.npmCli), { recursive: true });
    await link(process.execPath, layout.node).catch(async () => {
      await copyFile(process.execPath, layout.node);
      if (!windows) await chmod(layout.node, 0o755);
    });
    await writeFile(layout.npmCli, `
      if (process.env.TEST_BUNDLED_NPM_BROKEN) process.exit(1);
      if (process.argv[2] === '--version') console.log('11.21.3');
      else console.log(JSON.stringify({ argv: process.argv.slice(2), PATH: process.env.PATH,
        electron: Object.keys(process.env).some(key => key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') }));
    `);
    systemBin = path.join(root, "system");
    systemNpm = path.join(systemBin, windows ? "npm.cmd" : "npm");
    await mkdir(systemBin);
    await writeFile(systemNpm, windows ? "@echo 9.0.0\r\n" : "#!/bin/sh\necho 9.0.0\n", { mode: 0o755 });
  });

  afterAll(async () => {
    if (root) await rm(root, { force: true, recursive: true, maxRetries: 8, retryDelay: 100 });
  });

  afterEach(() => vi.unstubAllEnvs());

  it("uses the official layout for each platform", () => {
    expect(bundledNodeLayout("C:\\App Resources\\node-runtime", "win32")).toEqual({
      binDir: "C:\\App Resources\\node-runtime",
      node: "C:\\App Resources\\node-runtime\\node.exe",
      npmCli: "C:\\App Resources\\node-runtime\\node_modules\\npm\\bin\\npm-cli.js",
    });
    for (const platform of ["darwin", "linux"] as const) {
      expect(bundledNodeLayout("/App Resources/node-runtime", platform)).toEqual({
        binDir: "/App Resources/node-runtime/bin",
        node: "/App Resources/node-runtime/bin/node",
        npmCli: "/App Resources/node-runtime/lib/node_modules/npm/bin/npm-cli.js",
      });
    }
  });

  it("runs bundled npm with the managed prefix, bundled Node first on PATH and no Electron flag", async () => {
    const env = { ...process.env, PATH: systemBin, HAOAGENT_BUNDLED_NODE_DIR: bundledRoot, electron_run_as_node: "1" };
    const npm = await resolveNpmCommand(env);
    expect(npm).toMatchObject({ file: layout.node, args: [layout.npmCli], bundled: true });
    expect(env.electron_run_as_node).toBe("1");
    const prefix = path.join(root, "CLI data & %PATH%");
    const result = await runInstallCommand(npmInstallCommand(npm!, "@openai/codex@latest", prefix));
    expect(result.ok, result.output).toBe(true);
    expect(JSON.parse(result.output.split("\n").at(-1)!)).toEqual({
      argv: ["install", "-g", "@openai/codex@latest", "--prefix", prefix],
      PATH: [layout.binDir, systemBin].join(path.delimiter),
      electron: false,
    });
  });

  it("falls back to the system shim for missing and unusable bundles", async () => {
    const env = { ...process.env, PATH: systemBin };
    await expect(resolveNpmCommand({ ...env, HAOAGENT_BUNDLED_NODE_DIR: path.join(root, "missing") }))
      .resolves.toMatchObject({ file: systemNpm, bundled: false });
    await expect(resolveNpmCommand({ ...env, HAOAGENT_BUNDLED_NODE_DIR: bundledRoot, TEST_BUNDLED_NPM_BROKEN: "1" }))
      .resolves.toMatchObject({ file: systemNpm, bundled: false });
  });

  it("passes system npm paths and install arguments through the probed shim unchanged", async () => {
    const bin = path.join(root, "System npm & %PATH% ! (工具) ^");
    const entry = path.join(bin, "npm.cjs");
    const shim = path.join(bin, windows ? "npm.cmd" : "npm");
    await mkdir(bin);
    await writeFile(entry, `
      const args = process.argv.slice(2);
      console.log(args[0] === '--version' ? '11.0.0' : JSON.stringify(args));
    `);
    await writeFile(shim, windows
      ? '@echo off\r\n"%TEST_NPM_NODE%" "%TEST_NPM_ENTRY%" %*\r\n'
      : '#!/bin/sh\nexec "$TEST_NPM_NODE" "$TEST_NPM_ENTRY" "$@"\n', { mode: 0o755 });
    const env = {
      ...process.env,
      HAOAGENT_BUNDLED_NODE_DIR: path.join(root, "missing"),
      PATH: bin,
      TEST_NPM_NODE: process.execPath,
      TEST_NPM_ENTRY: entry,
      Haoagent_Npm_Arg_0: "unrelated inherited value",
      Haoagent_Npm_Arg_5: "another inherited value",
    };
    const npm = await resolveNpmCommand(env);
    expect(npm).toMatchObject({ file: shim, bundled: false });
    const prefix = path.join(root, "CLI & %PATH% ! (工具) ^") + (windows ? "\\\\" : "/");
    const registry = "https://example.invalid/npm?channel=stable&literal=%PATH%!";
    const result = await runInstallCommand(npmInstallCommand(npm!, "test-package@latest", prefix, registry));
    expect(result.ok, result.output).toBe(true);
    expect(JSON.parse(result.output.trim().split("\n").at(-1)!)).toEqual([
      "install", "-g", "test-package@latest", "--prefix", prefix, "--registry", registry,
    ]);
    expect(env.Haoagent_Npm_Arg_0).toBe("unrelated inherited value");
    if (windows) {
      expect(() => execNpm(npm!, ['a"b'])).toThrow("Invalid npm command argument");
    }
  });

  it("locates managed CLI shims while keeping system PATH ahead of managed and bundled dirs", async () => {
    const prefix = path.join(root, "global npm");
    const managedBin = windows ? prefix : path.join(prefix, "bin");
    await mkdir(managedBin, { recursive: true });
    const env = { PATH: systemBin, OTHER: "keep" };
    const bundled = { HAOAGENT_BUNDLED_NODE_DIR: bundledRoot };
    expect(withNpmAgentPath(env, prefix, bundled)).toEqual({
      PATH: [systemBin, managedBin, layout.binDir].join(path.delimiter), OTHER: "keep",
    });
    expect(withNpmAgentPath(env, prefix, {})).toEqual({
      PATH: [systemBin, managedBin].join(path.delimiter), OTHER: "keep",
    });
    expect(withNpmAgentPath(env, path.join(root, "unset"), {})).toBe(env);
    expect(withBundledNodeFallbackPath(env, bundled)).toEqual({
      PATH: [systemBin, layout.binDir].join(path.delimiter), OTHER: "keep",
    });
    if (windows) {
      const winEnv = { Path: systemBin, OTHER: "keep" };
      const npmResult = withNpmAgentPath(winEnv, prefix, bundled);
      expect(npmResult).toEqual({
        Path: [systemBin, managedBin, layout.binDir].join(path.delimiter), OTHER: "keep",
      });
      expect(Object.keys(npmResult!).filter((k) => k.toUpperCase() === "PATH")).toEqual(["Path"]);
      const bundledResult = withBundledNodeFallbackPath(winEnv, bundled);
      expect(bundledResult).toEqual({
        Path: [systemBin, layout.binDir].join(path.delimiter), OTHER: "keep",
      });
      expect(Object.keys(bundledResult!).filter((k) => k.toUpperCase() === "PATH")).toEqual(["Path"]);
    }
    expect(withBundledNodeFallbackPath(undefined, {})).toBeUndefined();
  });

  it("probes and starts a managed ACP CLI with no system Node on PATH", async () => {
    vi.stubEnv("PATH", systemBin);
    vi.stubEnv("HAOAGENT_BUNDLED_NODE_DIR", bundledRoot);
    vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
    const prefix = path.join(root, "Agent CLI prefix");
    const modules = path.join(prefix, ...(windows ? [] : ["lib"]), "node_modules");
    const entry = path.join(modules, "@agentclientprotocol", "claude-agent-acp", "dist", "index.js");
    await mkdir(path.dirname(entry), { recursive: true });
    await writeFile(entry, `#!/usr/bin/env node
      if (process.env.ELECTRON_RUN_AS_NODE) process.exit(10);
      if (process.argv[2] === '--version') {
        console.log('2.1.0');
      } else {
        require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
          const { id, method } = JSON.parse(line);
          const result = method === 'session/new' ? { sessionId: 'managed-acp' } : {};
          console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
        });
      }
    `, { mode: 0o755 });
    const bin = windows ? prefix : path.join(prefix, "bin");
    const shim = path.join(bin, windows ? "claude-agent-acp.cmd" : "claude-agent-acp");
    await mkdir(bin, { recursive: true });
    if (windows) await writeFile(shim, '@echo off\r\nnode "%~dp0\\' + path.relative(bin, entry) + '" %*\r\n');
    else await symlink(path.relative(bin, entry), shim);

    const manager = new RuntimeManager({ npmPrefix: prefix });
    await expect(manager.checkHealth("acp")).resolves.toMatchObject({ available: true, binaryPath: shim, version: "2.1.0" });
    const session = await manager.createSession("acp", {
      botId: "test", botName: "Test", channelId: "test", cwd: process.cwd(),
      systemPrompt: "", mcpServers: [], runtimeConfig: {}, approvalPolicy: "ask-all",
    });
    try {
      expect(session.externalSessionId).toBe("managed-acp");
    } finally {
      await session.close();
    }
  });
});
