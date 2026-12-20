import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { openDaemonDatabase } from "../db/schema.js";
import { historicalGeneration } from "./generation-history.js";
import { MagpieUsageResolver } from "./magpie-usage.js";

function seedTurn(db: ReturnType<typeof openDaemonDatabase>, messageId: string, runtime: string, ended: string) {
  db.prepare(
    `INSERT INTO messages (id, channel_id, trace_id, sender_type, content, status, created_at, updated_at)
     VALUES (?, 'ch1', ?, 'bot', 'ok', 'done', ?, ?)`
  ).run(messageId, `tr_${messageId}`, ended, ended);
  db.prepare(
    `INSERT INTO turn_metrics (message_id, channel_id, bot_id, runtime, duration_ms, approval_wait_ms,
       ttft_sum_ms, ttft_count, gen_ms, gen_output_tokens, created_at, request_timed)
     VALUES (?, 'ch1', 'bot1', ?, 2000, 0, 0, 0, 999, 999, ?, 0)`
  ).run(messageId, runtime, ended);
}

describe("historicalGeneration", () => {
  it("recovers a legacy Claude turn from its own router records", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-history-"));
    const db = openDaemonDatabase(":memory:");
    try {
      const ended = new Date(10_000).toISOString();
      db.prepare("INSERT INTO channels (id, type, name, created_at, updated_at) VALUES ('ch1', 'dm', 'T', ?, ?)")
        .run(ended, ended);
      db.prepare("INSERT INTO bots (id, name, role, persona_path, memory_path, runtime_type, created_at, updated_at) VALUES ('bot1','b','','','','claude-sdk',?,?)")
        .run(ended, ended);
      // The live session row now points at another engine: the historical turn
      // still belongs to this channel and must not be dropped by the join.
      db.prepare(
        `INSERT INTO runtime_sessions (id, bot_id, channel_id, runtime_type, external_session_id, cwd, status, last_active_at, created_at)
         VALUES ('rs1', 'bot1', 'ch1', 'opencode', 'ses_new', '', 'active', ?, ?)`
      ).run(ended, ended);
      seedTurn(db, "m1", "claude-sdk", ended);
      db.prepare(
        `INSERT INTO token_usage (message_id, event_key, channel_id, bot_id, runtime, model, input, output, cached, cache_write, reported_cost_usd, at)
         VALUES ('m1', 'magpie:route-1', 'ch1', 'bot1', 'claude-sdk', 'm', 10, 300, NULL, NULL, NULL, ?)`
      ).run(ended);

      const usageFile = path.join(tmp, "usage.jsonl");
      fs.writeFileSync(usageFile, JSON.stringify({
        route_id: "route-1", t: new Date(9_000).toISOString(), session: "ses_old", req: "group/r",
        served: "m", in: 10, out: 300, ms: 1500, ttft_ms: 500, status: 200, response_id: "msg_1",
      }) + "\n");

      // The persisted route id is the anchor, so the stale session id is never
      // trusted on its own: no anchor match means no sample.
      const noAnchor = new MagpieUsageResolver(usageFile);
      expect(historicalGeneration(db, "ch1", noAnchor)).toEqual({ genMs: 0, genOutputTokens: 0 });

      db.prepare("UPDATE runtime_sessions SET external_session_id = 'ses_old' WHERE id = 'rs1'").run();
      const resolver = new MagpieUsageResolver(usageFile);
      expect(historicalGeneration(db, "ch1", resolver)).toEqual({ genMs: 1000, genOutputTokens: 300 });
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("recovers a legacy OpenCode turn from its own message records", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-history-oc-"));
    const db = openDaemonDatabase(":memory:");
    try {
      const ended = new Date(10_000).toISOString();
      db.prepare("INSERT INTO channels (id, type, name, created_at, updated_at) VALUES ('ch1', 'dm', 'T', ?, ?)")
        .run(ended, ended);
      db.prepare("INSERT INTO bots (id, name, role, persona_path, memory_path, runtime_type, created_at, updated_at) VALUES ('bot1','b','','','','opencode',?,?)")
        .run(ended, ended);
      db.prepare(
        `INSERT INTO runtime_sessions (id, bot_id, channel_id, runtime_type, external_session_id, cwd, status, last_active_at, created_at)
         VALUES ('rs1', 'bot1', 'ch1', 'claude-sdk', 'ses_live', '', 'active', ?, ?)`
      ).run(ended, ended);
      seedTurn(db, "m1", "opencode", ended);
      db.prepare(
        `INSERT INTO token_usage (message_id, event_key, channel_id, bot_id, runtime, model, input, output, cached, cache_write, reported_cost_usd, at)
         VALUES ('m1', 'id:msg_a', 'ch1', 'bot1', 'opencode', 'm', 10, 899, NULL, NULL, NULL, ?)`
      ).run(ended);

      // A message id alone is not enough: the native session and token total must match.
      // getOpenCodeDbPath resolves <XDG_DATA_HOME>/opencode/opencode.db.
      fs.mkdirSync(path.join(tmp, "opencode"), { recursive: true });
      const ocDb = new DatabaseSync(path.join(tmp, "opencode", "opencode.db"));
      ocDb.exec("CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,data TEXT)");
      ocDb.prepare("INSERT INTO session_message VALUES ('msg_a','ses_old','assistant',?)").run(JSON.stringify({
        time: { firstToken: 1000, streamed: 3569, completed: 4454 }, tokens: { output: 414, reasoning: 485 },
      }));
      ocDb.close();

      const prev = process.env.XDG_DATA_HOME;
      process.env.XDG_DATA_HOME = tmp;
      try {
        // Point the resolver at a non-existent file: the OpenCode branch must not need it.
        const router = new MagpieUsageResolver(path.join(tmp, "missing.jsonl"));
        expect(historicalGeneration(db, "ch1", router)).toEqual({ genMs: 0, genOutputTokens: 0 });
        db.prepare("UPDATE runtime_sessions SET external_session_id = 'ses_old' WHERE id = 'rs1'").run();
        expect(historicalGeneration(db, "ch1", router)).toEqual({ genMs: 2569, genOutputTokens: 899 });
      } finally {
        if (prev === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = prev;
      }
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
