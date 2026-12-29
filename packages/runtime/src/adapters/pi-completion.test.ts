import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discoverPiModels, readPiLocalAccountSummary } from "./pi-models.js";
import {
  buildPiMcpExtension,
  buildRemotePiMcpWrapper,
  sanitizePiMcpServerName,
  writeTempPiMcpExtension,
} from "./pi-mcp.js";
import {
  findNativeWindowsBash,
  isLegacyWslBashPath,
  resolveWindowsPiShellEnv,
} from "./pi-shell.js";
import { PiAdapter } from "./pi.js";
import type { ProcessSpawnSpec, ProcessTransport, SpawnedTransportProcess } from "../transport.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "hao-pi-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Pi model discovery & read-only account summary", () => {
  it("parses models-store.json, models.json, settings.json, and auth.json via PI_CODING_AGENT_DIR without exposing secrets", () => {
    const piDir = makeTempDir("hao-pi-cfg-");
    const secretKey = "sk-super-secret-pi-token";
    fs.writeFileSync(
      path.join(piDir, "settings.json"),
      JSON.stringify({ defaultProvider: "magpie", defaultModel: "group/fast-chat" })
    );
    fs.writeFileSync(
      path.join(piDir, "auth.json"),
      JSON.stringify({ deepseek: { apiKey: secretKey }, emptyProvider: {} })
    );
    fs.writeFileSync(
      path.join(piDir, "models-store.json"),
      JSON.stringify({
        deepseek: {
          models: [
            {
              id: "deepseek-flash",
              name: "DeepSeek V4.1 Flash",
              provider: "deepseek",
              type: "chat",
              reasoning: true,
              contextWindow: 1000000,
              cost: { input: 0.3, output: 1.2 },
              thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", max: "max" },
            },
            {
              id: "img-gen",
              name: "Image Model",
              provider: "deepseek",
              type: "image",
            },
          ],
        },
      })
    );
    fs.writeFileSync(
      path.join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          magpie: {
            apiKey: secretKey,
            name: "Magpie Gateway",
            models: [
              {
                id: "group/fast-chat",
                name: "Fast Chat",
                reasoning: true,
                contextWindow: 256000,
                cost: { input: 0, output: 0 },
              },
              {
                id: "no-think",
                name: "No Think",
                reasoning: false,
              },
            ],
          },
        },
      })
    );

    const summary = readPiLocalAccountSummary({ env: { PI_CODING_AGENT_DIR: piDir } });
    expect(summary.configDir).toBe(path.resolve(piDir));
    expect(summary.authProviders).toEqual(["deepseek"]);
    expect(summary.catalogProviders).toEqual(["deepseek", "magpie"]);
    expect(summary.modelCount).toBe(3);
    expect(JSON.stringify(summary)).not.toContain(secretKey);

    const models = discoverPiModels({ env: { PI_CODING_AGENT_DIR: piDir } });
    // Default model is hoisted first with full provider prefix so gateway IDs never collide
    expect(models[0]).toMatchObject({
      id: "magpie/group/fast-chat",
      label: "Fast Chat",
      providerId: "magpie",
      providerLabel: "Magpie Gateway",
      isDefault: true,
      contextWindow: 256000,
      isFree: true,
    });
    const ds = models.find((m) => m.id === "deepseek/deepseek-flash");
    expect(ds).toMatchObject({
      label: "DeepSeek V4.1 Flash",
      providerId: "deepseek",
      contextWindow: 1000000,
      costLabel: "$0.3/$1.2",
    });
    // minimal and medium are mapped to null (hidden), off/low/high kept, max opted in
    expect(ds?.reasoningEfforts).toEqual(["off", "low", "high", "max"]);
    expect(models.find((m) => m.id === "magpie/no-think")?.reasoningEfforts).toEqual([]);
    expect(models.find((m) => m.id.includes("img-gen"))).toBeUndefined();
  });

  it("keeps gateway models whose raw id matches another provider's provider/model id distinct", () => {
    const piDir = makeTempDir("hao-pi-collide-");
    fs.writeFileSync(
      path.join(piDir, "settings.json"),
      JSON.stringify({ defaultProvider: "magpie", defaultModel: "deepseek/deepseek-flash" })
    );
    fs.writeFileSync(
      path.join(piDir, "models-store.json"),
      JSON.stringify({
        deepseek: { models: [{ id: "deepseek-flash", name: "DeepSeek Direct" }] },
      })
    );
    fs.writeFileSync(
      path.join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          magpie: {
            models: [
              { id: "deepseek/deepseek-flash", name: "DeepSeek via Magpie" },
              { id: "magpie/already-prefixed", name: "Already Prefixed" },
            ],
          },
        },
      })
    );
    const models = discoverPiModels({ env: { PI_CODING_AGENT_DIR: piDir } });
    expect(models.map((m) => m.id)).toEqual([
      "magpie/deepseek/deepseek-flash",
      "deepseek/deepseek-flash",
      "magpie/already-prefixed",
    ]);
    expect(models[0].isDefault).toBe(true);
    expect(models[0].providerId).toBe("magpie");
    expect(models[1].isDefault).toBeUndefined();
    expect(models[1].providerId).toBe("deepseek");
  });

  it("handles missing, corrupt, and oversized files gracefully", () => {
    const piDir = makeTempDir("hao-pi-bad-");
    fs.writeFileSync(path.join(piDir, "models-store.json"), "{broken json");
    fs.writeFileSync(path.join(piDir, "models.json"), "x".repeat(200));
    const models = discoverPiModels({
      env: { PI_CODING_AGENT_DIR: piDir },
      maxBytes: 100,
    });
    expect(models).toEqual([]);
  });
});

describe("Pi MCP bridge extension & secret isolation", () => {
  it("sanitizes server names and keeps all tokens/env values out of generated extension source", () => {
    expect(sanitizePiMcpServerName("haoagent-hub")).toBe("haoagent-hub");
    expect(sanitizePiMcpServerName("my server.v1")).toBe("my_server_v1");
    expect(sanitizePiMcpServerName("   ")).toBeNull();

    const hubToken = "hub-secret-token-xyz";
    const apiKey = "stdio-api-key-abc";
    const built = buildPiMcpExtension([
      {
        name: "haoagent-hub",
        transport: "http",
        url: "http://127.0.0.1:18790/mcp",
        headers: { Authorization: `Bearer ${hubToken}` },
      },
      {
        name: "fs-tools",
        transport: "stdio",
        command: "npx",
        args: ["-y", "example-mcp"],
        env: { API_KEY: apiKey, EMPTY_OPT: "", PASSTHROUGH: "${EXISTING_VAR}" },
      },
    ], { reservedEnvKeys: new Set(["HAOAGENT_PI_MCP_SECRET_1"]) });

    expect(built).not.toBeNull();
    expect(built!.extensionSource).not.toContain(hubToken);
    expect(built!.extensionSource).not.toContain(apiKey);
    expect(built!.extensionSource).toContain("Bearer ${HAOAGENT_HUB_TOKEN}");
    expect(built!.extensionSource).toContain("${EXISTING_VAR}");
    expect(built!.extensionSource).toContain('"EMPTY_OPT":""');
    expect(built!.env.HAOAGENT_HUB_TOKEN).toBe(hubToken);
    expect(built!.env.HAOAGENT_PI_MCP_SECRET_1).toBeUndefined();
    expect(Object.values(built!.env)).toContain(apiKey);

    const written = writeTempPiMcpExtension(built!.extensionSource);
    expect(fs.existsSync(written.filePath)).toBe(true);
    written.cleanup();
    expect(fs.existsSync(written.dir)).toBe(false);
  });

  it("wraps remote POSIX commands to materialize and clean up the ephemeral extension", () => {
    const built = buildPiMcpExtension([
      {
        name: "haoagent-hub",
        transport: "http",
        url: "http://127.0.0.1:43210/mcp",
        headers: { Authorization: "Bearer secret-remote-token" },
      },
    ])!;
    const wrapped = buildRemotePiMcpWrapper("pi", ["--mode", "json", "-p", "hi"], built.extensionSource);
    expect(wrapped.command).toBe("sh");
    expect(wrapped.args[0]).toBe("-c");
    expect(wrapped.args[1]).toContain("trap cleanup EXIT");
    expect(wrapped.args[1]).toContain('"$bin" -e "$dir/haoagent-mcp.mjs" "$@"');
    expect(wrapped.args[1]).not.toContain("secret-remote-token");
    expect(wrapped.args.slice(3)).toEqual(["pi", "--mode", "json", "-p", "hi"]);
  });

  it("injects temp MCP extension, HAOAGENT_HUB_TOKEN, HAOAGENT_DISPATCH_AUTH, and cleans up after exit", async () => {
    const dir = makeTempDir("hao-pi-run-");
    const captureScript = `
      const fs = require("node:fs");
      const argv = process.argv.slice(2);
      const extIdx = argv.indexOf("-e");
      const extPath = extIdx >= 0 ? argv[extIdx + 1] : null;
      const extContent = extPath && fs.existsSync(extPath) ? fs.readFileSync(extPath, "utf8") : "";
      const out = {
        argv,
        extPath,
        extHasHub: extContent.includes("registerMcpServer") && extContent.includes("haoagent-hub"),
        extLeaksToken: extContent.includes("hub-tok-999"),
        hubTokenEnv: process.env.HAOAGENT_HUB_TOKEN,
        dispatchEnv: process.env.HAOAGENT_DISPATCH_AUTH,
      };
      console.log(JSON.stringify({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: JSON.stringify(out) },
      }));
    `;
    const session = await new PiAdapter().createSession({
      botId: "b1",
      botName: "Bot",
      channelId: "ch1",
      cwd: dir,
      systemPrompt: "sys prompt",
      mcpServers: [
        {
          name: "haoagent-hub",
          transport: "http",
          url: "http://127.0.0.1:18790/mcp",
          headers: { Authorization: "Bearer hub-tok-999" },
        },
      ],
      approvalPolicy: "ask-all",
      runtimeConfig: {
        binary: process.execPath,
        args: ["-e", captureScript, "--"],
        env: { HAOAGENT_DISPATCH_AUTH: "disp-tok-123" },
      },
    });

    const events = [];
    for await (const ev of session.sendTurn("hello")) events.push(ev);
    const last = events.at(-1);
    if (last?.type !== "turn_complete") throw new Error("missing turn_complete");
    const payload = JSON.parse(last.finalText);
    expect(payload.extHasHub).toBe(true);
    expect(payload.extLeaksToken).toBe(false);
    expect(payload.hubTokenEnv).toBe("hub-tok-999");
    expect(payload.dispatchEnv).toBe("disp-tok-123");
    expect(payload.argv.join(" ")).toContain("mcp__haoagent_hub__");
    // Ephemeral extension directory must be cleaned up after exit
    expect(fs.existsSync(payload.extPath)).toBe(false);
  });

  it("passes wrapped command and secret env vars over remote ProcessTransport", async () => {
    const captured: ProcessSpawnSpec[] = [];
    const transport: ProcessTransport = {
      kind: "wsl",
      hostId: "wsl_test",
      spawn(spec: ProcessSpawnSpec): SpawnedTransportProcess {
        captured.push(spec);
        const proc = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          killed: false,
          exitCode: 0,
          signalCode: null,
          kill: vi.fn(() => true),
        });
        queueMicrotask(() => {
          proc.stdout.write(JSON.stringify({
            type: "message_update",
            assistantMessageEvent: { type: "text_delta", delta: "ok" },
          }) + "\n");
          proc.emit("close", 0, null);
        });
        return proc;
      },
    };

    const session = await new PiAdapter().createSession({
      botId: "b1",
      botName: "Bot",
      channelId: "ch1",
      cwd: "/home/dev/proj",
      hostId: "wsl_test",
      transport,
      systemPrompt: "sys",
      mcpServers: [
        {
          name: "haoagent-hub",
          transport: "http",
          url: "http://127.0.0.1:44444/mcp",
          headers: { Authorization: "Bearer wsl-hub-tok" },
        },
      ],
      approvalPolicy: "ask-all",
      runtimeConfig: {
        binary: "pi",
        env: { HAOAGENT_DISPATCH_AUTH: "wsl-disp-tok" },
      },
    });
    for await (const _ of session.sendTurn("ping")) { /* drain */ }

    expect(captured).toHaveLength(1);
    expect(captured[0].command).toBe("sh");
    expect(captured[0].args[1]).toContain("127.0.0.1:44444/mcp");
    expect(captured[0].args[1]).not.toContain("wsl-hub-tok");
    expect(captured[0].env?.HAOAGENT_HUB_TOKEN).toBe("wsl-hub-tok");
    expect(captured[0].env?.HAOAGENT_DISPATCH_AUTH).toBe("wsl-disp-tok");
  });
});

describe("Pi Windows shell resolution (prevent accidental WSL2 bash fallback)", () => {
  it("recognizes legacy WSL bash launchers under System32, Sysnative, and WindowsApps", () => {
    const env = { SystemRoot: "C:\\Windows" };
    expect(isLegacyWslBashPath("C:\\Windows\\System32\\bash.exe", env)).toBe(true);
    expect(isLegacyWslBashPath("C:\\Windows\\Sysnative\\bash.exe", env)).toBe(true);
    expect(isLegacyWslBashPath("C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe", env)).toBe(true);
    expect(isLegacyWslBashPath("D:\\Tools\\Git\\bin\\bash.exe", env)).toBe(false);
  });

  it("discovers Git Bash from git.exe on PATH across custom install drives and prepends it to PATH", () => {
    const fakeGitBash = "E:\\CustomApps\\Git\\bin\\bash.exe";
    const fakeEnv: NodeJS.ProcessEnv = {
      SystemRoot: "C:\\Windows",
      ProgramFiles: "C:\\Program Files",
      Path: "C:\\Windows\\System32;E:\\CustomApps\\Git\\cmd",
    };
    const pathExists = (p: string) =>
      path.win32.normalize(p).toLowerCase() === fakeGitBash.toLowerCase();
    const locateExecutable = (exe: string) => {
      if (exe === "git.exe") return ["E:\\CustomApps\\Git\\cmd\\git.exe"];
      if (exe === "bash.exe") return ["C:\\Windows\\System32\\bash.exe"];
      return [];
    };

    expect(findNativeWindowsBash(fakeEnv, { pathExists, locateExecutable })).toBe(fakeGitBash);

    const piHome = makeTempDir("hao-pi-home-");
    const res = resolveWindowsPiShellEnv(fakeEnv, {
      platform: "win32",
      homeDir: piHome,
      pathExists,
      locateExecutable,
    });
    expect(res.mode).toBe("git-bash-injected");
    expect(res.shellPath).toBe(fakeGitBash);
    expect(res.env.Path?.startsWith("E:\\CustomApps\\Git\\bin;")).toBe(true);
    expect(res.notice).toBeUndefined();
  });

  it("falls back to PowerShell with bilingual notice when no native Windows bash exists", () => {
    const piHome = makeTempDir("hao-pi-ps-");
    const fakeEnv: NodeJS.ProcessEnv = {
      SystemRoot: "C:\\Windows",
      PATH: "C:\\Windows\\System32",
    };
    const res = resolveWindowsPiShellEnv(fakeEnv, {
      platform: "win32",
      homeDir: piHome,
      pathExists: (p) => p.toLowerCase().endsWith("powershell.exe"),
      locateExecutable: (exe) => (exe === "bash.exe" ? ["C:\\Windows\\System32\\bash.exe"] : []),
    });
    expect(res.mode).toBe("powershell-fallback");
    expect(res.usePowerShellFallback).toBe(true);
    expect(res.notice).toContain("PowerShell");
  });

  it("collapses case-variant Path/PATH keys, deduplicates trailing slashes, and discovers SCOOP git bash", () => {
    const scoopGitBash = "F:\\Scoop\\apps\\git\\current\\bin\\bash.exe";
    const fakeEnv: NodeJS.ProcessEnv = {
      SystemRoot: "C:\\Windows",
      SCOOP: "F:\\Scoop",
      Path: "C:\\Windows\\System32;F:\\Scoop\\apps\\git\\current\\bin\\",
      PATH: "C:\\Tools",
    };
    const res = resolveWindowsPiShellEnv(fakeEnv, {
      platform: "win32",
      homeDir: makeTempDir("hao-pi-scoop-"),
      pathExists: (p) => path.win32.normalize(p).toLowerCase() === scoopGitBash.toLowerCase(),
      locateExecutable: () => [],
    });
    expect(res.mode).toBe("git-bash-injected");
    expect(res.shellPath).toBe(scoopGitBash);
    expect(res.env.PATH).toBeUndefined();
    expect(res.env.Path).toBe("F:\\Scoop\\apps\\git\\current\\bin;C:\\Windows\\System32;C:\\Tools");
  });

  it("does not override remote transport environments", () => {
    const env = { PATH: "/usr/bin" };
    const res = resolveWindowsPiShellEnv(env, {
      platform: "win32",
      isRemoteTransport: true,
    });
    expect(res.mode).toBe("native");
    expect(res.env).toBe(env);
  });
});
