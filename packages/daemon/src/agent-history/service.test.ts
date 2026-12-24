import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentHistoryList, AgentHistoryTranscript, ChannelRecord, MessageRecord } from "@haoagent/shared";
import { startDaemonServer, type DaemonInstance } from "../server.js";

let temp: string | undefined;
let daemon: DaemonInstance | undefined;
afterEach(async () => {
  await daemon?.close();
  if (temp) await rm(temp, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe", windowsHide: true });
const message = (text: string) => JSON.stringify({
  type: "response_item",
  payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
}) + "\n";

it("scopes history and keeps idempotent native links across rescans, cache clearing and archive/restore", async () => {
  temp = await mkdtemp(path.join(tmpdir(), "hao-history-service-"));
  const root = path.join(temp, "project");
  const worktree = path.join(temp, "worktree");
  const dataDir = path.join(temp, "data");
  const codexHome = path.join(temp, "codex");
  const logs = path.join(codexHome, "sessions", "2026", "02", "03");
  vi.stubEnv("CODEX_HOME", codexHome);
  vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(temp, "claude"));
  vi.stubEnv("XDG_DATA_HOME", path.join(temp, "xdg"));
  vi.stubEnv("PI_CODING_AGENT_DIR", path.join(temp, "pi"));
  vi.stubEnv("DSH_HOME", path.join(temp, "dsh"));
  vi.stubEnv("ANTIGRAVITY_CLI_HOME", path.join(temp, "antigravity"));
  await mkdir(root);
  await mkdir(logs, { recursive: true });
  git(root, "init");
  git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-m", "initial");
  git(root, "worktree", "add", "-b", "fixture-worktree", worktree);
  const subdir = path.join(worktree, "source");
  await mkdir(subdir);
  const fixtures = await Promise.all([
    [root, "Main 100% fixture"], [subdir, "Worktree fixture"], [temp, "Unscoped fixture"],
  ].map(async ([cwd, prompt]) => {
    const id = randomUUID();
    const filename = path.join(logs, "rollout-" + id + ".jsonl");
    await writeFile(filename, JSON.stringify({ type: "session_meta", payload: { id, cwd } }) + "\n" + message(prompt)
      + message("Bearer fixture-secret-only"));
    return { id, filename };
  }));
  const instance = daemon = await startDaemonServer({
    port: 0, dbPath: ":memory:", dataDir, seedDefaults: false, watchMemoryFiles: false, startAutomationScheduler: false,
  });
  instance.botRegistry.createBot({
    id: "fixture", name: "Fixture", role: "test", persona: "", runtimeType: "mock", runtimeConfig: {},
    workspaceRoot: root, isMaster: true, extraMcpServers: [],
  });

  const call = (route: string, method = "GET", body?: unknown, auth = true) => fetch(instance.baseUrl + "/api/v1/" + route, {
    method, headers: { "Content-Type": "application/json", ...(auth ? { Authorization: "Bearer " + instance.sshDesktop.control } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  async function json<T>(route: string, method = "GET", body?: unknown): Promise<T> {
    const response = await call(route, method, body);
    const result = await response.json() as T;
    expect(response.ok, JSON.stringify(result)).toBe(true);
    return result;
  }
  const { project } = await json<{ project: { id: string } }>("projects", "POST", { root });
  const history = "projects/" + project.id + "/agent-history";
  const list = (query = "") => json<AgentHistoryList>(history + query);
  const scan = () => json(history + "/scan", "POST", { freshness: "wait-until-current" });
  expect((await call(history, "GET", undefined, false)).status).toBe(403);
  expect((await list()).scan.status).toBe("idle");

  await scan();
  const all = await list("?scope=all&limit=2");
  expect(all.scan).toMatchObject({ status: "finished", sessionsSeen: 3, errors: 0 });
  expect(all.sessions).toHaveLength(2);
  expect(all.nextCursor).toBeTruthy();
  const next = await list("?scope=all&limit=2&cursor=" + all.nextCursor);
  expect(new Set([...all.sessions, ...next.sessions].map(session => session.id)).size).toBe(3);
  const { sessions } = await list();
  expect(sessions).toHaveLength(2);
  expect((await list("?query=" + encodeURIComponent("100%"))).sessions).toHaveLength(1);
  const scoped = await list("?scope=worktree&worktreePath=" + encodeURIComponent(subdir));
  expect(scoped.sessions).toHaveLength(1);
  const [row] = scoped.sessions;
  expect(row).toMatchObject({ providerSessionId: fixtures[1].id, projectId: project.id, worktreeBranch: "fixture-worktree" });
  expect(row).not.toHaveProperty("transcriptPath");
  const fresh = "agent-history/" + row.id;
  const recent = await json<AgentHistoryTranscript>(fresh + "/messages?limit=1");
  expect(recent.messages[0]?.content).toBe("Bearer [redacted]");
  expect(recent.nextBefore).toBe(1);
  expect((await json<AgentHistoryTranscript>(fresh + "/messages?before=1")).messages[0]?.content).toBe("Worktree fixture");

  const restore = (worktreePath?: string) => json<{ channel: ChannelRecord }>(fresh + "/restore", "POST", {
    projectId: project.id, botId: "fixture", worktreePath,
  });
  expect((await call(fresh + "/restore", "POST", { projectId: project.id, botId: "fixture", worktreePath: root })).status).toBe(409);
  const [{ channel }, second] = await Promise.all([restore(worktree), restore(worktree)]);
  expect(second.channel.id).toBe(channel.id);
  expect(channel.session?.externalSessionId).toBe(fixtures[1].id);
  expect(channel.session?.externalSessionRuntime).toBe("codex-app");
  expect(channel.workspaceRoot).toBe(subdir);
  expect(instance.collabEngine.archiveChannel(channel.id)).toBe(true);
  expect((await restore()).channel.session?.externalSessionId).toBe(fixtures[1].id);

  const launch = vi.spyOn(instance.runtimeManager.getAdapter("codex-app"), "createSession")
    .mockImplementation(async (options) => {
      expect(options).toMatchObject({ requireNativeResume: true, resumeExternalSessionId: fixtures[1].id, cwd: subdir });
      return {
        id: "runtime-fixture", externalSessionId: fixtures[1].id,
        async *sendTurn() {
          yield { type: "session_ready", externalSessionId: fixtures[1].id };
          yield { type: "text_delta", text: "Resumed the native fixture" };
          yield { type: "turn_complete", stopReason: "end_turn", finalText: "Resumed the native fixture" };
        },
        async close() {},
        async cancelTurn() {},
      };
    });
  const channelMessages = "channels/" + channel.id + "/messages";
  vi.stubEnv("CODEX_HOME", path.join(temp, "different-account"));
  await json(channelMessages, "POST", { content: "Try the wrong storage namespace" });
  await vi.waitFor(async () => {
    const { messages } = await json<{ messages: MessageRecord[] }>(channelMessages);
    expect(messages.some(message => message.senderType === "bot" && message.status === "error")).toBe(true);
  }, { timeout: 5000 });
  expect(launch).not.toHaveBeenCalled();
  vi.stubEnv("CODEX_HOME", codexHome);
  await json(channelMessages, "POST", { content: "Continue the original session" });
  await vi.waitFor(async () => {
    const { messages } = await json<{ messages: MessageRecord[] }>(channelMessages);
    expect(messages.some(message => message.status === "done" && message.content === "Resumed the native fixture")).toBe(true);
  }, { timeout: 5000 });
  expect(launch).toHaveBeenCalledTimes(1);
  expect(instance.collabEngine.getChannel(channel.id)?.session?.externalSessionId).toBe(fixtures[1].id);

  await appendFile(fixtures[1].filename, message("Appended history"));
  await scan();
  expect((await list("?query=Appended")).sessions[0]).toMatchObject({ id: row.id, linkedChannelId: channel.id });
  const original = await readFile(fixtures[1].filename, "utf8");
  await json("agent-history/cache/" + row.id, "DELETE");
  expect(await readFile(fixtures[1].filename, "utf8")).toBe(original);
  expect(instance.collabEngine.getChannel(channel.id)?.session?.externalSessionId).toBe(fixtures[1].id);
  await scan();
  expect((await list("?linked=1")).sessions[0]).toMatchObject({ id: row.id, linkedChannelId: channel.id });
  await rm(fixtures[1].filename);
  await scan();
  expect((await list("?linked=1")).sessions[0]).toMatchObject({ sourceState: "missing" });
  expect((await call(fresh + "/messages")).status).toBe(409);
}, 45_000);

it("reuses native runtime sessions, handles reset and unarchive, and records the resume cutoff", async () => {
  temp = await mkdtemp(path.join(tmpdir(), "hao-history-native-"));
  const root = path.join(temp, "project");
  const dataDir = path.join(temp, "data");
  const codexHome = path.join(temp, "codex");
  const logs = path.join(codexHome, "sessions", "2026", "02", "03");
  vi.stubEnv("CODEX_HOME", codexHome);
  vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(temp, "claude"));
  vi.stubEnv("XDG_DATA_HOME", path.join(temp, "xdg"));
  vi.stubEnv("PI_CODING_AGENT_DIR", path.join(temp, "pi"));
  vi.stubEnv("DSH_HOME", path.join(temp, "dsh"));
  vi.stubEnv("ANTIGRAVITY_CLI_HOME", path.join(temp, "antigravity"));
  await mkdir(root);
  await mkdir(logs, { recursive: true });
  git(root, "init");
  git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-m", "initial");
  const historyId = randomUUID();
  const reply = (role: "user" | "assistant", text: string) => JSON.stringify({
    type: "response_item",
    payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] },
  }) + "\n";
  const filename = path.join(logs, "rollout-" + historyId + ".jsonl");
  await writeFile(filename, JSON.stringify({ type: "session_meta", payload: { id: historyId, cwd: root } }) + "\n"
    + reply("user", "First historical prompt") + reply("assistant", "First historical reply") + reply("user", "Second historical prompt"));

  const instance = daemon = await startDaemonServer({
    port: 0, dbPath: ":memory:", dataDir, seedDefaults: false, watchMemoryFiles: false, startAutomationScheduler: false,
  });
  instance.botRegistry.createBot({
    id: "fixture", name: "Fixture", role: "test", persona: "", runtimeType: "mock", runtimeConfig: {},
    workspaceRoot: root, isMaster: true, extraMcpServers: [],
  });
  const call = (route: string, method = "GET", body?: unknown) => fetch(instance.baseUrl + "/api/v1/" + route, {
    method, headers: { "Content-Type": "application/json", Authorization: "Bearer " + instance.sshDesktop.control },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  async function json<T>(route: string, method = "GET", body?: unknown): Promise<T> {
    const response = await call(route, method, body);
    const result = await response.json() as T;
    expect(response.ok, JSON.stringify(result)).toBe(true);
    return result;
  }
  const { project } = await json<{ project: { id: string } }>("projects", "POST", { root });
  const history = "projects/" + project.id + "/agent-history";
  const list = (query = "") => json<AgentHistoryList>(history + query);

  const native = instance.collabEngine.createBotSession(
    "fixture", { runtimeType: "codex-app", name: "Native fixture" },
    { projectId: project.id, workspaceRoot: root, runtimeType: "codex-app" },
  );
  (instance.collabEngine as unknown as { saveRuntimeSession: (...args: unknown[]) => void })
    .saveRuntimeSession("fixture", native.id, "codex-app", historyId, root);

  await json(history + "/scan", "POST", { freshness: "wait-until-current" });
  const channelCount = instance.collabEngine.listChannels(true).length;
  const [linkedRow] = (await list()).sessions;
  expect(linkedRow).toMatchObject({ providerSessionId: historyId, linkedChannelId: native.id });
  expect(linkedRow?.linkedChannelArchived).toBeUndefined();
  expect((await list("?linked=1")).sessions.map((session) => session.id)).toEqual([linkedRow!.id]);

  const restoredNative = await json<{ channel: ChannelRecord }>("agent-history/" + linkedRow!.id + "/restore", "POST", {
    projectId: project.id, botId: "fixture",
  });
  expect(restoredNative.channel.id).toBe(native.id);
  expect(instance.collabEngine.listChannels(true)).toHaveLength(channelCount);

  expect(instance.collabEngine.archiveChannel(native.id)).toBe(true);
  expect(instance.collabEngine.getChannel(native.id)?.session?.externalSessionId).toBeUndefined();
  const archivedRow = (await list("?linked=1")).sessions[0];
  expect(archivedRow).toMatchObject({ id: linkedRow!.id, linkedChannelId: native.id, linkedChannelArchived: true });
  const restoredArchived = await json<{ channel: ChannelRecord }>("agent-history/" + linkedRow!.id + "/restore", "POST", {
    projectId: project.id, botId: "fixture",
  });
  expect(restoredArchived.channel.id).toBe(native.id);
  expect(instance.collabEngine.listChannels(true)).toHaveLength(channelCount);
  expect(instance.collabEngine.getChannel(native.id)?.archived).toBe(false);
  expect(instance.collabEngine.getChannel(native.id)?.session?.externalSessionId).toBe(historyId);

  instance.collabEngine.resetChannelSession(native.id, { botId: "fixture", insertNotice: false });
  expect((await list("?linked=1")).sessions).toHaveLength(0);
  const resumed = await json<{ channel: ChannelRecord }>("agent-history/" + linkedRow!.id + "/restore", "POST", {
    projectId: project.id, botId: "fixture",
  });
  expect(resumed.channel.id).not.toBe(native.id);
  expect(resumed.channel.session?.linkedHistory).toMatchObject({
    id: linkedRow!.id, agent: "codex", providerSessionId: historyId, cutoffMessageCount: 3,
  });
  const reusable = instance.collabEngine.findReusableEmptyBotSession(
    "fixture", "codex-app", undefined, { projectId: project.id, workspaceRoot: root },
  );
  expect(reusable?.id).not.toBe(resumed.channel.id);
  expect(reusable?.session?.linkedHistory).toBeUndefined();
  const freshAfterRestore = instance.collabEngine.createBotSession(
    "fixture", { runtimeType: "codex-app", reuseEmpty: true, projectId: project.id },
  );
  expect(freshAfterRestore.id).not.toBe(resumed.channel.id);
  expect(freshAfterRestore.session?.linkedHistory).toBeUndefined();

  await appendFile(filename, reply("user", "Added after resume") + reply("assistant", "Reply after resume"));
  const beforeCutoff = await json<AgentHistoryTranscript>("agent-history/" + linkedRow!.id + "/messages?before=3");
  expect(beforeCutoff.totalCount).toBe(3);
  expect(beforeCutoff.messages.map((item) => item.content)).toEqual([
    "First historical prompt", "First historical reply", "Second historical prompt",
  ]);
}, 45_000);
