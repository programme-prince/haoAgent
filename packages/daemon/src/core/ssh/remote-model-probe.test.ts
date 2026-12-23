import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { Client } from "ssh2";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REMOTE_CONFIG_FALLBACK } from "./remote-model-probe.js";
import { parseRemoteShellEnvOutput, REMOTE_SHELL_ENV_SCRIPT, resolveRemoteShellEnv } from "./remote-shell-env.js";
import {
  buildRemoteProbeScript, buildRemoteSpawnCommand, parseRemoteProbeOutput, probeRemoteRuntimes,
} from "./ssh-exec-transport.js";

const bins = ["claude", "codex", "pi", "opencode"];
const binaryRows = bins.map(bin => "BIN=" + bin + "\t/bin/" + bin).join("\n");
let home: string;
let server: Server | undefined;

function write(file: string, data: unknown) {
  const dest = path.join(home, file);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, typeof data === "string" ? data : JSON.stringify(data));
}

async function serve(handler: RequestListener) {
  server = createServer(handler);
  await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no test port");
  return "http://127.0.0.1:" + address.port;
}

// Run the exact heredoc the transport sends, even on Windows without a POSIX shell.
async function probe(extra: Record<string, string> = {}) {
  let output = "";
  const client = {
    exec(command: string, done: (error: null, stream: PassThrough) => void) {
      const code = command.split("<<'HAOAGENT_MODELS'\n")[1].split("\nHAOAGENT_MODELS")[0];
      const proc = spawn(process.execPath, ["-", ...bins], {
        env: { HOME: home, ...extra }, cwd: home, windowsHide: true,
      });
      const stream = Object.assign(new PassThrough(), { stderr: proc.stderr });
      done(null, stream);
      stream.write(binaryRows + "\n");
      proc.stdout.on("data", chunk => {
        output += chunk;
        stream.write(chunk);
      });
      proc.on("close", code => {
        if (code !== 0) stream.destroy(new Error("probe failed"));
        else stream.end();
      });
      proc.stdin.end(code);
    },
  } as unknown as Client;
  const result = await probeRemoteRuntimes(client, new AbortController().signal);
  return { output, get: (type: string) => result.runtimes.find(r => r.type === type)! };
}

describe("SSH remote model probe", () => {
  beforeEach(() => { home = fs.mkdtempSync(path.resolve(".probe-")); });
  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
    server = undefined;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("merges Claude settings with the configured service for Claude, without returning secrets", async () => {
    const calls: string[] = [];
    const base = await serve((req, res) => {
      calls.push(req.url + " " + req.headers.authorization);
      if (req.url !== "/v1/models") return res.writeHead(404).end();
      res.end(JSON.stringify({ data: [
        { id: "custom", description: "private" }, { id: "my-secret" }, { id: "group/router" },
        { id: "bad\nBIN=pi" }, "alias", { id: "hidden-my-secret" },
      ] }));
    });
    write(".claude/settings.json", {
      model: "configured", modelPicker: { options: [{ model: "alias" }] },
      env: {
        ANTHROPIC_BASE_URL: base + "/anthropic", ANTHROPIC_AUTH_TOKEN: "my-secret",
        ANTHROPIC_MODEL: "current", ANTHROPIC_DEFAULT_OPUS_MODEL: "opus[1m]",
      },
    });
    const { output, get } = await probe();
    expect(calls).toEqual(["/anthropic/v1/models Bearer my-secret", "/v1/models Bearer my-secret"]);
    expect(output).not.toMatch(/private|secret|group\/|bad|BIN=/);
    expect(get("claude-sdk").models?.map(m => m.id)).toEqual(["current", "configured", "opus[1m]", "alias", "custom"]);
    expect(get("claude-sdk").models?.[0].isDefault).toBe(true);
    expect(get("acp")).toBeUndefined();
  });

  it("never follows HTTP redirects and keeps configured models on service errors", async () => {
    const calls: string[] = [];
    const base = await serve((req, res) => {
      calls.push(req.url + " " + req.headers["x-api-key"]);
      res.writeHead(302, { Location: "/elsewhere" }).end();
    });
    write("custom/settings.json", {
      model: "own", env: { ANTHROPIC_API_KEY: "secret", ANTHROPIC_BASE_URL: base + "/v1/" },
    });
    const { get, output } = await probe({ CLAUDE_CONFIG_DIR: path.join(home, "custom") });
    expect(calls).toEqual(["/v1/models secret"]);
    expect(output).not.toContain("secret");
    expect(get("claude-sdk").models?.map(m => m.id)).toEqual(["own"]);
  });

  it("bounds HTTP response size and preserves the CLI default", async () => {
    const base = await serve((_req, res) => {
      res.end(JSON.stringify({ data: ["unexpected"], padding: "a".repeat(513 * 1024) }));
    });
    const { get } = await probe({ ANTHROPIC_BASE_URL: base, ANTHROPIC_MODEL: "configured" });
    expect(get("claude-sdk").models?.map(m => m.id)).toEqual(["configured"]);
  });

  it("checks only the active Codex provider in the SSH environment and reads catalog and cache", async () => {
    write(".codex/config.toml", [
      'model = "ignored"', 'model_provider = "inactive"', 'profile = "work"',
      'model_catalog_json = "catalog.json"', '[model_providers.inactive]', 'env_key = "OTHER_KEY"',
      '[profiles.work]', 'model_provider = "gateway"', 'model = "current"',
      '[model_providers."gateway"] # selected', "env_key = 'CUSTOM_API_KEY' # required",
    ].join("\n"));
    write(".codex/catalog.json", { data: [{ slug: "first" }, { id: "group/router" }] });
    write(".codex/models_cache.json", { models: [
      { model: "current" }, { slug: "hidden", visibility: "hide" }, { hidden: true, id: "old" },
      { id: "last" },
    ] });
    const missing = await probe({ CUSTOM_API_KEY: " " });
    expect(missing.get("codex-app")).toMatchObject({
      available: false, hint: expect.stringContaining("缺少环境变量 CUSTOM_API_KEY"), authStatus: "unauthenticated",
    });
    expect(missing.get("claude-sdk").available).toBe(true);
    const present = await probe({ CUSTOM_API_KEY: "never-print-this" });
    expect(present.output).not.toMatch(/never-print-this|OTHER_KEY/);
    expect(present.get("codex-app").available).toBe(true);
    expect(present.get("codex-app").models?.map(m => m.id)).toEqual(["current", "first", "last"]);
  });

  it("probes Codex default and per-model reasoning efforts", async () => {
    write(".codex/config.toml", [
      'profile = "work"', 'model = "ignored"', 'model_reasoning_effort = "low"',
      '[profiles.work]', 'model = "current"', 'model_reasoning_effort = "minimal"',
    ].join("\n"));
    write(".codex/models_cache.json", { models: [
      { model: "current", default_reasoning_level: "high", supported_reasoning_levels: ["low", "high"] },
      { slug: "other", supportedReasoningEfforts: [{ reasoningEffort: "low" }, "max"] },
      { id: "plain" },
    ] });
    const { get, output } = await probe();
    expect(output).toContain("EFFORT=codex\tminimal");
    expect(get("codex-app").models).toEqual([
      { id: "current", label: "current", isDefault: true, reasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" },
      { id: "other", label: "other", isDefault: false, reasoningEfforts: ["low", "max"], defaultReasoningEffort: "minimal" },
      { id: "plain", label: "plain", isDefault: false, defaultReasoningEffort: "minimal" },
    ]);
  });

  it("bounds effort metadata to the same 96-model window as MODEL rows", async () => {
    write(".codex/models_cache.json", { models: Array.from({ length: 120 }, (_, i) => ({
      slug: "m" + i, supported_reasoning_levels: ["low", "high"],
    })) });
    const { output, get } = await probe();
    expect((output.match(/^MODEL_EFFORT=codex\t/gm) ?? []).length).toBe(96);
    const models = get("codex-app").models ?? [];
    expect(models).toHaveLength(96);
    expect(models.every(m => Array.isArray(m.reasoningEfforts))).toBe(true);
  });

  it("caps total effort metadata so huge catalogs stay under the probe output limit", async () => {
    const efforts = Array.from({ length: 40 }, (_, j) => "e" + String(j).padStart(2, "0") + "_" + "x".repeat(34));
    write(".codex/models_cache.json", { models: Array.from({ length: 120 }, (_, i) => ({
      slug: "m" + i, supported_reasoning_levels: efforts,
    })) });
    const { output } = await probe();
    const count = (output.match(/^MODEL_EFFORT=codex\t/gm) ?? []).length;
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThan(96);
    expect(output.length).toBeLessThan(128 * 1024);
  });

  it("detects missing env_key and reads native CLI configs on a Python-only host", ctx => {
    write(".codex/config.toml", 'model_provider="custom"\nmodel="codex-test"\n[model_providers.custom]\nenv_key="REQUIRED_KEY"');
    write(".codex/models_cache.json", { models: [{ slug: "alternate" }, { slug: "group/filtered" }] });
    write(".claude/settings.json", { model: "claude-test" });
    const python = process.platform === "win32" ? "python" : "python3";
    const result = spawnSync(python, ["-I", "-", "claude", "codex"], {
      cwd: home, input: REMOTE_CONFIG_FALLBACK, encoding: "utf8", windowsHide: true,
      env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    if ((result.error as NodeJS.ErrnoException)?.code === "ENOENT") return ctx.skip();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("MISSING_ENV=codex\tREQUIRED_KEY");
    expect(result.stdout).toContain("MODEL=codex\talternate");
    expect(result.stdout).toContain("MODEL=claude\tclaude-test");
    expect(result.stdout).not.toContain("group/");
  });

  it("emits Codex effort metadata from the Python fallback", ctx => {
    write(".codex/config.toml", 'model = "codex-test"\nmodel_reasoning_effort = "minimal"\n');
    write(".codex/models_cache.json", { models: [
      { slug: "alternate", default_reasoning_level: "high", supported_reasoning_levels: ["low", "high"] },
    ] });
    const python = process.platform === "win32" ? "python" : "python3";
    const result = spawnSync(python, ["-I", "-", "codex"], {
      cwd: home, input: REMOTE_CONFIG_FALLBACK, encoding: "utf8", windowsHide: true,
      env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    if ((result.error as NodeJS.ErrnoException)?.code === "ENOENT") return ctx.skip();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("EFFORT=codex\tminimal");
    expect(result.stdout).toContain("MODEL_EFFORT=codex\talternate\thigh\tlow,high");
  });

  it("bounds Python fallback effort metadata to the 96-model window", ctx => {
    write(".codex/models_cache.json", { models: Array.from({ length: 120 }, (_, i) => ({
      slug: "m" + i, supported_reasoning_levels: ["low", "high"],
    })) });
    const python = process.platform === "win32" ? "python" : "python3";
    const result = spawnSync(python, ["-I", "-", "codex"], {
      cwd: home, input: REMOTE_CONFIG_FALLBACK, encoding: "utf8", windowsHide: true,
      env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    if ((result.error as NodeJS.ErrnoException)?.code === "ENOENT") return ctx.skip();
    expect(result.status, result.stderr).toBe(0);
    expect((result.stdout.match(/^MODEL_EFFORT=codex\t/gm) ?? []).length).toBe(96);
  });

  it("caps total effort metadata in the Python fallback", ctx => {
    const efforts = Array.from({ length: 40 }, (_, j) => "e" + String(j).padStart(2, "0") + "_" + "x".repeat(34));
    write(".codex/models_cache.json", { models: Array.from({ length: 120 }, (_, i) => ({
      slug: "m" + i, supported_reasoning_levels: efforts,
    })) });
    const python = process.platform === "win32" ? "python" : "python3";
    const result = spawnSync(python, ["-I", "-", "codex"], {
      cwd: home, input: REMOTE_CONFIG_FALLBACK, encoding: "utf8", windowsHide: true,
      env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    if ((result.error as NodeJS.ErrnoException)?.code === "ENOENT") return ctx.skip();
    expect(result.status, result.stderr).toBe(0);
    const count = (result.stdout.match(/^MODEL_EFFORT=codex\t/gm) ?? []).length;
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThan(96);
    expect(result.stdout.length).toBeLessThan(128 * 1024);
  });

  it("stops a stalled catalog request without dropping configured models", async () => {
    const base = await serve((_req, res) => { res.write('{"data":['); });
    const { get } = await probe({ ANTHROPIC_BASE_URL: base, ANTHROPIC_MODEL: "fallback" });
    expect(get("claude-sdk").models?.map(m => m.id)).toEqual(["fallback"]);
  }, 7500);

  it("leaves ordinary login and inactive providers alone, and reads pi settings without executing config", async () => {
    write(".codex/config.toml", '[model_providers.inactive]\nenv_key="OTHER_KEY"');
    write(".codex/models_cache.json", "not-json");
    write(".pi/agent/settings.json", { defaultModel: "pi-default" });
    write(".pi/agent/models.json", { providers: { test: { models: [{ id: "pi-extra" }] } } });
    const { get } = await probe();
    expect(get("codex-app")).toMatchObject({ available: true, models: [] });
    expect(get("pi").models?.map(m => m.id)).toEqual(["pi-default", "pi-extra"]);
    expect(get("opencode")).toMatchObject({ available: false, models: [], hint: expect.stringContaining("不支持") });
  });

  it("rejects inherited route aliases at the SSH process boundary", () => {
    for (const name of ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "OPENAI_MODEL"]) {
      expect(() => buildRemoteSpawnCommand({
        command: "claude", cwd: "/srv/app", args: [], env: { [name]: " Group/local" },
      })).toThrow("路由别名");
    }
  });

  it("loads login-shell exports from remote rc files for probe and CLI spawn", () => {
    const base = ["PATH=/usr/bin:/bin", "HOME=/home/dev", "SHELL=/bin/bash", "LANG=C"].join("\0") + "\0";
    const interactive = [
      "PATH=/opt/tools/bin:/usr/bin:/bin", "HOME=/home/dev", "LANG=C",
      "QINGYANGWANXI_API_KEY=dummy-shell-value", "ANTHROPIC_MODEL=claude-x", "EMPTY=", "BAD-NAME=x",
      "PWD=/home/dev/project", "PS1=prompt$ ", "LS_COLORS=di=01;34",
    ].join("\0") + "\0";
    const output = [
      "motd noise\n",
      "__HAOAGENT_ENV_BASE__", base, "__HAOAGENT_ENV_SHELL__",
      "__HAOAGENT_IENV_BEGIN__", interactive, "__HAOAGENT_IENV_END__",
      "__HAOAGENT_IENV_BEGIN__", "OPENAI_API_KEY=from-profile\0ANTHROPIC_MODEL=other\0", "__HAOAGENT_IENV_END__",
      "__HAOAGENT_ENV_END__",
    ].join("");
    expect(parseRemoteShellEnvOutput(output)).toEqual({
      env: { QINGYANGWANXI_API_KEY: "dummy-shell-value", ANTHROPIC_MODEL: "claude-x", OPENAI_API_KEY: "from-profile" },
      path: "/opt/tools/bin:/usr/bin:/bin",
    });
    expect(parseRemoteShellEnvOutput("no markers")).toEqual({ env: {} });
    expect(parseRemoteShellEnvOutput("__HAOAGENT_ENV_BASE__A=1\0__HAOAGENT_ENV_SHELL____HAOAGENT_ENV_END__")).toEqual({ env: {} });
  });

  it("passes resolved shell env into probe and spawn commands without leaking spawned secrets", () => {
    const shellEnv = {
      env: { QINGYANGWANXI_API_KEY: "from-shell", OPENAI_API_KEY: "from-shell", PATH: "/bad" },
      path: "/opt/tools/bin:/usr/bin",
    };
    const script = buildRemoteProbeScript(shellEnv);
    expect(script).toContain(`export PATH="$PATH":'/opt/tools/bin:/usr/bin'`);
    expect(script).toContain(`env QINGYANGWANXI_API_KEY='from-shell' OPENAI_API_KEY='from-shell' node - "$@"`);
    expect(script).toContain(`env QINGYANGWANXI_API_KEY='from-shell' OPENAI_API_KEY='from-shell' python3 -I - "$@"`);
    expect(script).not.toContain("PATH='/bad'");

    const cmd = buildRemoteSpawnCommand({
      command: "codex", args: ["app-server"], cwd: "/srv/app",
      env: { QINGYANGWANXI_API_KEY: "from-bot", HAOAGENT_HUB_TOKEN: "hb_123" },
    }, shellEnv);
    expect(cmd).toContain(`export PATH="$PATH":'/opt/tools/bin:/usr/bin'`);
    expect(cmd).toContain(
      `exec env QINGYANGWANXI_API_KEY='from-bot' OPENAI_API_KEY='from-shell' HAOAGENT_HUB_TOKEN='hb_123' 'codex' 'app-server'`,
    );
  });

  it("resolves shell env through the SSH client and degrades when unavailable", async () => {
    const payload = [
      "__HAOAGENT_ENV_BASE__PATH=/bin\0HOME=/home/dev\0__HAOAGENT_ENV_SHELL__",
      "__HAOAGENT_IENV_BEGIN__PATH=/usr/local/bin:/bin\0HOME=/home/dev\0QINGYANGWANXI_API_KEY=abc\0__HAOAGENT_IENV_END__",
      "__HAOAGENT_ENV_END__",
    ].join("");
    const commands: string[] = [];
    const client = {
      exec(command: string, cb: (error: null, stream: PassThrough) => void) {
        commands.push(command);
        const stream = Object.assign(new PassThrough(), { stderr: new PassThrough(), close() {} });
        cb(null, stream);
        stream.write(payload);
        stream.end();
      },
    } as unknown as Client;
    const resolved = await resolveRemoteShellEnv(client, new AbortController().signal);
    expect(commands).toEqual([REMOTE_SHELL_ENV_SCRIPT]);
    expect(resolved).toEqual({ env: { QINGYANGWANXI_API_KEY: "abc" }, path: "/usr/local/bin:/bin" });

    const failing = { exec() { throw new Error("ssh down"); } } as unknown as Client;
    expect(await resolveRemoteShellEnv(failing, new AbortController().signal)).toEqual({ env: {} });
  });

  it("remote shell env script is valid shell syntax when bash is available", ctx => {
    const result = spawnSync("bash", ["-n", "-c", REMOTE_SHELL_ENV_SCRIPT], { encoding: "utf8", windowsHide: true });
    if ((result.error as NodeJS.ErrnoException)?.code === "ENOENT") return ctx.skip();
    expect(result.status, result.stderr).toBe(0);
  });

  it("attaches probed effort metadata and ignores malformed effort lines", () => {
    const { runtimes } = parseRemoteProbeOutput([
      binaryRows, "MODEL=codex\tr1\tdefault", "MODEL=codex\tr2",
      "EFFORT=codex\tminimal", "EFFORT=codex\tbad effort",
      "MODEL_EFFORT=codex\tr1\thigh\tlow,high,high,bad effort",
      "MODEL_EFFORT=codex\tbad id\tlow\tlow",
      "MODEL_EFFORT=claude\tc1\tbogus\t",
    ].join("\n"));
    expect(runtimes.find(r => r.type === "codex-app")?.models).toEqual([
      { id: "r1", label: "r1", isDefault: true, reasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" },
      { id: "r2", label: "r2", isDefault: false, defaultReasoningEffort: "minimal" },
    ]);
    expect(runtimes.find(r => r.type === "claude-sdk")?.models).toEqual([]);
  });

  it("rejects invalid, group and duplicate IDs even in untrusted wire data", () => {
    const { runtimes } = parseRemoteProbeOutput([
      binaryRows, "MODEL=claude\t" + "x".repeat(121), "MODEL=claude\tGrOuP/bad", "MODEL=claude\tbad id", "MODEL=claude\tgood",
      "MODEL=claude\tgood", "MODEL=opencode\tno", "MISSING_ENV=claude\tBAD KEY",
      ...Array.from({ length: 120 }, (_, i) => "MODEL=pi\tmodel-" + i),
    ].join("\n"));
    expect(runtimes.find(r => r.type === "claude-sdk")).toMatchObject({ available: true, models: [{ id: "good" }] });
    expect(runtimes.find(r => r.type === "pi")?.models).toHaveLength(96);
    expect(runtimes.find(r => r.type === "opencode")?.models).toEqual([]);
  });
});
