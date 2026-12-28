import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { readOpenCodeContext } from "./opencode-context.js";
import { repairOpenCodeUnknownModels } from "./usage-history.js";

describe("OpenCode context usage & historical unknown model repair", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("reads live token usage & compaction from OpenCode v2 session_message table", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "haoagent-oc-ctx-"));
    dirs.push(tmp);
    const ocDbPath = path.join(tmp, "opencode.db");
    const db = new DatabaseSync(ocDbPath);
    try {
      db.exec(`CREATE TABLE session_message (
        id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
        time_created INTEGER, time_updated INTEGER, data TEXT
      )`);
      db.prepare(
        `INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        "msg_c",
        "ses_v2",
        "compaction",
        1,
        1000,
        1000,
        JSON.stringify({ reason: "auto", tokens: { input: 2000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } } })
      );
      db.prepare(
        `INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        "msg_a",
        "ses_v2",
        "assistant",
        2,
        2000,
        2000,
        JSON.stringify({
          model: { providerID: "opencode", id: "hy4-flash-free" },
          tokens: { input: 1200, output: 150, reasoning: 50, cache: { read: 800, write: 0 } },
        })
      );
    } finally {
      db.close();
    }

    const usage = readOpenCodeContext("ses_v2", ocDbPath);
    expect(usage).not.toBeNull();
    // input = 1200 + 800 = 2000, output = 150 + 50 = 200 => total 2200
    expect(usage?.tokens).toBe(2200);
    expect(usage?.lastCompaction).toEqual({ automatic: true, tokens: 2100 });
  });

  it("reconciles generic 200K models.json limits to 1M for DeepSeek V4.1 Flash while preserving Claude 200K", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "haoagent-oc-ctx-200k-"));
    dirs.push(tmp);
    const cacheDir = path.join(tmp, "opencode");
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      path.join(cacheDir, "models.json"),
      JSON.stringify({
        opencode: {
          name: "OpenCode",
          models: {
            "deepseek-v4.1-flash-free": {
              name: "DeepSeek V4.1 Flash Free",
              limit: { context: 200_000 },
            },
          },
        },
        anthropic: {
          name: "Anthropic",
          models: {
            "claude-sonnet-4-6": {
              name: "Claude Sonnet 4.6",
              limit: { context: 200_000 },
            },
          },
        },
      }),
      "utf-8"
    );
    const ocDbPath = path.join(tmp, "opencode.db");
    const db = new DatabaseSync(ocDbPath);
    try {
      db.exec(`CREATE TABLE session_message (
        id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
        time_created INTEGER, time_updated INTEGER, data TEXT
      )`);
      const insert = db.prepare(`INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)`);
      insert.run(
        "msg_ds",
        "ses_ds",
        "assistant",
        1,
        1000,
        1000,
        JSON.stringify({
          model: { providerID: "opencode", id: "deepseek-v4.1-flash-free" },
          tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
        })
      );
      insert.run(
        "msg_cl",
        "ses_cl",
        "assistant",
        1,
        1000,
        1000,
        JSON.stringify({
          model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
          tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
        })
      );
    } finally {
      db.close();
    }

    const prevCache = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = tmp;
    try {
      expect(readOpenCodeContext("ses_ds", ocDbPath)?.window).toBe(1_000_000);
      expect(readOpenCodeContext("ses_cl", ocDbPath)?.window).toBe(200_000);
    } finally {
      if (prevCache === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prevCache;
    }
  });

  it("repairs historical OpenCode '未上报模型' rows from opencode.db via linked runtime_sessions", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "haoagent-oc-repair-"));
    dirs.push(tmp);
    const ocDbPath = path.join(tmp, "opencode.db");
    const haoDbPath = path.join(tmp, "haoagent.db");

    const oc = new DatabaseSync(ocDbPath);
    try {
      oc.exec(`CREATE TABLE session_message (
        id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
        time_created INTEGER, time_updated INTEGER, data TEXT
      )`);
      oc.prepare(`INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
        "msg_1",
        "ses_repair_1",
        "assistant",
        1,
        Date.parse("2026-12-13T13:50:00.000Z"),
        Date.parse("2026-12-13T13:50:00.000Z"),
        JSON.stringify({ model: { providerID: "opencode", id: "hy4-flash-free" } })
      );
    } finally {
      oc.close();
    }

    const hao = new DatabaseSync(haoDbPath);
    try {
      hao.exec(`
        CREATE TABLE runtime_sessions (
          id TEXT PRIMARY KEY, bot_id TEXT, channel_id TEXT, runtime_type TEXT,
          external_session_id TEXT, cwd TEXT, last_active_at TEXT, created_at TEXT
        );
        CREATE TABLE token_usage (
          message_id TEXT, event_key TEXT, channel_id TEXT, bot_id TEXT,
          runtime TEXT, model TEXT, input INTEGER, output INTEGER, cached INTEGER, at TEXT
        );
      `);
      hao.prepare(`INSERT INTO runtime_sessions VALUES (?,?,?,?,?,?,?,?)`).run(
        "rs_1", "haohao", "ch_1", "opencode", "ses_repair_1", tmp, "2026-12-13T13:50:00.000Z", "2026-12-13T13:49:00.000Z"
      );
      hao.prepare(`INSERT INTO token_usage VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
        "m_1", "id:prt_1", "ch_1", "haohao", "opencode", "未上报模型", 24044, 101, 23552, "2026-12-13T13:50:05.000Z"
      );

      const dry = repairOpenCodeUnknownModels(hao, ocDbPath, false);
      expect(dry).toMatchObject({ apply: false, candidates: 1, repaired: 1, byModel: { "opencode/hy4-flash-free": 1 } });
      expect((hao.prepare("SELECT model FROM token_usage").get() as { model: string }).model).toBe("未上报模型");

      const applied = repairOpenCodeUnknownModels(hao, ocDbPath, true);
      expect(applied).toMatchObject({ apply: true, candidates: 1, repaired: 1 });
      expect((hao.prepare("SELECT model FROM token_usage").get() as { model: string }).model).toBe("opencode/hy4-flash-free");
    } finally {
      hao.close();
    }
  });
});
