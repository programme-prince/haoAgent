import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildHookSpawnEnv, UserHooksRunner, type DispatchBeforePayload } from "./user-hooks.js";
import { OutboundSecretGuard } from "./outbound-secret-guard.js";

describe("UserHooksRunner", () => {
  it("runs global hooks with shell:false and refuses untrusted workspace hooks", async () => {
    const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "hao-hooks-"));
    try {
      const markerGlobal = path.join(tmp, "global.txt");
      const markerProj = path.join(tmp, "proj.txt");
      const globalPath = path.join(tmp, "hooks.json");
      const projDir = path.join(tmp, "workspace");
      fs.mkdirSync(path.join(projDir, ".haoagent"), { recursive: true });

      const script = (outFile: string) => [
        "-e",
        "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>require('fs').writeFileSync(process.argv[1],d));",
        outFile,
      ];

      fs.writeFileSync(
        globalPath,
        JSON.stringify({
          hooks: [{ event: "turn.completed", command: process.execPath, args: script(markerGlobal) }],
        })
      );
      fs.writeFileSync(
        path.join(projDir, ".haoagent", "hooks.json"),
        JSON.stringify({
          hooks: [{ event: "turn.completed", command: process.execPath, args: script(markerProj) }],
        })
      );

      const runner = new UserHooksRunner({ globalHooksPath: globalPath });
      const res1 = await runner.emit("turn.completed", { channelId: "ch_1" }, { workspaceRoot: projDir });
      expect(res1).toHaveLength(1);
      expect(res1[0].ok).toBe(true);
      expect(JSON.parse(fs.readFileSync(markerGlobal, "utf8")).payload.channelId).toBe("ch_1");
      expect(fs.existsSync(markerProj)).toBe(false);

      runner.trustWorkspace(projDir);
      const res2 = await runner.emit("turn.completed", { channelId: "ch_2" }, { workspaceRoot: projDir });
      expect(res2).toHaveLength(2);
      expect(fs.existsSync(markerProj)).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  });
});

describe("dispatch.before", () => {
  let root: string;
  let runner: UserHooksRunner;
  const payload: DispatchBeforePayload = {
    kind: "turn", runtimeType: "antigravity", model: "fixture", botId: "bot", channelId: "ch_1",
  };
  const onEmit = vi.fn();
  const hook = (script: string) => ({
    event: "dispatch.before" as const, command: process.execPath, args: ["-e", script], timeoutMs: 3000,
  });
  const options = { locale: "en-US" as const };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "hao-guard-"));
    onEmit.mockClear();
    runner = new UserHooksRunner({ globalHooksPath: path.join(root, "hooks.json"), onEmit });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  });

  it("short-circuits with no active blocking hooks and leaves the observer untouched", () => {
    runner.saveGlobalRules([{ ...hook("process.exit(2)"), enabled: false }, { ...hook("process.exit(1)"), event: "turn.completed" }]);
    expect(runner.checkDispatchBefore(payload)).toBeUndefined();
    expect(onEmit).not.toHaveBeenCalled();
    expect(runner.getLog()).toEqual([]);
  });

  it("sends the usual stdin envelope and allows an exit of zero", async () => {
    const probe = path.join(root, "probe.json");
    const script = "const fs=require('node:fs');fs.writeFileSync(process.argv[1],fs.readFileSync(0));";
    runner.saveGlobalRules([{
      ...hook(script), args: ["-e", script, probe],
    }]);
    await expect(runner.checkDispatchBefore(payload)).resolves.toBeUndefined();
    const recorded = JSON.parse(fs.readFileSync(probe, "utf8"));
    expect(recorded).toEqual({ event: "dispatch.before", at: expect.any(String), payload });
    expect(new Date(recorded.at).toISOString()).toBe(recorded.at);
    expect(runner.getLog()).toMatchObject([{ ok: true, exitCode: 0 }]);
    expect(onEmit).toHaveBeenCalledExactlyOnceWith("dispatch.before", "ch_1", false);
  });

  it("runs global then trusted workspace rules in order and stops at the first rejection", async () => {
    const workspace = path.join(root, "project");
    fs.mkdirSync(workspace);
    runner.trustWorkspace(workspace);
    const global = runner.createHook({ scope: "global", rule: hook(""), actor: "test" });
    const denied = runner.createHook({ scope: "workspace", workspaceRoot: workspace, actor: "test", rule: hook(
      "process.stdout.write('not the reason');process.stderr.write('VPN offline',()=>{process.exitCode=9})"
    ) });
    runner.createHook({ scope: "workspace", workspaceRoot: workspace, actor: "test", rule: hook("process.exit(10)") });
    await expect(runner.checkDispatchBefore(payload)).resolves.toBeUndefined();
    await expect(runner.checkDispatchBefore(payload, { ...options, workspaceRoot: workspace }))
      .rejects.toThrow(new RegExp(denied.id + ".*Exit code 9.*VPN offline"));
    const log = runner.getLog();
    expect(log.map(entry => [entry.hookId, entry.ok])).toEqual([[denied.id, false], [global.id, true], [global.id, true]]);
    expect(log[0].exitCode).toBe(9);
    expect(log[0].error?.length).toBeLessThan(540);
    expect(log[0].error).not.toContain("not the reason");
    expect(onEmit).toHaveBeenLastCalledWith("dispatch.before", "ch_1", true);
  });

  it("drops oversized output and redacts configured and inherited secrets from diagnostics", async () => {
    const credential = "fixture-opaque-credential";
    const envToken = "fixture-inherited-token";
    vi.stubEnv("HAO_HOOK_TEST_TOKEN", envToken);
    runner = new UserHooksRunner({
      globalHooksPath: path.join(root, "hooks.json"),
      outputGuard: new OutboundSecretGuard({ getConfiguredSecrets: () => [credential] }),
    });
    runner.saveGlobalRules([hook(`console.error('${credential}', process.env.HAO_HOOK_TEST_TOKEN, 'probe offline'); process.exitCode=9`)]);
    await expect(runner.checkDispatchBefore(payload, options)).rejects.toThrow("Exit code 9 · [REDACTED_SECRET] [REDACTED_SECRET] probe offline");
    expect(runner.getLog()[0].error).not.toMatch(/fixture-/);
    expect(runner.getLog()[0].error).toContain("probe offline");

    runner.saveGlobalRules([hook("process.stderr.write('x'.repeat(200000)+' partial-token-suffix',()=>{process.exitCode=9})")]);
    await expect(runner.checkDispatchBefore(payload, options)).rejects.toThrow(/Exit code 9$/);
    expect(runner.getLog()[0].error).toBe("Exit code 9");
  });

  it("kills a timed-out hook and its subprocess and records a denial", async () => {
    const pidFile = path.join(root, "pid");
    const heartbeatFile = path.join(root, "heartbeat");
    const grandchild = "setInterval(()=>require('node:fs').appendFileSync(process.argv[1],'x'),25)";
    const script = [
      "const fs = require('node:fs');",
      "fs.writeFileSync(process.argv[1], String(process.pid));",
      `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}, process.argv[2]], { stdio: 'ignore' });`,
      "setInterval(()=>{},1000);",
    ].join("\n");
    runner.saveGlobalRules([{
      ...hook(script), timeoutMs: 1800, args: ["-e", script, pidFile, heartbeatFile],
    }]);
    await expect(runner.checkDispatchBefore(payload, options)).rejects.toThrow("Timed out after 1800 ms");
    expect(runner.getLog()).toMatchObject([{ ok: false, exitCode: null }]);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
    const written = fs.statSync(heartbeatFile).size;
    expect(written).toBeGreaterThan(0);
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(fs.statSync(heartbeatFile).size).toBe(written);
  });

  it("rejects process launch errors", async () => {
    runner.saveGlobalRules([{ event: "dispatch.before", command: path.join(root, "missing-executable") }]);
    await expect(runner.checkDispatchBefore(payload, options)).rejects.toThrow(/Process error.*ENOENT/);
    expect(runner.getLog()).toMatchObject([{ ok: false, exitCode: null }]);
  });

  it.skipIf(process.platform === "win32")("rejects signal termination", async () => {
    runner.saveGlobalRules([hook("process.kill(process.pid,'SIGTERM')")]);
    await expect(runner.checkDispatchBefore(payload, options)).rejects.toThrow("Process terminated by signal SIGTERM");
    expect(runner.getLog()).toMatchObject([{ ok: false, exitCode: null }]);
  });

  it("continues observational events after a nonzero exit and ignores their output", async () => {
    runner.saveGlobalRules([
      { ...hook("console.error('ignored');process.exitCode=5"), event: "turn.completed" },
      { ...hook(""), event: "turn.completed" },
    ]);
    const result = await runner.emit("turn.completed", { channelId: "ch_1" });
    expect(result.map(entry => [entry.ok, entry.exitCode, entry.error])).toEqual([[false, 5, undefined], [true, 0, undefined]]);
    expect(onEmit).toHaveBeenCalledExactlyOnceWith("turn.completed", "ch_1", true);
  });

  it("strips ELECTRON_RUN_AS_NODE and appends bundled node bin dir at the tail of hook env PATH", () => {
    const win = process.platform === "win32";
    const bundledRoot = path.join(root, "node-runtime");
    const bundledBin = win ? bundledRoot : path.join(bundledRoot, "bin");
    const sysDir = path.join(root, "sys-bin");
    fs.mkdirSync(bundledBin, { recursive: true });
    fs.mkdirSync(sysDir, { recursive: true });

    const env = buildHookSpawnEnv({
      PATH: sysDir,
      ELECTRON_RUN_AS_NODE: "1",
      electron_run_as_node: "1",
      HAOAGENT_BUNDLED_NODE_DIR: bundledRoot,
      KEEP_ME: "yes",
    });
    expect(Object.keys(env).some((key) => key.toUpperCase() === "ELECTRON_RUN_AS_NODE")).toBe(false);
    expect(env.KEEP_ME).toBe("yes");
    expect(env.PATH).toBe([sysDir, bundledBin].join(win ? ";" : ":"));
  });
});
