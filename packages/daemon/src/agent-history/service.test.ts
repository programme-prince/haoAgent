import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentHistoryList, AgentHistoryTranscript, ChannelRecord, MessageRecord } from "@haoagent/shared";
import { formatMessage } from "@haoagent/shared";
import { openDaemonDatabase } from "../db/schema.js";
import { startDaemonServer, type DaemonInstance } from "../server.js";
import { recordTransientInternalRuntime } from "./internal.js";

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
  vi.stubEnv("ANTIGRAVITY_CLI_DATA_DIR", "");
  vi.stubEnv("ANTIGRAVITY_APP_DATA_DIR", path.join(temp, "antigravity-app"));
  vi.stubEnv("ANTIGRAVITY_DATA_DIR", "");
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

it("hides group runtime history before pagination and blocks restoring stale or previously imported entries", async () => {
  temp = await mkdtemp(path.join(tmpdir(), "hao-history-internal-"));
  const root = path.join(temp, "project");
  const dbPath = path.join(temp, "daemon.db");
  const codexHome = path.join(temp, "codex");
  const claudeHome = path.join(temp, "claude");
  const codexLogs = path.join(codexHome, "sessions", "2026", "02", "03");
  const claudeLogs = path.join(claudeHome, "projects", "fixture");
  vi.stubEnv("CODEX_HOME", codexHome);
  vi.stubEnv("CLAUDE_CONFIG_DIR", claudeHome);
  vi.stubEnv("XDG_DATA_HOME", path.join(temp, "xdg"));
  vi.stubEnv("PI_CODING_AGENT_DIR", path.join(temp, "pi"));
  vi.stubEnv("DSH_HOME", path.join(temp, "dsh"));
  vi.stubEnv("ANTIGRAVITY_CLI_HOME", path.join(temp, "antigravity"));
  vi.stubEnv("ANTIGRAVITY_CLI_DATA_DIR", "");
  vi.stubEnv("ANTIGRAVITY_APP_DATA_DIR", path.join(temp, "antigravity-app"));
  vi.stubEnv("ANTIGRAVITY_DATA_DIR", "");
  await Promise.all([mkdir(root), mkdir(codexLogs, { recursive: true }), mkdir(claudeLogs, { recursive: true })]);

  const writeCodex = async (prompt: string) => {
    const id = randomUUID();
    const file = path.join(codexLogs, "rollout-" + id + ".jsonl");
    await writeFile(file, JSON.stringify({ type: "session_meta", payload: { id, cwd: root } }) + "\n" + message(prompt));
    return { id, file };
  };
  const writeClaude = async (prompt: string) => {
    const id = randomUUID();
    await writeFile(path.join(claudeLogs, id + ".jsonl"), JSON.stringify({
      type: "user", sessionId: id, cwd: root, message: { role: "user", content: prompt },
    }) + "\n");
    return id;
  };
  const [zhEpoch, enEpoch, zhContext, enContext, managed, previousEpoch, transient, inherited, mention, heading] = await Promise.all([
    writeClaude(" ［群聊 L1 状态卡（Epoch ＃8）；如需查阅更早原话请调用 search_conversations］\n<<<\nfixture\n>>>"),
    writeClaude("[GROUP L1 STATUS CARD (epoch #9); call search_conversations]\n<<<\nfixture\n>>>"),
    writeCodex("[以下为当前群聊最近的对话上下文，请在此基础上继续响应最新消息]\n<<<\nfixture\n>>>"),
    writeCodex("[Recent conversation context in this group chat; respond to the latest message based on it]\n<<<\nfixture\n>>>"),
    writeCodex("Group runtime without any injected context"),
    writeCodex("Previous group runtime without any injected context"),
    writeCodex("Transient group runtime from a different worktree"),
    writeCodex("[Inherited conversation history for this session; respond to the user's latest message based on it]\n<<<\nfixture\n>>>"),
    writeCodex("Explain [Group L1 Status Card (Epoch #9)] to me"),
    writeCodex("[Group L1 Status Card (Epoch #9)] is the heading I want to explain"),
  ]);

  const legacyDb = openDaemonDatabase(dbPath);
  legacyDb.exec("ALTER TABLE external_agent_sessions DROP COLUMN internal");
  legacyDb.close();
  const instance = daemon = await startDaemonServer({
    port: 0, dbPath, dataDir: path.join(temp, "data"), seedDefaults: false,
    watchMemoryFiles: false, startAutomationScheduler: false,
  });
  instance.botRegistry.createBot({
    id: "fixture", name: "Fixture", role: "test", persona: "", runtimeType: "mock", runtimeConfig: {},
    workspaceRoot: root, isMaster: true, extraMcpServers: [],
  });
  const call = (route: string, body?: unknown, locale = "zh-CN") => fetch(instance.baseUrl + "/api/v1/" + route, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json", "X-HaoAgent-Locale": locale, Authorization: "Bearer " + instance.sshDesktop.control },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const projectResponse = await call("projects", { root });
  expect(projectResponse.ok).toBe(true);
  const { project } = await projectResponse.json() as { project: { id: string } };
  const history = "projects/" + project.id + "/agent-history";
  const list = async (query = "") => {
    const response = await call(history + query);
    expect(response.ok).toBe(true);
    return await response.json() as AgentHistoryList;
  };
  const scan = async () => {
    const response = await call(history + "/scan", { freshness: "wait-until-current" });
    expect(response.ok).toBe(true);
    expect(await response.json()).toMatchObject({ scan: { status: "finished", errors: 0 } });
  };

  const db = new DatabaseSync(dbPath);
  try {
    const insertChannel = db.prepare(`INSERT INTO channels (id, project_id, type, source_group_id, name, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'Fixture', '2026-02-01', '2026-02-01')`);
    insertChannel.run("group-fixture", project.id, "group", null);
    insertChannel.run("dispatch-fixture", project.id, "dm", "group-fixture");
    insertChannel.run("imported-fixture", project.id, "dm", null);
    db.exec("UPDATE channels SET source_group_id=NULL, source_dispatch_id='old-dispatch' WHERE id='dispatch-fixture'");
    const runtime = db.prepare(`INSERT INTO runtime_sessions
      (id, bot_id, channel_id, runtime_type, external_session_id, cwd, status, created_at, last_active_at)
      VALUES ('runtime-fixture', 'fixture', 'group-fixture', 'codex-app', ?, ?, 'archived', '2026-02-01', '2026-02-01')
      ON CONFLICT(bot_id, channel_id) DO UPDATE SET external_session_id=excluded.external_session_id`);
    runtime.run(previousEpoch.id, root);
    runtime.run(managed.id, root);
    runtime.run(managed.id, root);
    recordTransientInternalRuntime(db, "group-fixture", "codex-app", transient.id);
    recordTransientInternalRuntime(db, "imported-fixture", "codex-app", inherited.id);

    const source = path.join(claudeLogs, "legacy.jsonl");
    db.prepare(`INSERT INTO external_agent_sources VALUES (?, 'claude', ?, 'legacy', 'indexed')`).run(source, claudeHome);
    const addLegacy = db.prepare(`INSERT INTO external_agent_sessions
      (id, source_path, provider_session_id, title, first_prompt, cwd, canonical_cwd, project_id, updated_at, message_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, '2099-01-01', 1)`);
    const importedHistoryId = "ahs_" + "a".repeat(64);
    const dispatchHistoryId = "ahs_" + "b".repeat(64);
    addLegacy.run(importedHistoryId, source, "legacy-import", "[群聊 L1 状态卡（Epoch #9…", null, root, root, project.id);
    addLegacy.run(dispatchHistoryId, source, "legacy-dispatch", "Group dispatch with plain title", null, root, root, project.id);
    const link = db.prepare(`INSERT INTO external_agent_session_links
      (external_session_id, channel_id, provider_session_id, runtime_type, storage_home, canonical_cwd, linked_at)
      VALUES (?, ?, ?, 'claude-sdk', ?, ?, '2026-02-01')`);
    link.run(importedHistoryId, "imported-fixture", "legacy-import", claudeHome, root);
    link.run(dispatchHistoryId, "dispatch-fixture", "legacy-dispatch", claudeHome, root);

    expect((await list("?scope=all&restorable=1")).sessions).toEqual([]);
    expect((await list("?linked=1")).sessions).toEqual([]);
    for (const id of [importedHistoryId, dispatchHistoryId]) {
      expect((await call("agent-history/" + id)).status).toBe(404);
      expect((await call("agent-history/" + id + "/messages")).status).toBe(404);
      const restored = await call("agent-history/" + id + "/restore", { projectId: project.id, botId: "fixture" }, "en-US");
      expect(restored.status).toBe(409);
      expect(await restored.json()).toMatchObject({
        code: "agentHistory.internalSession", error: formatMessage("agentHistory.internalSession", "en-US"),
      });
    }
    expect(instance.collabEngine.getChannel("imported-fixture")?.id).toBe("imported-fixture");
    expect(() => instance.collabEngine.linkAgentHistory(project.id, "fixture", {
      id: importedHistoryId, runtimeType: "claude-sdk", providerSessionId: "legacy-import",
      cwd: root, canonicalCwd: root, title: "Previously imported", storageHome: claudeHome, cutoffMessageCount: 1,
    })).toThrow(expect.objectContaining({ code: "agentHistory.internalSession", statusCode: 409 }));
    db.prepare("DELETE FROM external_agent_sessions WHERE id=?").run(dispatchHistoryId);
    expect(() => instance.collabEngine.linkAgentHistory(project.id, "fixture", {
      id: dispatchHistoryId, runtimeType: "claude-sdk", providerSessionId: "legacy-dispatch",
      cwd: root, canonicalCwd: root, title: "Previously linked", storageHome: claudeHome, cutoffMessageCount: 1,
    })).toThrow(expect.objectContaining({ code: "agentHistory.internalSession", statusCode: 409 }));

    await scan();
    const page = await list("?scope=all&limit=1");
    expect(page.sessions).toHaveLength(1);
    expect(page.nextCursor).toBeTruthy();
    const tail = await list("?scope=all&limit=1&cursor=" + page.nextCursor);
    expect(tail.nextCursor).toBeTruthy();
    const last = await list("?scope=all&limit=1&cursor=" + tail.nextCursor);
    expect(last.nextCursor).toBeUndefined();
    const ids = (result: AgentHistoryList) => result.sessions.map(row => row.providerSessionId).sort();
    expect([page, tail, last].flatMap(ids).sort()).toEqual([inherited.id, mention.id, heading.id].sort());
    expect(ids(await list("?query=Epoch"))).toEqual([mention.id, heading.id].sort());
    expect((await list("?query=" + encodeURIComponent("群聊最近"))).sessions).toEqual([]);
    expect((await list("?restorable=1")).sessions).toHaveLength(3);
    expect((await list("?linked=1")).sessions).toEqual([]);

    const indexed = db.prepare("SELECT id, internal FROM external_agent_sessions WHERE provider_session_id = ?");
    for (const id of [zhEpoch, enEpoch, zhContext.id, enContext.id, managed.id, previousEpoch.id, transient.id]) {
      const row = indexed.get(id);
      expect(row?.internal).toBe(1);
      const response = await call("agent-history/" + row?.id + "/restore", { projectId: project.id, botId: "fixture" });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        code: "agentHistory.internalSession", error: formatMessage("agentHistory.internalSession", "zh-CN"),
      });
    }

    // Simulate a pre-upgrade cached row with the same fingerprint, before any rescan.
    db.prepare("UPDATE external_agent_sessions SET internal=0 WHERE provider_session_id IN (?, ?)").run(previousEpoch.id, zhEpoch);
    expect((await list("?restorable=1")).sessions).toHaveLength(3);
    expect((await list("?query=Previous%20group%20runtime")).sessions).toEqual([]);
    expect((await list("?query=Epoch%20%238")).sessions).toEqual([]);
    expect(indexed.get(previousEpoch.id)?.internal).toBe(0);
    expect(indexed.get(zhEpoch)?.internal).toBe(0);

    db.exec("DELETE FROM runtime_sessions WHERE id = 'runtime-fixture'");
    await appendFile(managed.file, message("Appended after runtime rollover"));
    await scan();
    expect(indexed.get(managed.id)?.internal).toBe(1);
    expect((await list("?query=rollover")).sessions).toEqual([]);
    const visible = (await list("?query=Inherited")).sessions[0];
    expect(visible?.providerSessionId).toBe(inherited.id);
    expect((await call("agent-history/" + visible?.id + "/restore", { projectId: project.id, botId: "fixture" })).ok).toBe(true);
    expect((await list("?linked=1")).sessions.map(row => row.providerSessionId)).toEqual([inherited.id]);
  } finally {
    db.close();
  }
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
  vi.stubEnv("ANTIGRAVITY_CLI_DATA_DIR", "");
  vi.stubEnv("ANTIGRAVITY_APP_DATA_DIR", path.join(temp, "antigravity-app"));
  vi.stubEnv("ANTIGRAVITY_DATA_DIR", "");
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

it("indexes Antigravity Desktop sessions as read-only without wrongAccount errors and migrates legacy DB schema", async () => {
  temp = await mkdtemp(path.join(tmpdir(), "hao-history-agy-desktop-"));
  const root = path.join(temp, "project");
  const dbPath = path.join(temp, "daemon.db");
  const agyApp = path.join(temp, "gemini", "antigravity");
  const agyCli = path.join(temp, "gemini", "antigravity-cli");
  vi.stubEnv("CODEX_HOME", path.join(temp, "codex"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(temp, "claude"));
  vi.stubEnv("XDG_DATA_HOME", path.join(temp, "xdg"));
  vi.stubEnv("PI_CODING_AGENT_DIR", path.join(temp, "pi"));
  vi.stubEnv("DSH_HOME", path.join(temp, "dsh"));
  vi.stubEnv("ANTIGRAVITY_APP_DATA_DIR", agyApp);
  vi.stubEnv("ANTIGRAVITY_DATA_DIR", "");
  vi.stubEnv("ANTIGRAVITY_CLI_HOME", agyCli);
  vi.stubEnv("ANTIGRAVITY_CLI_DATA_DIR", "");
  await Promise.all([mkdir(root), mkdir(agyApp, { recursive: true }), mkdir(agyCli, { recursive: true })]);

  const toFileUri = (dir: string) => {
    const posix = dir.replace(/\\/g, "/");
    return process.platform === "win32"
      ? "file:///" + encodeURIComponent(posix.slice(0, 2)) + posix.slice(2).split("/").map(encodeURIComponent).join("/")
      : "file://" + posix.split("/").map(encodeURIComponent).join("/");
  };
  const desktopId = "4a1f6a76-dbb7-4e8a-865a-6f22fab6bf51";
  const cliId = "22222222-3333-4444-5555-666666666666";
  const workspaceUri = JSON.stringify([toFileUri(root)]);

  const appDb = new DatabaseSync(path.join(agyApp, "conversation_summaries.db"));
  try {
    appDb.exec(
      "CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, preview TEXT, step_count INTEGER," +
      " last_modified_time TEXT, workspace_uris TEXT, last_user_input_time TEXT, app_data_dir TEXT," +
      " nesting_depth INTEGER, parent_conversation_id TEXT);" +
      "CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, chunk_index UNINDEXED, title, workspace," +
      " project, user_body, agent_body);",
    );
    appDb.prepare("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?)").run(
      desktopId, "Desktop session", "Desktop preview", 2, "2027-01-02 02:44:57+00:00",
      workspaceUri, "2027-01-02 02:28:58+00:00", "antigravity", 0, "",
    );
    appDb.prepare("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?)").run(
      "desktop-sub", "Subagent", "Hidden", 1, "2027-01-02 02:40:00+00:00",
      workspaceUri, "2027-01-02 02:39:00+00:00", "antigravity", 1, desktopId,
    );
    appDb.prepare("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?)").run(
      cliId, "CLI mirror", "", 2, "2027-01-02 02:30:00+00:00",
      workspaceUri, "2027-01-02 02:20:00+00:00", "antigravity-cli", 0, "",
    );
    appDb.prepare("INSERT INTO conversations_fts VALUES (?,?,?,?,?,?,?)")
      .run(desktopId, 0, "", "", "", "FTS prompt", "FTS answer");
  } finally {
    appDb.close();
  }

  const cliDb = new DatabaseSync(path.join(agyCli, "conversation_summaries.db"));
  try {
    cliDb.exec(
      "CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, preview TEXT, step_count INTEGER," +
      " last_modified_time TEXT, workspace_uris TEXT, last_user_input_time TEXT, app_data_dir TEXT," +
      " non_top_level INTEGER, nesting_depth INTEGER, parent_conversation_id TEXT);" +
      "CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, chunk_index UNINDEXED, title, workspace," +
      " project, user_body, agent_body);",
    );
    cliDb.prepare("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?,?)").run(
      cliId, "CLI session", "CLI preview", 2, "2027-01-02 02:30:00+00:00",
      workspaceUri, "2027-01-02 02:20:00+00:00", "antigravity-cli", 0, 0, "",
    );
    cliDb.prepare("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?,?)").run(
      desktopId, "Desktop mirror", "", 2, "2027-01-02 02:44:57+00:00",
      workspaceUri, "2027-01-02 02:28:58+00:00", "antigravity", 0, 0, "",
    );
    cliDb.prepare("INSERT INTO conversations_fts VALUES (?,?,?,?,?,?,?)")
      .run(cliId, 0, "", "", "", "CLI prompt", "CLI answer");
  } finally {
    cliDb.close();
  }

  const transcriptPath = path.join(agyApp, "brain", desktopId, ".system_generated", "logs", "transcript.jsonl");
  await mkdir(path.dirname(transcriptPath), { recursive: true });
  await writeFile(transcriptPath, [
    { source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2027-01-02T02:28:58Z", content: "<USER_REQUEST>\nDesktop user ask\n</USER_REQUEST>" },
    { source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2027-01-02T02:44:57Z", content: "Desktop assistant reply" },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");

  // Simulate pre-upgrade DB missing `native_resume_supported` column and keep an existing row
  // plus a stale Antigravity source fingerprint that must be invalidated on upgrade.
  const legacyDb = openDaemonDatabase(dbPath);
  legacyDb.exec("INSERT INTO external_agent_sources VALUES ('legacy-src', 'codex', 'legacy-key', 'fp', 'indexed')");
  legacyDb.exec("INSERT INTO external_agent_sources VALUES ('legacy-agy-src', 'antigravity', 'legacy-agy-key', 'stale-fp', 'indexed')");
  legacyDb.exec(`INSERT INTO external_agent_sessions
    (id, source_path, provider_session_id, title, updated_at, message_count)
    VALUES ('ahs_legacy', 'legacy-src', 'legacy-sid', 'Legacy row', '2026-01-01T00:00:00.000Z', 1)`);
  legacyDb.exec("ALTER TABLE external_agent_sessions DROP COLUMN native_resume_supported");
  legacyDb.close();

  const migratedDb = openDaemonDatabase(dbPath);
  expect(migratedDb.prepare("SELECT native_resume_supported FROM external_agent_sessions WHERE id='ahs_legacy'").get())
    .toEqual({ native_resume_supported: 1 });
  expect(migratedDb.prepare("SELECT fingerprint FROM external_agent_sources WHERE path='legacy-agy-src'").get())
    .toEqual({ fingerprint: "" });
  expect(migratedDb.prepare("SELECT fingerprint FROM external_agent_sources WHERE path='legacy-src'").get())
    .toEqual({ fingerprint: "fp" });
  migratedDb.exec("DELETE FROM external_agent_sources WHERE path IN ('legacy-src', 'legacy-agy-src')");
  migratedDb.close();

  const instance = daemon = await startDaemonServer({
    port: 0, dbPath, dataDir: path.join(temp, "data"), seedDefaults: false,
    watchMemoryFiles: false, startAutomationScheduler: false,
  });
  instance.botRegistry.createBot({
    id: "fixture", name: "Fixture", role: "test", persona: "", runtimeType: "mock", runtimeConfig: {},
    workspaceRoot: root, isMaster: true, extraMcpServers: [],
  });

  const call = (route: string, body?: unknown, locale = "zh-CN") => fetch(instance.baseUrl + "/api/v1/" + route, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json", "X-HaoAgent-Locale": locale, Authorization: "Bearer " + instance.sshDesktop.control },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const projectRes = await call("projects", { root });
  expect(projectRes.ok).toBe(true);
  const { project } = await projectRes.json() as { project: { id: string } };
  const history = "projects/" + project.id + "/agent-history";

  const scanRes = await call(history + "/scan", { freshness: "wait-until-current" });
  expect(scanRes.ok).toBe(true);
  expect(await scanRes.json()).toMatchObject({ scan: { status: "finished", sessionsSeen: 2, errors: 0 } });

  const listRes = await call(history);
  expect(listRes.ok).toBe(true);
  const listed = await listRes.json() as AgentHistoryList;
  expect(listed.sessions.map((item) => item.providerSessionId)).toEqual([desktopId, cliId]);

  const desktopRow = listed.sessions.find((item) => item.providerSessionId === desktopId)!;
  const cliRow = listed.sessions.find((item) => item.providerSessionId === cliId)!;
  expect(desktopRow.supportsNativeResume).toBe(false);
  expect(cliRow.supportsNativeResume).toBe(true);

  const restorableRes = await call(history + "?restorable=1");
  expect(restorableRes.ok).toBe(true);
  const restorable = await restorableRes.json() as AgentHistoryList;
  expect(restorable.sessions.map((item) => item.providerSessionId)).toEqual([cliId]);

  // Preview must succeed without wrongAccount error and prefer transcript.jsonl.
  const msgRes = await call("agent-history/" + desktopRow.id + "/messages");
  expect(msgRes.ok).toBe(true);
  const transcript = await msgRes.json() as AgentHistoryTranscript;
  expect(transcript.messages).toEqual([
    { role: "user", content: "Desktop user ask", createdAt: "2027-01-02T02:28:58.000Z" },
    { role: "assistant", content: "Desktop assistant reply", createdAt: "2027-01-02T02:44:57.000Z" },
  ]);

  // Desktop restore is blocked with a clear coded error.
  const restoreRes = await call("agent-history/" + desktopRow.id + "/restore", { projectId: project.id, botId: "fixture" }, "en-US");
  expect(restoreRes.status).toBe(409);
  expect(await restoreRes.json()).toMatchObject({
    code: "agentHistory.readOnlySession",
    error: formatMessage("agentHistory.readOnlySession", "en-US"),
  });
}, 45_000);
