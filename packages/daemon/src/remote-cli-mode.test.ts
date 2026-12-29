import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startDaemonServer, type DaemonInstance } from "./server.js";
import type { SFTPWrapper } from "ssh2";
import type { SshGateway } from "./core/ssh/ssh-gateway.js";
import { createRemoteWorkspaceFs, type WorkspaceFs } from "./core/workspace-fs.js";
import { readRemoteLog, remoteContext, remoteMagpie } from "./core/ssh/remote-usage.js";

const hostId = "rh_000000000001";
const sid = "01234567-1234-1234-1234-0123456789ab";
const botId = "ssh-test";
const root = "/srv/my app";
const model = "deepseek-v4-pro";
const remote = { projectId: "remote", runtimeType: "claude-sdk", remoteExecutionMode: "remote-cli" } as const;
let dir: string;
let daemon: DaemonInstance;
const result = (stdout: string) => ({ stdout, stderr: "", exitCode: 0, truncated: false });
const execCommand = vi.fn<SshGateway["execCommand"]>();
const probeRuntimes = vi.fn<SshGateway["probeRuntimes"]>();

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-remote-cli-"));
  const dbPath = path.join(dir, "test.db");
  daemon = await startDaemonServer({ dataDir: dir, dbPath, port: 0, seedDefaults: false,
    startAutomationScheduler: false, watchMemoryFiles: false });
  daemon.settingsStore.updateSettings({ uiLocale: "zh-CN" });
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(`INSERT INTO remote_hosts (id,label,host,port,username,auth_method,source,created_at,updated_at)
      VALUES (?, 'host','127.0.0.1',22,'dev','agent','manual',datetime('now'),datetime('now'))`).run(hostId);
    db.prepare("INSERT INTO projects (id,name,root,host_id) VALUES ('remote','demo',?,?)").run(root, hostId);
  } finally { db.close(); }
  daemon.botRegistry.createBot({ id: botId, name: "test", avatar: "", role: "", persona: "",
    runtimeType: "claude-sdk", runtimeConfig: { binary: "local-only", model: "group/local",
      env: { ANTHROPIC_API_KEY: "local-only", ANTHROPIC_MODEL: "group/local" } },
    workspaceRoot: dir, approvalPolicy: "ask-all", extraMcpServers: [] });
  execCommand.mockReset().mockResolvedValue(result(""));
  probeRuntimes.mockReset().mockResolvedValue({
    runtimes: [{ type: "claude-sdk", available: true, models: [{ id: model, label: model, isDefault: true }] },
      { type: "codex-app", available: true, models: [] }],
    capabilities: { platform: "linux", hasGit: true, hasNode: true, hasTmux: false },
  });
  daemon.collabEngine.setSshGateway({
    probeRuntimes, execCommand,
    withSftp: async () => ({ isDirectory: true }),
    withWorkspaceFs: async (_id: string, fn: (rfs: WorkspaceFs) => Promise<unknown>) =>
      fn({ stat: async () => ({ isDirectory: true }) } as unknown as WorkspaceFs),
    createProcessTransport: () => ({ kind: "ssh", hostId }),
    openReverseTunnel: async () => { throw new Error("disabled"); },
  } as unknown as SshGateway);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await daemon.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

function fixture(usedModel = model) {
  const engine = daemon.collabEngine;
  const channel = engine.createBotSession(botId, remote);
  const ctx = { botId, channelId: channel.id, traceId: "ssh", hopDepth: 0 };
  const usage = { model: usedModel, input: 100, cached: 0, output: 20 };
  const turn: { prompt?: string; attachments?: unknown } = {};
  const launch = vi.spyOn(daemon.runtimeManager.getAdapter("claude-sdk"), "createSession").mockResolvedValue({
    id: "session",
    async *sendTurn(prompt: string, attachments?: unknown) {
      turn.prompt = prompt;
      turn.attachments = attachments;
      yield { type: "session_ready", externalSessionId: sid };
      yield { type: "usage", key: "test", usage, requests: [{ id: "req", genMs: 2000, usage }] };
      yield { type: "turn_complete", finalText: "ok", stopReason: "end_turn" };
    },
    async resolveApproval() {}, async close() {}, async cancelTurn() {},
  });
  const run = (attachments?: any[]) => engine.runBotTurn({ ...ctx, channel: engine.getChannel(channel.id)!, prompt: "hi", parentMessageId: null, attachments });
  return { engine, channel, ctx, launch, run, turn };
}

function remoteSftpFixture(options?: { writeError?: Error }) {
  const dirs = new Set(["/home/dev", "/srv", "/srv/my app"]);
  const files = new Map<string, Buffer>();
  const callbackError = (message: string) => Object.assign(new Error(message), { code: "EEXIST" });
  const sftp = {
    realpath(target: string, cb: (error: Error | null, value?: string) => void) {
      cb(null, target === "." ? "/home/dev" : target);
    },
    stat(target: string, cb: (error: Error | null, attrs?: { mode: number; size: number; mtime: number }) => void) {
      if (dirs.has(target)) return cb(null, { mode: 0o40755, size: 0, mtime: 0 });
      const file = files.get(target);
      if (file) return cb(null, { mode: 0o100644, size: file.length, mtime: 0 });
      cb(new Error("ENOENT"));
    },
    lstat(target: string, cb: (error: Error | null, attrs?: { mode: number; size: number; mtime: number }) => void) {
      if (dirs.has(target)) return cb(null, { mode: 0o40755, size: 0, mtime: 0 });
      const file = files.get(target);
      if (file) return cb(null, { mode: 0o100644, size: file.length, mtime: 0 });
      cb(new Error("ENOENT"));
    },
    mkdir(target: string, cb: (error?: Error | null) => void) {
      if (dirs.has(target)) return cb(callbackError("EEXIST"));
      dirs.add(target);
      cb(null);
    },
    writeFile(target: string, data: Buffer, cb: (error?: Error | null) => void) {
      if (options?.writeError) return cb(options.writeError);
      files.set(target, Buffer.from(data));
      cb(null);
    },
  };
  return { sftp, dirs, files };
}

function installSftpMock(state: ReturnType<typeof remoteSftpFixture>) {
  const withSftp = vi.fn(async (_id: string, run: (sftp: unknown) => Promise<unknown>) => run(state.sftp));
  const withWorkspaceFs = (id: string, run: (rfs: WorkspaceFs) => Promise<unknown>) =>
    withSftp(id, (sftp) => run(createRemoteWorkspaceFs(sftp as SFTPWrapper)));
  daemon.collabEngine.setSshGateway({
    probeRuntimes, execCommand, withSftp, withWorkspaceFs,
    createProcessTransport: () => ({ kind: "ssh", hostId }),
    getHostLabel: () => "host",
    openReverseTunnel: async () => { throw new Error("disabled"); },
  } as unknown as SshGateway);
  return withSftp;
}

function putBotAttachment(name: string, bytes: Buffer): string {
  const uploadDir = path.join(dir, "bots", botId, "workspace", "uploads");
  fs.mkdirSync(uploadDir, { recursive: true });
  fs.writeFileSync(path.join(uploadDir, name), bytes);
  return `workspace/uploads/${name}`;
}

it("uploads remote-cli image and file attachments with byte-identical POSIX paths", async () => {
  const state = remoteSftpFixture();
  const withSftp = installSftpMock(state);
  const image = Buffer.from([0, 1, 2, 255]);
  const file = Buffer.from("remote attachment\n", "utf8");
  const imagePath = putBotAttachment("screen shot.png", image);
  const filePath = putBotAttachment("notes.txt", file);
  const { run, launch, turn } = fixture();

  await run([
    { type: "image", path: imagePath, name: "screen shot.png", mimeType: "image/png", size: image.length },
    { type: "file", path: filePath, name: "notes.txt", mimeType: "text/plain", size: file.length },
  ]);

  expect(launch).toHaveBeenCalledTimes(1);
  expect(withSftp).toHaveBeenCalledTimes(2);
  expect(state.files.size).toBe(2);
  expect([...state.files.keys()].every(value => value.startsWith("/home/dev/.haoagent/uploads/"))).toBe(true);
  expect([...state.files.values()]).toEqual(expect.arrayContaining([image, file]));
  expect(turn.prompt).toContain("/home/dev/.haoagent/uploads/");
  expect(turn.prompt).toContain("screen shot.png");
  expect(turn.prompt).toContain("notes.txt");
  expect(turn.prompt).not.toContain(dir);
  expect((turn.attachments as Array<{ path: string }>).every(att => att.path.startsWith("/home/dev/"))).toBe(true);
});

it("runs dispatch.before before remote CLI attachment and runtime setup", async () => {
  const { run } = fixture();
  const state = remoteSftpFixture();
  const withSftp = installSftpMock(state);
  const createSession = vi.spyOn(daemon.runtimeManager, "createSession");
  const bytes = Buffer.from("guarded remote upload", "utf8");
  const attachmentPath = putBotAttachment("guarded.txt", bytes);
  const hook = daemon.userHooksRunner.createHook({
    scope: "global",
    actor: "test",
    rule: {
      event: "dispatch.before",
      command: process.execPath,
      args: ["-e", `const { payload } = JSON.parse(require("node:fs").readFileSync(0));
        if (payload.runtimeType === "claude-sdk" && payload.cwd === "/srv/my app") {
          console.error("SSH dispatch denied");
          process.exitCode = 17;
        }`],
    },
  });

  const result = await run([{
    type: "file", path: attachmentPath, name: "guarded.txt", mimeType: "text/plain", size: bytes.length,
  }]);

  expect(result.message).toMatchObject({
    status: "error",
    error: { code: "hooks.dispatchBlocked", params: { hookId: hook.id } },
  });
  expect(result.finalText).toContain("SSH dispatch denied");
  expect(withSftp).not.toHaveBeenCalled();
  expect(probeRuntimes).not.toHaveBeenCalled();
  expect(createSession).not.toHaveBeenCalled();
});

it("maps workspace-scope remote-cli attachments without uploading them", async () => {
  const state = remoteSftpFixture();
  const withSftp = installSftpMock(state);
  state.files.set("/srv/my app/docs/design.md", Buffer.from("workspace file", "utf8"));
  const { run, turn } = fixture();
  const attachment = {
    type: "file" as const,
    path: "docs/design.md",
    name: "design.md",
    mimeType: "text/markdown",
    size: 12,
    scope: "workspace" as const,
  };

  await run([attachment]);

  expect(withSftp).toHaveBeenCalledTimes(2);
  expect([...state.files.keys()].some(value => value.includes("/.haoagent/uploads/"))).toBe(false);
  expect(turn.prompt).toContain("/srv/my app/docs/design.md");
  expect(turn.prompt).not.toContain(dir);
});

it("rejects missing workspace-scope remote-cli attachments before creating the session", async () => {
  const state = remoteSftpFixture();
  installSftpMock(state);
  const { run, launch } = fixture();

  const result = await run([{
    type: "file",
    path: "docs/missing.md",
    name: "missing.md",
    mimeType: "text/markdown",
    size: 12,
    scope: "workspace",
  }]);

  expect(launch).not.toHaveBeenCalled();
  expect(result.message.status).toBe("error");
  expect(result.message.error).toMatchObject({ code: "collab.remoteAttachmentUnavailable" });
  expect(result.finalText).toContain("missing.md");
});

it("surfaces remote attachment upload failures before creating the remote CLI session", async () => {
  const state = remoteSftpFixture({ writeError: new Error("SFTP offline") });
  installSftpMock(state);
  const bytes = Buffer.from("cannot upload", "utf8");
  const attachmentPath = putBotAttachment("broken.txt", bytes);
  const { run, launch } = fixture();

  const result = await run([{ type: "file", path: attachmentPath, name: "broken.txt", mimeType: "text/plain", size: bytes.length }]);

  expect(launch).not.toHaveBeenCalled();
  expect(result.message.status).toBe("error");
  expect(result.message.error).toMatchObject({ code: "collab.remoteAttachmentUploadFailed" });
  expect(result.finalText).toContain("broken.txt");
});

it("surfaces a missing local attachment before creating the remote CLI session", async () => {
  installSftpMock(remoteSftpFixture());
  const { run, launch } = fixture();
  const result = await run([{
    type: "image",
    path: "workspace/uploads/missing.png",
    name: "missing.png",
    mimeType: "image/png",
    size: 4,
  }]);

  expect(launch).not.toHaveBeenCalled();
  expect(result.message.status).toBe("error");
  expect(result.message.error).toMatchObject({ code: "collab.remoteAttachmentUnavailable" });
  expect(result.finalText).toContain("missing.png");
});

it("reuses a remote upload for the same attachment across turns", async () => {
  const state = remoteSftpFixture();
  installSftpMock(state);
  const bytes = Buffer.from("dedupe", "utf8");
  const attachmentPath = putBotAttachment("same.txt", bytes);
  const fixtureState = fixture();
  const attachment = { type: "file" as const, path: attachmentPath, name: "same.txt", mimeType: "text/plain", size: bytes.length };

  await fixtureState.run([attachment]);
  await fixtureState.run([attachment]);

  expect(state.files.size).toBe(1);
  expect(fixtureState.launch).toHaveBeenCalledTimes(2);
});

it("keeps local-proxy attachment handling local", async () => {
  const state = remoteSftpFixture();
  const withSftp = installSftpMock(state);
  const bytes = Buffer.from("local proxy", "utf8");
  const attachmentPath = putBotAttachment("local.txt", bytes);
  const engine = daemon.collabEngine;
  const channel = engine.createBotSession(botId, { ...remote, remoteExecutionMode: "local-proxy" });
  const turn: { prompt?: string } = {};
  const launch = vi.spyOn(daemon.runtimeManager.getAdapter("claude-sdk"), "createSession").mockResolvedValue({
    id: "session",
    async *sendTurn(prompt: string) {
      turn.prompt = prompt;
      yield { type: "turn_complete", finalText: "ok", stopReason: "end_turn" };
    },
    async resolveApproval() {}, async close() {}, async cancelTurn() {},
  });

  await engine.runBotTurn({ botId, channel, traceId: "proxy", hopDepth: 0, prompt: "hi", parentMessageId: null,
    attachments: [{ type: "file", path: attachmentPath, name: "local.txt", mimeType: "text/plain", size: bytes.length }] });

  expect(launch).toHaveBeenCalledTimes(1);
  expect(withSftp).toHaveBeenCalledTimes(1);
  expect(state.files.size).toBe(0);
  expect(turn.prompt).toContain(path.join(dir, "bots", botId, attachmentPath));
});

it("uploads attachments supplied through remote-cli steering", async () => {
  const state = remoteSftpFixture();
  installSftpMock(state);
  const bytes = Buffer.from("steer me", "utf8");
  const attachmentPath = putBotAttachment("steer.txt", bytes);
  const engine = daemon.collabEngine;
  const channel = engine.createBotSession(botId, remote);
  const ctx = { botId, channelId: channel.id, traceId: "steer", hopDepth: 0 };
  let releaseTurn!: () => void;
  let started!: () => void;
  const startedPromise = new Promise<void>(resolve => { started = resolve; });
  const turnPromise = new Promise<void>(resolve => { releaseTurn = resolve; });
  let steerPrompt = "";
  let steerAttachments: unknown;
  vi.spyOn(daemon.runtimeManager.getAdapter("claude-sdk"), "createSession").mockResolvedValue({
    id: "session",
    async *sendTurn() {
      started();
      yield { type: "session_ready", externalSessionId: sid };
      await turnPromise;
      yield { type: "turn_complete", finalText: "ok", stopReason: "end_turn" };
    },
    async steerTurn(prompt: string, attachments?: unknown) {
      steerPrompt = prompt;
      steerAttachments = attachments;
    },
    async resolveApproval() {}, async close() {}, async cancelTurn() {},
  });

  const runPromise = engine.runBotTurn({
    ...ctx,
    channel: engine.getChannel(channel.id)!,
    prompt: "hi",
    parentMessageId: null,
  });
  await startedPromise;
  const result = await engine.handleUserMessage(channel.id, {
    content: "continue with this file",
    attachments: [{ type: "file", path: attachmentPath, name: "steer.txt", mimeType: "text/plain", size: bytes.length }],
    mode: "steer",
    sourceGateway: "desktop",
  });
  expect(result.steeredInTurn).toBe(true);
  expect(steerPrompt).toContain("/home/dev/.haoagent/uploads/");
  expect((steerAttachments as Array<{ path: string }>)[0].path).toMatch(/^\/home\/dev\//);
  expect([...state.files.values()]).toEqual([bytes]);
  releaseTurn();
  await runPromise;
});

it("uses only remote health, keeps proxy discovery local and dispatches to the same POSIX workspace", async () => {
  const { engine, channel, ctx, launch } = fixture();
  vi.spyOn(daemon.runtimeManager, "getCachedHealth").mockReturnValue([
    { type: "claude-sdk", available: true, models: [{ id: "group/local", label: "local" }] },
  ]);
  const proxy = engine.createBotSession(botId, { ...remote, remoteExecutionMode: "local-proxy", reuseEmpty: true });
  expect(proxy.id).not.toBe(channel.id);
  expect(await engine.listAvailableModels({ ...ctx, channelId: proxy.id }, {})).toContain("group/local");
  expect(await engine.listAvailableModels(ctx, { runtimeType: "claude-sdk", refresh: true })).toContain(model);
  expect(probeRuntimes).toHaveBeenCalledWith(hostId, true);
  expect(await engine.listAvailableModels(ctx, {})).not.toContain("group/local");
  expect(await engine.listSubsessions(ctx, { includeLastReply: false })).toMatchObject({
    available_runtimes: expect.arrayContaining([expect.objectContaining({ default_model: model })]),
  });
  const task = { title: "test", task: "test", model, waitResult: true, notifyOnComplete: false, timeoutSec: 10 };
  await expect(engine.dispatchSubsession(ctx, { ...task, model: "group/local" })).rejects.toThrow();
  const child = await engine.dispatchSubsession(ctx, task);
  expect(child.status).toBe("completed");
  expect(engine.getChannel(String(child.session_id))).toMatchObject({ hostId, workspaceRoot: root,
    session: { model, remoteExecutionMode: "remote-cli" } });
  expect(launch.mock.calls[0][0]).toMatchObject({ cwd: root, runtimeConfig: { model }, transport: { kind: "ssh" } });
  expect(engine.forkChannelSession(channel.id).channel).toMatchObject({ hostId, session: { remoteExecutionMode: "remote-cli" } });
});

it("never imports local defaults, credentials or account hooks and reads remote context after compaction", async () => {
  const { engine, launch, run, channel } = fixture();
  const prepare = vi.fn(async () => {});
  daemon.runtimeManager.setBeforeCreateSession(prepare);
  daemon.runtimeManager.setRuntimeEnvResolver(() => ({ ANTHROPIC_BASE_URL: "local-only" }));
  expect((await run()).message.status).toBe("done");
  const options = launch.mock.calls[0][0];
  expect(prepare).not.toHaveBeenCalled();
  expect(options.runtimeConfig.model).toBeUndefined();
  expect(JSON.stringify(options.runtimeConfig)).not.toMatch(/local-only|group\/local/);
  expect(options.systemPrompt).toContain("反向隧道");
  expect(options.mcpServers.some(s => s.name === "haoagent-hub")).toBe(false);
  expect(engine.getChannelStats(channel.id).totalCostUsd).toBeGreaterThan(0);
  execCommand.mockResolvedValue(result([
    { type: "assistant", sessionId: sid, message: { usage: { input_tokens: 9999 } } },
    { type: "system", sessionId: sid, subtype: "compact_boundary", compactMetadata: { trigger: "auto", postTokens: 125 } },
    { type: "assistant", sessionId: sid, isSidechain: true, message: { usage: { input_tokens: 999 } } },
  ].map(o => JSON.stringify(o)).join("\n")));
  expect(await engine.getChannelContextUsage(channel.id)).toMatchObject({ tokens: 125, lastCompaction: { automatic: true } });
  expect(execCommand.mock.calls.at(-1)?.[2]).toContain("/projects/-srv-my-app/" + sid);
  execCommand.mockRejectedValue(new Error("offline"));
  expect(await engine.getChannelContextUsage(channel.id)).toBeNull();
  await engine.updateSessionConfig(channel.id, { runtimeType: "codex-app" });
  expect(engine.getChannel(channel.id)?.session?.remoteExecutionMode).toBe("remote-cli");
  await engine.updateSessionConfig(channel.id, { remoteExecutionMode: "local-proxy" });
  expect(engine.getChannel(channel.id)?.session?.model).toBeUndefined();
});

it("rejects unsupported CLI, stale aliases, unlisted models and missing remote keys before spawning", async () => {
  const { engine, launch, run, channel } = fixture();
  expect(() => engine.createBotSession(botId, { ...remote, runtimeType: "opencode" })).toThrow("不支持");
  expect(() => engine.createBotSession(botId, { ...remote, runtimeType: "acp" })).toThrow("不支持");
  expect(() => engine.createBotSession(botId, { ...remote, model: " Group/local " })).toThrow("路由别名");
  await engine.updateSessionConfig(channel.id, { model: "local-only" });
  const missingModel = await run();
  expect(missingModel.message.content).toBe("");
  expect(missingModel.message.error).toMatchObject({
    code: "EXECUTION_FAILED",
    detail: expect.stringContaining("未检测到模型"),
  });
  expect(missingModel.finalText).toContain("未检测到模型");
  probeRuntimes.mockResolvedValue({ ...(await probeRuntimes(hostId)),
    runtimes: [{ type: "claude-sdk", available: false, hint: "缺少远端凭据 TEST_API_KEY" }] });
  const missingKey = await run();
  expect(missingKey.message.error).toMatchObject({
    code: "EXECUTION_FAILED",
    detail: expect.stringContaining("TEST_API_KEY"),
  });
  expect(launch).not.toHaveBeenCalled();
});

it.each([true, false])("accounts for native remote routing with log available=%s", async available => {
  const { engine, channel, run } = fixture("group/native");
  if (available) execCommand.mockImplementation(async () => result(JSON.stringify({
    native_session: sid, t: new Date().toISOString(), status: 200, req: "group/native", served: model,
    in: 100, out: 20, cache_read: 0, response_id: "req", ms: 600, ttft_ms: 100,
  })));
  await run();
  const stats = engine.getChannelStats(channel.id);
  expect(stats).toMatchObject({ totalInputTokens: 100, totalOutputTokens: 20, outputTps: available ? 40 : 10 });
  if (available) {
    expect(stats.byModel[0].model).toBe(model);
    expect(stats.totalCostUsd).toBeGreaterThan(0);
  } else {
    expect(stats.unpricedModels).toContain("group/native");
    expect(stats.totalCostUsd).toBeNull();
  }
});

it("uses Codex post-compaction counters and rejects malformed session IDs before SSH", async () => {
  execCommand.mockResolvedValue(result([
    { type: "session_meta", payload: { id: sid } }, { type: "compacted" },
    { type: "event_msg", payload: { type: "token_count", info: { model_context_window: 200000,
      last_token_usage: { input_tokens: 0, total_tokens: 310 } } } },
  ].map(o => JSON.stringify(o)).join("\n")));
  expect(await remoteContext({ execCommand }, hostId, "codex-app", sid, root)).toMatchObject({
    tokens: 310, window: 200000, lastCompaction: { tokens: 310 },
  });
  expect(await remoteContext({ execCommand }, hostId, "codex-app", "../bad", root)).toBeNull();
  expect(execCommand).toHaveBeenCalledTimes(1);
});

const shell = process.platform === "win32" ? process.env.HAOAGENT_TEST_SH : "/bin/sh";
it.skipIf(!shell)("runs the actual read-only POSIX commands against isolated CLI logs", async () => {
  execCommand.mockImplementation(async (_, _cwd, command) => result(execFileSync(shell!, ["-c", command], {
    cwd: dir, encoding: "utf8", env: { ...process.env, PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: "./Claude Home",
      CODEX_HOME: "./Codex Home", MAGPIE_CONFIG_DIR: "./Magpie Home" },
  })));
  function put(parent: string, name: string, entries: unknown[]) {
    fs.mkdirSync(path.join(dir, parent), { recursive: true });
    fs.writeFileSync(path.join(dir, parent, name), entries.map(e => JSON.stringify(e)).join("\n") + "\n");
  }
  put("Claude Home/projects/-srv-my-app", sid + ".jsonl", [
    { type: "assistant", sessionId: sid, message: { model: "test[1m]", usage: { input_tokens: 120, output_tokens: 10 } } },
    { type: "cost-state", sessionId: sid, modelUsage: { a: { inputTokens: 1, outputTokens: 2 } } },
  ]);
  put("Codex Home/sessions/2026/12/23", "rollout-2026-" + sid + ".jsonl", [
    { type: "session_meta", payload: { id: sid } },
    { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { total_tokens: 300 } } } },
  ]);
  put("Magpie Home", "usage.jsonl", [{ native_session: sid, t: new Date().toISOString(), status: 200,
    req: "group/native", served: model, in: 100, out: 20, response_id: "req", ms: 600, ttft_ms: 100 }]);
  expect(await remoteContext({ execCommand }, hostId, "claude-sdk", sid, root)).toMatchObject({ tokens: 130, window: 1_000_000 });
  expect(await remoteContext({ execCommand }, hostId, "codex-app", sid, root)).toMatchObject({ tokens: 300 });
  expect(await readRemoteLog({ execCommand }, hostId, "baseline", sid, root)).toContain('"outputTokens":2');
  const magpie = await remoteMagpie({ execCommand }, hostId, sid);
  expect(magpie?.turnRequests(sid, 0, Date.now() + 1)).toMatchObject([{ genMs: 500, actualModel: model }]);
});
