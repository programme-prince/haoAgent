import { appendFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DatabaseSync as SqliteDatabase } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  assertHistorySource,
  discoverHistorySources,
  readHistoryMessages,
  resolveHistoryHome,
  scanHistorySource,
  type HistorySource,
  type SourceAgent,
} from "./sources.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: typeof SqliteDatabase };
const codexId = "9a44d601-8d61-4a5c-93ea-e09c2c046468";
const claudeId = "efe8bed9-d202-448a-bf91-766c461e5943";
const createdAt = "2026-02-03T04:05:06.000Z";
let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "haoagent-history-source-"));
  env = {
    CODEX_HOME: path.join(root, "codex"),
    CLAUDE_CONFIG_DIR: path.join(root, "claude"),
    XDG_DATA_HOME: path.join(root, "data"),
    PI_CODING_AGENT_DIR: path.join(root, "pi"),
    DSH_HOME: path.join(root, "dsh"),
    ANTIGRAVITY_CLI_HOME: path.join(root, "antigravity"),
  };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function sources(agent: SourceAgent) {
  const found: HistorySource[] = [];
  for await (const source of discoverHistorySources(agent, env)) found.push(source);
  return found;
}

async function fixture(base: string, relative: string, rows: Record<string, unknown>[], tail = "") {
  const filename = path.join(base, relative);
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(filename, rows.map((row) => JSON.stringify(row)).join("\n") + "\n" + tail);
  return filename;
}

function codexMeta() {
  return { type: "session_meta", timestamp: createdAt, payload: { id: codexId, cwd: root, timestamp: createdAt } };
}

function codexMessage(role: "user" | "assistant", text: string) {
  return {
    type: "response_item", timestamp: createdAt,
    payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] },
  };
}

it("scans and pages Codex rollout logs, deduplicating mirrors and skipping injected context", async () => {
  const records = [
    { type: "session_meta", payload: { id: "other", cwd: path.join(root, "other") } },
    codexMeta(),
    codexMessage("user", "<environment_context>\nInjected instructions"),
    codexMessage("user", "Where is the fixture?"),
    { type: "event_msg", payload: { type: "user_message", message: "Where is the fixture?" } },
    { type: "response_item", payload: { type: "function_call", name: "read_file", arguments: "Private arguments" } },
    { type: "response_item", payload: { type: "function_call_output", output: "Private output" } },
    codexMessage("assistant", "In the fixture directory."),
    { type: "event_msg", payload: { type: "token_count", info: {
      total_token_usage: { total_tokens: 321 }, last_token_usage: { total_tokens: 123 },
    } } },
  ];
  const tail = "{invalid}\n" + "x".repeat(1024 * 1024 + 1) + "\n" + '{"type":"response_';
  const filename = await fixture(env.CODEX_HOME!, "sessions/2026/02/03/rollout-" + codexId + ".jsonl", records, tail);
  await fixture(env.CODEX_HOME!, "archived_sessions/rollout-" + codexId + ".jsonl", records);
  const before = await readFile(filename);
  const found = await sources("codex");
  expect(found).toHaveLength(2);
  const [source, archive] = found;
  expect(source.key).toBe(await resolveHistoryHome("codex", env));
  expect(archive.key).toBe(source.key);
  expect(archive.path).not.toBe(source.path);
  expect(await scanHistorySource(source, env)).toEqual([expect.objectContaining({
    providerSessionId: codexId, cwd: root, title: "Where is the fixture?", firstPrompt: "Where is the fixture?",
    lastMessagePreview: "In the fixture directory.", messageCount: 3, totalTokens: 321, createdAt,
  })]);
  const latest = await readHistoryMessages(source, codexId, undefined, 2, env);
  expect(latest.messages).toEqual([
    expect.objectContaining({ role: "tool", content: "Tool: read_file" }),
    expect.objectContaining({ role: "assistant", content: "In the fixture directory." }),
  ]);
  expect(latest.nextBefore).toBe(1);
  expect(await readHistoryMessages(source, codexId, latest.nextBefore, 2, env)).toEqual({
    messages: [expect.objectContaining({ role: "user", content: "Where is the fixture?" })], nextBefore: undefined, totalCount: 1,
  });
  await expect(readHistoryMessages(source, "other", undefined, 4, env)).rejects.toThrow("metadata missing");
  expect((await readFile(filename)).equals(before)).toBe(true);
});

it("filters Claude sidechains, counts streamed usage once, and redacts message secrets", async () => {
  const context = { sessionId: claudeId, timestamp: createdAt, cwd: root };
  await fixture(env.CLAUDE_CONFIG_DIR!, "projects/my-project/" + claudeId + ".jsonl", [
    { ...context, type: "user", isSidechain: true, message: { content: "Sidechain" } },
    { ...context, sessionId: "other", type: "user", message: { content: "Another session" } },
    { ...context, type: "user", message: { content: [{ type: "text", text: "Use Bearer abcdef0123 here" }] } },
    { ...context, type: "assistant", message: { id: "stream", usage: { input_tokens: 6, output_tokens: 1 },
      content: [{ type: "tool_use", name: "Read", input: "Private arguments" }] } },
    { ...context, type: "user", message: { content: [{ type: "tool_result", content: "Private output" }] } },
    { ...context, type: "assistant", message: { id: "stream", usage: { input_tokens: 6, output_tokens: 4 },
      content: "Connect to postgres://user:dbvalue@example.test/db." } },
    { ...context, type: "custom-title", customTitle: "Claude fixture" },
  ]);
  await fixture(env.CLAUDE_CONFIG_DIR!, "projects/my-project/" + claudeId + "/subagents/agent-b.jsonl", []);
  const found = await sources("claude");
  expect(found).toHaveLength(1);
  const [source] = found;
  expect(await scanHistorySource(source, env)).toEqual([expect.objectContaining({
    providerSessionId: claudeId,
    title: "Claude fixture",
    firstPrompt: "Use Bearer [redacted] here",
    lastMessagePreview: "Connect to postgres://user:[redacted]@example.test/db.",
    messageCount: 4,
    totalTokens: 10,
  })]);
  const view = await readHistoryMessages(source, claudeId, undefined, 4, env);
  expect(view.messages.map((message) => message.role)).toEqual(["user", "tool", "tool", "assistant"]);
  expect(JSON.stringify(view)).not.toMatch(/Sidechain|Another session|abcdef0123|dbvalue|Private (?:arguments|output)/);
});

it("supports current and legacy OpenCode stores including message parts and read-only paging", async () => {
  const filename = path.join(env.XDG_DATA_HOME!, "opencode", "opencode.db");
  await mkdir(path.dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  const time = Date.parse(createdAt);
  try {
    db.exec(
      "CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, tokens_input INTEGER, tokens_output INTEGER);" +
      "CREATE TABLE session_message(id TEXT, session_id TEXT, type TEXT, data TEXT, seq INTEGER, time_created INTEGER);" +
      "CREATE TABLE session_part(session_id TEXT, message_id TEXT, type TEXT, data TEXT, ordinal INTEGER);" +
      "CREATE TABLE message(id TEXT, session_id TEXT, data TEXT, time_created INTEGER);" +
      "CREATE TABLE part(id TEXT, message_id TEXT, data TEXT);",
    );
    const insert = db.prepare("INSERT INTO session VALUES (?,?,?,?,?,?,?)");
    insert.run("ses_current", root, "Current", time, time, 12, 5);
    insert.run("ses_legacy", root, "Legacy", time, time, null, null);
    db.prepare("INSERT INTO session_message VALUES (?,?,?,?,?,?)").run(
      "u", "ses_current", "user", JSON.stringify({ text: "Current prompt" }), 0, time,
    );
    db.prepare("INSERT INTO session_message VALUES (?,?,?,?,?,?)").run(
      "a", "ses_current", "assistant", "{}", 1, time,
    );
    db.prepare("INSERT INTO session_part VALUES (?,?,?,?,?)").run(
      "ses_current", "a", "text", JSON.stringify({ text: "Current response" }), 0,
    );
    db.prepare("INSERT INTO message VALUES (?,?,?,?)").run(
      "legacy-u", "ses_legacy", JSON.stringify({ role: "user" }), time,
    );
    db.prepare("INSERT INTO message VALUES (?,?,?,?)").run(
      "legacy-a", "ses_legacy", JSON.stringify({ role: "assistant", tokens: { input: 2, output: 3 } }), time + 1,
    );
    db.prepare("INSERT INTO part VALUES (?,?,?)").run("p1", "legacy-u", JSON.stringify({ type: "text", text: "Legacy prompt" }));
    db.prepare("INSERT INTO part VALUES (?,?,?)").run("p2", "legacy-a", JSON.stringify({ type: "text", text: "Legacy response" }));
    db.prepare("INSERT INTO message VALUES (?,?,?,?)").run(
      "duplicate", "ses_current", JSON.stringify({ role: "user", text: "Duplicate legacy prompt" }), time,
    );
  } finally {
    db.close();
  }
  const bytes = await readFile(filename);
  const [source] = await sources("opencode");
  // Shared SQLite sidecars can change while reading; opencode scans tolerate a stale fingerprint.
  const sessions = await scanHistorySource({ ...source, fingerprint: "stale" }, env);
  expect(sessions).toEqual(expect.arrayContaining([
    expect.objectContaining({
      providerSessionId: "ses_current", createdAt, cwd: root, firstPrompt: "Current prompt", lastMessagePreview: "Current response",
      title: "Current", messageCount: 2, totalTokens: 17,
    }),
    expect.objectContaining({
      providerSessionId: "ses_legacy", firstPrompt: "Legacy prompt", lastMessagePreview: "Legacy response",
      title: "Legacy", messageCount: 2, totalTokens: 5,
    }),
  ]));
  const latest = await readHistoryMessages(source, "ses_legacy", undefined, 1, env);
  expect(latest.messages[0]?.content).toBe("Legacy response");
  expect(latest.nextBefore).toBe(1);
  expect((await readHistoryMessages(source, "ses_legacy", latest.nextBefore, 1, env)).messages[0]?.content).toBe("Legacy prompt");
  expect((await readFile(filename)).equals(bytes)).toBe(true);
});

it("scans Pi sessions and pages their messages", async () => {
  const piId = "0f0f0f0f-1111-2222-3333-444444444444";
  const rows = [
    { type: "session", id: piId, timestamp: createdAt, cwd: root },
    { type: "message", timestamp: createdAt, message: { role: "user", content: [{ type: "text", text: "Pi prompt" }] } },
    { type: "message", timestamp: createdAt, message: { role: "assistant", id: "a1",
      usage: { input: 10, output: 4, cacheRead: 1 }, content: [{ type: "toolCall", name: "bash" }] } },
    { type: "message", timestamp: createdAt, message: { role: "assistant", id: "a2",
      content: [{ type: "text", text: "Pi answer" }] } },
  ];
  const filename = await fixture(env.PI_CODING_AGENT_DIR!, "sessions/--project--/2026-02-03T04-05-06-000Z_" + piId + ".jsonl", rows);
  const [source] = await sources("pi");
  const [session] = await scanHistorySource(source, env);
  expect(session).toMatchObject({
    providerSessionId: piId, cwd: root, firstPrompt: "Pi prompt", lastMessagePreview: "Pi answer",
    messageCount: 3, totalTokens: 15,
  });
  const latest = await readHistoryMessages(source, piId, undefined, 1, env);
  expect(latest.messages).toEqual([expect.objectContaining({ role: "assistant", content: "Pi answer" })]);
  expect(latest.nextBefore).toBe(2);
  expect((await readFile(filename)).length).toBeGreaterThan(0);
});

it("reads compressed DSH session archives and skips injected context", async () => {
  const dshId = "session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const rows = [
    { type: "session", version: 4, id: dshId, createdAt: Date.parse(createdAt), cwd: root },
    { type: "user/message", time: Date.parse(createdAt), data: { source: { kind: "time-context" }, content: [{ type: "text", text: "Injected time" }] } },
    { type: "user/message", time: Date.parse(createdAt), data: { source: { kind: "user" }, content: [{ type: "text", text: "DSH prompt" }] } },
    { type: "session/title", time: Date.parse(createdAt), data: { title: "DSH fixture" } },
    { type: "assistant/message", time: Date.parse(createdAt), data: { message: { role: "assistant", content: [
      { type: "reasoning", text: "Private thoughts" },
      { type: "tool-call", name: "win_bash" },
      { type: "text", text: "DSH answer" },
    ] } } },
  ];
  const frames = rows.map((row) => zstdCompressSync(Buffer.from(JSON.stringify(row) + "\n")));
  const filename = path.join(env.DSH_HOME!, "sessions", "--project--", dshId, "session.v4.jsonl.zstd");
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(filename, Buffer.concat(frames));
  const [source] = await sources("dsh");
  const [session] = await scanHistorySource(source, env);
  expect(session).toMatchObject({
    providerSessionId: dshId, cwd: root, title: "DSH fixture", firstPrompt: "DSH prompt",
    lastMessagePreview: "DSH answer", messageCount: 2, createdAt,
  });
  const page = await readHistoryMessages(source, dshId, undefined, 2, env);
  expect(page.messages.map((message) => message.content)).toEqual(["DSH prompt", "DSH answer"]);
  expect(JSON.stringify(page)).not.toMatch(/Injected time|Private thoughts/);

  // Split a JSONL record across two zstd frames, insert a skippable frame, and omit trailing newline.
  const payload = rows.map((row) => JSON.stringify(row)).join("\n");
  const splitAt = Math.floor(payload.length / 2);
  const skipData = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00]); // contains zstd magic inside skippable payload
  const skippable = Buffer.alloc(8 + skipData.length);
  skippable.writeUInt32LE(0x184d2a50, 0);
  skippable.writeUInt32LE(skipData.length, 4);
  skipData.copy(skippable, 8);
  await writeFile(filename, Buffer.concat([
    skippable,
    zstdCompressSync(Buffer.from(payload.slice(0, splitAt))),
    zstdCompressSync(Buffer.from(payload.slice(splitAt))),
  ]));
  const [splitSource] = await sources("dsh");
  const splitPage = await readHistoryMessages(splitSource, dshId, undefined, 2, env);
  expect(splitPage.messages.map((message) => message.content)).toEqual(["DSH prompt", "DSH answer"]);
});

it("reads Antigravity CLI conversation summaries and transcript chunks", async () => {
  const agyId = "11111111-2222-3333-4444-555555555555";
  const filename = path.join(env.ANTIGRAVITY_CLI_HOME!, "conversation_summaries.db");
  await mkdir(path.dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  try {
    db.exec(
      "CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, preview TEXT, step_count INTEGER," +
      " last_modified_time TEXT, workspace_uris TEXT, last_user_input_time TEXT, app_data_dir TEXT, non_top_level INTEGER);" +
      "CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, chunk_index UNINDEXED, title, workspace," +
      " project, user_body, agent_body);",
    );
    db.prepare("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?)").run(
      agyId, "", "Antigravity prompt", 2, "2026-02-03 04:05:06.0000000+00:00",
      JSON.stringify(["file:///D:/Project/demo"]), "2026-02-03 04:05:06.0000000+00:00", "antigravity-cli", 0,
    );
    db.prepare("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?)").run(
      "sub", "Subagent", "Hidden", 1, "2026-02-03 04:05:06.0000000+00:00",
      JSON.stringify(["file:///D:/Project/demo"]), "2026-02-03 04:05:06.0000000+00:00", "antigravity-cli", 1,
    );
    db.prepare("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?)").run(
      "ide", "IDE chat", "Shared db", 1, "2026-02-03 04:05:06.0000000+00:00",
      JSON.stringify(["file:///D:/Project/demo"]), "2026-02-03 04:05:06.0000000+00:00", "antigravity", 0,
    );
    const insert = db.prepare("INSERT INTO conversations_fts VALUES (?,?,?,?,?,?,?)");
    insert.run(agyId, -1, "Title", "demo", "CLI Project", "", "");
    insert.run(agyId, 0, "", "", "", "Antigravity prompt", "Antigravity answer");
  } finally {
    db.close();
  }
  const [source] = await sources("antigravity");
  const sessions = await scanHistorySource(source, env);
  expect(sessions).toEqual([expect.objectContaining({
    providerSessionId: agyId, title: "Antigravity prompt", firstPrompt: "Antigravity prompt",
    cwd: expect.stringMatching(/Project[\\/]demo$/), messageCount: 2, updatedAt: createdAt,
  })]);
  const page = await readHistoryMessages(source, agyId, undefined, 10, env);
  expect(page.messages.map((message) => message.content)).toEqual(["Antigravity prompt", "Antigravity answer"]);
});

it("discovers Antigravity Desktop and CLI stores, filters mirrors/subagents, and prefers transcript.jsonl with safe fallback", async () => {
  const desktopDir = path.join(root, "gemini", "antigravity");
  const cliDir = path.join(root, "gemini", "antigravity-cli");
  const multiEnv: NodeJS.ProcessEnv = {
    ANTIGRAVITY_APP_DATA_DIR: desktopDir,
    ANTIGRAVITY_CLI_HOME: cliDir,
  };
  await Promise.all([mkdir(desktopDir, { recursive: true }), mkdir(cliDir, { recursive: true })]);
  const desktopId = "4a1f6a76-dbb7-4e8a-865a-6f22fab6bf51";
  const desktopDepthSubId = "desktop-depth-sub";
  const desktopParentSubId = "desktop-parent-sub";
  const desktopFtsFallbackId = "desktop-fts-only";
  const desktopSymlinkSubId = "desktop-symlink-transcript";
  const cliId = "cli-top-level";
  const encodedWorkspace = process.platform === "win32"
    ? "file:///d%3A/Desktop/Agent/haoAgent"
    : "file:///tmp/Desktop/Agent/haoAgent";

  const appDb = new DatabaseSync(path.join(desktopDir, "conversation_summaries.db"));
  try {
    // Desktop schema intentionally omits `non_top_level`.
    appDb.exec(
      "CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, preview TEXT, step_count INTEGER," +
      " last_modified_time TEXT, workspace_uris TEXT, last_user_input_time TEXT, app_data_dir TEXT," +
      " nesting_depth INTEGER, parent_conversation_id TEXT);" +
      "CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, chunk_index UNINDEXED, title, workspace," +
      " project, user_body, agent_body);",
    );
    const ins = appDb.prepare("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?)");
    ins.run(desktopId, "Desktop top session", "Fix migration", 10, "2027-01-02 02:44:57.3255391+00:00",
      JSON.stringify([encodedWorkspace]), "2027-01-02 02:28:58.4869714+00:00", "antigravity", 0, "");
    ins.run(desktopDepthSubId, "Depth sub", "Hidden", 2, "2027-01-02 02:00:00+00:00",
      JSON.stringify([encodedWorkspace]), "2027-01-02 02:00:00+00:00", "antigravity", 1, "");
    ins.run(desktopParentSubId, "Parent sub", "Hidden", 2, "2027-01-02 02:00:00+00:00",
      JSON.stringify([encodedWorkspace]), "2027-01-02 02:00:00+00:00", "antigravity", 0, desktopId);
    ins.run(desktopFtsFallbackId, "FTS fallback", "Fallback preview", 2, "2027-01-02 02:10:00+00:00",
      JSON.stringify([encodedWorkspace]), "2027-01-02 02:09:00+00:00", "antigravity", 0, "");
    ins.run(desktopSymlinkSubId, "Symlink fallback", "Safe fallback", 2, "2027-01-02 02:11:00+00:00",
      JSON.stringify([encodedWorkspace]), "2027-01-02 02:10:00+00:00", "antigravity", 0, "");
    // Mirrored CLI row in desktop DB (must be ignored).
    ins.run(cliId, "Mirrored CLI row", "", 5, "2027-01-02 01:00:00+00:00",
      JSON.stringify([encodedWorkspace]), "2027-01-02 01:00:00+00:00", "antigravity-cli", 0, "");
    const fts = appDb.prepare("INSERT INTO conversations_fts VALUES (?,?,?,?,?,?,?)");
    fts.run(desktopId, 0, "", "", "", "FTS user text", "FTS assistant text");
    fts.run(desktopFtsFallbackId, 0, "", "", "", "FTS only user", "FTS only assistant");
    fts.run(desktopSymlinkSubId, 0, "", "", "", "Safe FTS user", "Safe FTS assistant");
  } finally {
    appDb.close();
  }

  const cliDb = new DatabaseSync(path.join(cliDir, "conversation_summaries.db"));
  try {
    cliDb.exec(
      "CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, preview TEXT, step_count INTEGER," +
      " last_modified_time TEXT, workspace_uris TEXT, last_user_input_time TEXT, app_data_dir TEXT," +
      " non_top_level INTEGER, nesting_depth INTEGER, parent_conversation_id TEXT);" +
      "CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, chunk_index UNINDEXED, title, workspace," +
      " project, user_body, agent_body);",
    );
    const ins = cliDb.prepare("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?,?)");
    ins.run(cliId, "CLI real session", "CLI prompt", 4, "2027-01-02 02:30:00+00:00",
      JSON.stringify([encodedWorkspace]), "2027-01-02 02:20:00+00:00", "antigravity-cli", 0, 0, "");
    // Mirrored desktop row in CLI DB (empty FTS, must be ignored).
    ins.run(desktopId, "Mirrored desktop row", "", 10, "2027-01-02 02:44:57+00:00",
      JSON.stringify([encodedWorkspace]), "2027-01-02 02:28:58+00:00", "antigravity", 0, 0, "");
    cliDb.prepare("INSERT INTO conversations_fts VALUES (?,?,?,?,?,?,?)")
      .run(cliId, 0, "", "", "", "CLI user", "CLI assistant");
  } finally {
    cliDb.close();
  }

  const transcriptFile = path.join(desktopDir, "brain", desktopId, ".system_generated", "logs", "transcript.jsonl");
  await mkdir(path.dirname(transcriptFile), { recursive: true });
  await writeFile(transcriptFile, [
    { source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2027-01-02T02:28:58Z",
      content: "<USER_REQUEST>\nFirst transcript prompt\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nmeta\n</ADDITIONAL_METADATA>" },
    { source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", created_at: "2027-01-02T02:28:59Z", content: "Hidden system message" },
    { source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2027-01-02T02:29:00Z", tool_calls: [{ name: "read_file" }] },
    { source: "MODEL", type: "GENERIC", created_at: "2027-01-02T02:29:01Z", content: "Hidden tool output" },
    { source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2027-01-02T02:29:10Z", content: "First transcript answer" },
    { source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2027-01-02T02:44:00Z", content: "Follow-up prompt" },
    { source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2027-01-02T02:44:57Z", content: "Follow-up answer" },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");

  // Create a symlinked logs directory pointing outside brain/ — reader must refuse it and fall back to FTS.
  const outsideLogs = path.join(root, "outside-logs");
  await mkdir(outsideLogs, { recursive: true });
  await writeFile(path.join(outsideLogs, "transcript.jsonl"), JSON.stringify({
    source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2027-01-02T02:10:00Z", content: "ESCAPED SECRET",
  }) + "\n");
  const symlinkParent = path.join(desktopDir, "brain", desktopSymlinkSubId, ".system_generated");
  await mkdir(symlinkParent, { recursive: true });
  await symlink(outsideLogs, path.join(symlinkParent, "logs"), "junction");

  const found: HistorySource[] = [];
  for await (const source of discoverHistorySources("antigravity", multiEnv)) found.push(source);
  expect(found).toHaveLength(2);
  const appSource = found.find((item) => path.dirname(item.path).toLowerCase() === desktopDir.toLowerCase())!;
  const cliSource = found.find((item) => path.dirname(item.path).toLowerCase() === cliDir.toLowerCase())!;
  expect(appSource).toBeTruthy();
  expect(cliSource).toBeTruthy();

  const appSessions = await scanHistorySource(appSource, multiEnv);
  expect(appSessions.map((item) => item.providerSessionId).sort()).toEqual(
    [desktopFtsFallbackId, desktopId, desktopSymlinkSubId].sort(),
  );
  const target = appSessions.find((item) => item.providerSessionId === desktopId)!;
  expect(target).toMatchObject({
    title: "Desktop top session",
    nativeResumeSupported: false,
    cwd: process.platform === "win32" ? path.normalize("d:\\Desktop\\Agent\\haoAgent") : path.normalize("/tmp/Desktop/Agent/haoAgent"),
  });

  const cliSessions = await scanHistorySource(cliSource, multiEnv);
  expect(cliSessions.map((item) => item.providerSessionId)).toEqual([cliId]);
  expect(cliSessions[0]?.nativeResumeSupported).not.toBe(false);

  // Transcript is preferred and preserves per-message timestamps + strips <USER_REQUEST> envelope.
  const transcriptPage = await readHistoryMessages(appSource, desktopId, undefined, 10, multiEnv);
  expect(transcriptPage.messages).toEqual([
    { role: "user", content: "First transcript prompt", createdAt: "2027-01-02T02:28:58.000Z" },
    { role: "assistant", content: "First transcript answer", createdAt: "2027-01-02T02:29:10.000Z" },
    { role: "user", content: "Follow-up prompt", createdAt: "2027-01-02T02:44:00.000Z" },
    { role: "assistant", content: "Follow-up answer", createdAt: "2027-01-02T02:44:57.000Z" },
  ]);
  const paged = await readHistoryMessages(appSource, desktopId, undefined, 2, multiEnv);
  expect(paged.nextBefore).toBe(2);
  expect(paged.messages.map((item) => item.content)).toEqual(["Follow-up prompt", "Follow-up answer"]);

  // Missing transcript falls back to conversations_fts.
  const fallbackPage = await readHistoryMessages(appSource, desktopFtsFallbackId, undefined, 10, multiEnv);
  expect(fallbackPage.messages.map((item) => item.content)).toEqual(["FTS only user", "FTS only assistant"]);

  // Symlinked transcript directory is refused and falls back safely to conversations_fts.
  const symlinkPage = await readHistoryMessages(appSource, desktopSymlinkSubId, undefined, 10, multiEnv);
  expect(symlinkPage.messages.map((item) => item.content)).toEqual(["Safe FTS user", "Safe FTS assistant"]);
  expect(JSON.stringify(symlinkPage)).not.toContain("ESCAPED SECRET");

  // Mirrored row cannot be read from the wrong DB.
  await expect(readHistoryMessages(cliSource, desktopId, undefined, 10, multiEnv)).rejects.toThrow("metadata missing");
  await expect(readHistoryMessages(appSource, cliId, undefined, 10, multiEnv)).rejects.toThrow("metadata missing");

  // Source outside configured Antigravity directories is rejected.
  await expect(assertHistorySource(appSource, { ANTIGRAVITY_APP_DATA_DIR: path.join(root, "other-app"), ANTIGRAVITY_CLI_HOME: path.join(root, "other-cli") }))
    .rejects.toMatchObject({ code: "EACCES" });

  // resolveHistoryHome returns the native CLI home even when ANTIGRAVITY_APP_DATA_DIR or ANTIGRAVITY_CLI_DATA_DIR is set.
  expect(await resolveHistoryHome("antigravity", { ANTIGRAVITY_APP_DATA_DIR: desktopDir })).toBe(cliSource.key);
  expect(await resolveHistoryHome("antigravity", { ANTIGRAVITY_CLI_DATA_DIR: cliDir })).toBe(cliSource.key);
});

it("handles malformed, oversized, and empty Antigravity transcripts with pagination and FTS fallback", async () => {
  const desktopDir = path.join(root, "gemini-resilience", "antigravity");
  const resilienceEnv: NodeJS.ProcessEnv = { ANTIGRAVITY_APP_DATA_DIR: desktopDir };
  await mkdir(desktopDir, { recursive: true });
  const mixedId = "mixed-transcript-id";
  const corruptOnlyId = "corrupt-only-id";
  const db = new DatabaseSync(path.join(desktopDir, "conversation_summaries.db"));
  try {
    db.exec(
      "CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, preview TEXT, step_count INTEGER," +
      " last_modified_time TEXT, workspace_uris TEXT, last_user_input_time TEXT, app_data_dir TEXT," +
      " nesting_depth INTEGER, parent_conversation_id TEXT);" +
      "CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, chunk_index UNINDEXED, title, workspace," +
      " project, user_body, agent_body);",
    );
    const ins = db.prepare("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?)");
    ins.run(mixedId, "Mixed", "Preview", 3, "2027-01-02 02:44:57+00:00", "[]", "2027-01-02 02:28:58+00:00", "antigravity", 0, "");
    ins.run(corruptOnlyId, "Corrupt", "Preview", 1, "2027-01-02 02:44:57+00:00", "[]", "2027-01-02 02:28:58+00:00", "antigravity", 0, "");
    db.prepare("INSERT INTO conversations_fts VALUES (?,?,?,?,?,?,?)")
      .run(corruptOnlyId, 0, "", "", "", "Fallback FTS user", "Fallback FTS assistant");
  } finally {
    db.close();
  }

  const mixedTranscript = path.join(desktopDir, "brain", mixedId, ".system_generated", "logs", "transcript.jsonl");
  await mkdir(path.dirname(mixedTranscript), { recursive: true });
  const oversized = JSON.stringify({
    source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2027-01-02T02:29:30Z", content: "x".repeat(1024 * 1024 + 64),
  });
  await writeFile(mixedTranscript, [
    "{not valid json",
    JSON.stringify({ source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2027-01-02 02:28:58.1234567+00:00", content: "First ask" }),
    oversized,
    JSON.stringify({ source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2027-01-02T02:30:00Z", content: "First reply" }),
    JSON.stringify({ source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2027-01-02T02:31:00Z", content: "Second ask" }),
  ].join("\n"));

  const corruptTranscript = path.join(desktopDir, "brain", corruptOnlyId, ".system_generated", "logs", "transcript.jsonl");
  await mkdir(path.dirname(corruptTranscript), { recursive: true });
  await writeFile(corruptTranscript, "{broken\nnot-json\n");

  const found: HistorySource[] = [];
  for await (const source of discoverHistorySources("antigravity", resilienceEnv)) found.push(source);
  const appSource = found.find((item) => path.dirname(item.path).toLowerCase() === desktopDir.toLowerCase())!;
  expect(appSource).toBeTruthy();

  const latest = await readHistoryMessages(appSource, mixedId, undefined, 2, resilienceEnv);
  expect(latest.totalCount).toBe(3);
  expect(latest.nextBefore).toBe(1);
  expect(latest.messages.map((item) => item.content)).toEqual(["First reply", "Second ask"]);

  const earlier = await readHistoryMessages(appSource, mixedId, latest.nextBefore, 2, resilienceEnv);
  expect(earlier.totalCount).toBe(1);
  expect(earlier.nextBefore).toBeUndefined();
  expect(earlier.messages).toEqual([
    { role: "user", content: "First ask", createdAt: "2027-01-02T02:28:58.123Z" },
  ]);

  const fallback = await readHistoryMessages(appSource, corruptOnlyId, undefined, 10, resilienceEnv);
  expect(fallback.messages.map((item) => item.content)).toEqual(["Fallback FTS user", "Fallback FTS assistant"]);
});

it("accepts Antigravity database without app_data_dir or non_top_level columns and ignores inherited host ANTIGRAVITY_APP_DATA_DIR", async () => {
  const legacyDir = path.join(root, "legacy-agy");
  const hostAppDir = path.join(root, "host-app");
  const legacyEnv: NodeJS.ProcessEnv = { ANTIGRAVITY_CLI_HOME: legacyDir };
  await Promise.all([mkdir(legacyDir, { recursive: true }), mkdir(hostAppDir, { recursive: true })]);
  const db = new DatabaseSync(path.join(legacyDir, "conversation_summaries.db"));
  const hostDb = new DatabaseSync(path.join(hostAppDir, "conversation_summaries.db"));
  try {
    db.exec(
      "CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, preview TEXT, workspace_uris TEXT);" +
      "INSERT INTO conversation_summaries VALUES ('legacy-1', 'Legacy title', 'Legacy preview', '[]');",
    );
    hostDb.exec(
      "CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, preview TEXT, workspace_uris TEXT);" +
      "INSERT INTO conversation_summaries VALUES ('host-1', 'Host leak', 'Should not appear', '[]');",
    );
  } finally {
    db.close();
    hostDb.close();
  }
  const prevAppDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_APP_DATA_DIR = hostAppDir;
  try {
    const found: HistorySource[] = [];
    for await (const source of discoverHistorySources("antigravity", legacyEnv)) found.push(source);
    expect(found).toHaveLength(1);
    const sessions = await scanHistorySource(found[0]!, legacyEnv);
    expect(sessions).toEqual([expect.objectContaining({ providerSessionId: "legacy-1", title: "Legacy title" })]);
  } finally {
    if (prevAppDataDir === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppDataDir;
  }
});

it("changes fingerprints on writes and reports an in-progress or deleted file", async () => {
  expect(await sources("codex")).toEqual([]);
  const filename = await fixture(env.CODEX_HOME!, "sessions/2026/02/03/rollout-" + codexId + ".jsonl", [codexMeta()]);
  const [initial] = await sources("codex");
  await appendFile(filename, JSON.stringify(codexMessage("user", "Later prompt")) + "\n");
  const [changed] = await sources("codex");
  expect(changed.fingerprint).not.toBe(initial.fingerprint);
  await expect(scanHistorySource(initial, env)).rejects.toThrow("changed after discovery");
  expect((await scanHistorySource(changed, env))[0]?.firstPrompt).toBe("Later prompt");
  await rm(filename);
  await expect(assertHistorySource(changed, env)).rejects.toMatchObject({ code: "ENOENT" });
});

it("ignores directory junctions and refuses sources from other configured homes", async () => {
  const filename = await fixture(env.CODEX_HOME!, "sessions/2026/02/03/rollout-" + codexId + ".jsonl", [codexMeta()]);
  const [source] = await sources("codex");
  const outside = path.join(root, "outside");
  await fixture(outside, "04/rollout-" + codexId + ".jsonl", [codexMeta()]);
  const redirect = path.join(env.CODEX_HOME!, "sessions", "2026", "02", "04");
  await symlink(path.join(outside, "04"), redirect, "junction");
  expect(await sources("codex")).toHaveLength(1);
  await expect(assertHistorySource({ ...source, path: path.join(redirect, path.basename(filename)) }, env))
    .rejects.toMatchObject({ code: "EACCES" });
  await expect(assertHistorySource(source, { CODEX_HOME: outside })).rejects.toMatchObject({ code: "EACCES" });
});

