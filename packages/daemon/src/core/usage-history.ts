import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { tokenUsage } from "@haoagent/runtime";
import type { TokenUsage } from "@haoagent/shared";

type Session = { channel_id: string; bot_id: string; external_session_id: string; runtime_type: string; cwd: string; created_at: string };
type Entry = TokenUsage & { at: string; key: string; session: Session };
type Sources = { claude: string; codex: string; opencode: string };
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

// Only use the exact session ID from runtime_sessions, never fuzzy-match by timestamp or cwd.
function logFile(s: Session, dirs: Sources) {
  const id = s.external_session_id;
  if (!uuid.test(id)) return;
  if (s.runtime_type === "claude-sdk") {
    return path.join(dirs.claude, "projects", s.cwd.replace(/[^a-z0-9]/gi, "-"), `${id}.jsonl`);
  }
  if (s.runtime_type !== "codex-app") return;
  for (const offset of [0,-1,1]) {
    const date = new Date(Date.parse(s.created_at) + offset * 86400000).toISOString().slice(0,10);
    const dir = path.join(dirs.codex, "sessions", ...date.split("-"));
    if (!fs.existsSync(dir)) continue;
    const name = fs.readdirSync(dir).find(n => n.endsWith(`-${id}.jsonl`));
    if (name) return path.join(dir, name);
  }
}

async function nativeEntries(session: Session, dirs: Sources, until: string) {
  const entries = new Map<string, Entry>();
  const add = (at: string, key: string, u?: TokenUsage) => {
    if (!u || !Number.isFinite(Date.parse(at))) return;
    at = new Date(at).toISOString();
    if (at >= until || Date.parse(at) < Date.parse(session.created_at) - 5000) return;
    entries.set(key, { ...u, session, at, key });
  };
  const id = session.external_session_id;
  if (session.runtime_type === "opencode" && fs.existsSync(dirs.opencode)) {
    const oc = new DatabaseSync(dirs.opencode, { readOnly: true });
    const fmtModel = (prov: unknown, mod: unknown) => {
      const m = typeof mod === "string" ? mod.trim() : "";
      if (!m) return undefined;
      const p = typeof prov === "string" ? prov.trim() : "";
      return p && !m.includes("/") ? `${p}/${m}` : m;
    };
    try {
      let foundV2 = false;
      try {
        const v2Rows = oc.prepare(`SELECT id, time_created,
          json_extract(data,'$.model.providerID') provider,
          json_extract(data,'$.model.id') model,
          json_extract(data,'$.tokens') tokens
          FROM session_message WHERE session_id=? AND type='assistant'`);
        for (const row of v2Rows.all(id)) {
          if (typeof row.tokens === "string") {
            foundV2 = true;
            add(
              new Date(Number(row.time_created)).toISOString(),
              String(row.id),
              tokenUsage("opencode", JSON.parse(row.tokens), fmtModel(row.provider, row.model))
            );
          }
        }
      } catch {
        // older OpenCode DB without session_message table
      }
      if (!foundV2) {
        try {
          const rows = oc.prepare(`SELECT id, time_created,
            json_extract(data,'$.providerID') provider,
            json_extract(data,'$.modelID') model,
            json_extract(data,'$.tokens') tokens
            FROM message WHERE session_id=? AND json_extract(data,'$.role')='assistant'`);
          for (const row of rows.all(id)) {
            if (typeof row.tokens === "string") {
              add(
                new Date(Number(row.time_created)).toISOString(),
                String(row.id),
                tokenUsage("opencode", JSON.parse(row.tokens), fmtModel(row.provider, row.model))
              );
            }
          }
        } catch {
          // ignore missing legacy message table
        }
      }
    } finally { oc.close(); }
    return entries;
  }
  const file = logFile(session, dirs);
  if (!file || !fs.existsSync(file)) return entries;
  let model: string | undefined;
  let previous: TokenUsage = { input: 0, output: 0, cached: 0 };
  let matched = false;
  const lines = createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e) continue;
    if (session.runtime_type === "claude-sdk") {
      const m = e.message;
      if (e.type !== "assistant" || e.sessionId !== id || e.isSidechain || !m?.id || m.model === "<synthetic>") continue;
      // Multiple content blocks can report the same full request usage. Keep the final measurement.
      add(e.timestamp, e.requestRef || m.id, tokenUsage("claude", m.usage, e.requestedModel || m.model));
      continue;
    }
    const p = e.payload;
    if (e.type === "session_meta") matched = p?.id === id;
    if (!matched) continue;
    if (e.type === "turn_context") model = p?.model;
    if (e.type !== "event_msg" || p?.type !== "token_count") continue;
    const u = tokenUsage("codex", p.info?.total_token_usage, model);
    if (!u || u.input < previous.input || u.output < previous.output) continue;
    const input = u.input - previous.input, output = u.output - previous.output;
    if (!input && !output) continue;
    const cache = u.cached != null && previous.cached != null ? u.cached - previous.cached : null;
    add(e.timestamp, `${u.input}:${u.output}`, { input, output, cached: cache != null && cache >= 0 && cache <= input ? cache : null, model });
    previous = u;
  }
  return entries;
}

export async function backfillUsage(db: DatabaseSync, dirs: Sources, apply = false) {
  // Exclude the entire first live turn, including SDK requests made before its final usage event.
  // Older versions moved messages to the tail without updating usage.message_id.
  const cutoff = db.prepare(`SELECT MIN(min(t.at,coalesce(m.created_at,(
      SELECT MIN(x.created_at) FROM messages x WHERE x.channel_id=t.channel_id AND x.sender_bot_id=t.bot_id
      AND x.created_at <= t.at AND x.updated_at >= t.at
    ),t.at))) AS at FROM token_usage t LEFT JOIN messages m ON m.id=t.message_id
    WHERE t.message_id NOT LIKE 'history:%'`).get()?.at;
  const until = typeof cutoff === "string" ? cutoff : new Date().toISOString();
  const sessions = db.prepare(`SELECT * FROM runtime_sessions r WHERE created_at < ? AND NOT EXISTS (
    SELECT 1 FROM runtime_sessions other WHERE other.external_session_id=r.external_session_id AND other.id<>r.id
  )`).all(until) as unknown as Session[];
  const entries: Entry[] = [];
  const skipped: Record<string, number> = {};
  for (const s of sessions) {
    const found = await nativeEntries(s, dirs, until);
    if (!found.size) skipped[s.runtime_type] = (skipped[s.runtime_type] ?? 0) + 1;
    for (const entry of found.values()) entries.push(entry);
  }
  const stats: Record<string, { sessions: number; records: number; tokens: number }> = {};
  const seen = new Set<string>();
  const exists = db.prepare(`SELECT 1 FROM token_usage WHERE message_id=? AND event_key=?`);
  const insert = apply && db.prepare(`INSERT INTO token_usage (message_id,event_key,channel_id,bot_id,runtime,model,input,output,cached,cache_write,reported_cost_usd,at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  if (apply) db.exec("BEGIN IMMEDIATE");
  try {
    for (const e of entries) {
      const s = e.session;
      const key = `history:${s.runtime_type}:${s.external_session_id}`;
      if (exists.get(key,e.key)) continue;
      const group = stats[s.runtime_type] ??= { sessions: 0, records: 0, tokens: 0 };
      if (!seen.has(key)) group.sessions++;
      seen.add(key);
      group.records++;
      group.tokens += e.input + e.output;
      if (insert) insert.run(key,e.key,s.channel_id,s.bot_id,s.runtime_type,e.model || "未上报模型",e.input,e.output,e.cached,e.cacheWrite ?? null,e.costUsd ?? null,e.at);
    }
    if (apply) db.exec("COMMIT");
  } catch (error) {
    if (apply) db.exec("ROLLBACK");
    throw error;
  }
  return { apply, until, stats, skipped };
}

/**
 * Repairs historical OpenCode token_usage rows recorded with `"未上报模型"` by resolving
 * the actual `providerID/modelID` from OpenCode's local SQLite DB via linked `runtime_sessions`.
 */
export function repairOpenCodeUnknownModels(
  db: DatabaseSync,
  opencodeDbPath: string,
  apply = false
): { apply: boolean; candidates: number; repaired: number; byModel: Record<string, number> } {
  const byModel: Record<string, number> = {};
  const unknownRows = db
    .prepare(
      `SELECT rowid, channel_id, bot_id, event_key, at
       FROM token_usage
       WHERE runtime = 'opencode' AND (model = '未上报模型' OR model = '' OR model IS NULL)`
    )
    .all() as Array<{ rowid: number; channel_id: string; bot_id: string; event_key: string; at: string }>;

  if (unknownRows.length === 0 || !fs.existsSync(opencodeDbPath)) {
    return { apply, candidates: unknownRows.length, repaired: 0, byModel };
  }

  const oc = new DatabaseSync(opencodeDbPath, { readOnly: true });
  const fmtModel = (prov: unknown, mod: unknown): string | undefined => {
    const m = typeof mod === "string" ? mod.trim() : "";
    if (!m) return undefined;
    const p = typeof prov === "string" ? prov.trim() : "";
    return p && !m.includes("/") ? `${p}/${m}` : m;
  };

  try {
    // Load linked external_session_ids per (channel_id, bot_id)
    const sessionRows = db
      .prepare(
        `SELECT channel_id, bot_id, external_session_id, created_at
         FROM runtime_sessions
         WHERE runtime_type = 'opencode'
         ORDER BY created_at DESC`
      )
      .all() as Array<{ channel_id: string; bot_id: string; external_session_id: string; created_at: string }>;

    const sessionsByKey = new Map<string, string[]>();
    for (const s of sessionRows) {
      const k = `${s.channel_id}\0${s.bot_id}`;
      const list = sessionsByKey.get(k) ?? [];
      if (!list.includes(s.external_session_id)) list.push(s.external_session_id);
      sessionsByKey.set(k, list);
    }

    const sessionModelCache = new Map<string, Array<{ at: number; model: string }>>();
    const loadSessionModels = (sid: string): Array<{ at: number; model: string }> => {
      const cached = sessionModelCache.get(sid);
      if (cached) return cached;
      const entries: Array<{ at: number; model: string }> = [];
      try {
        const v2 = oc
          .prepare(
            `SELECT time_created,
                    json_extract(data,'$.model.providerID') AS provider,
                    json_extract(data,'$.model.id') AS model
             FROM session_message
             WHERE session_id = ? AND type = 'assistant'
               AND json_extract(data,'$.model.id') IS NOT NULL
             ORDER BY time_created ASC`
          )
          .all(sid) as Array<{ time_created: number; provider: unknown; model: unknown }>;
        for (const r of v2) {
          const m = fmtModel(r.provider, r.model);
          if (m) entries.push({ at: Number(r.time_created) || 0, model: m });
        }
      } catch {
        // ignore if v2 table missing
      }
      if (entries.length === 0) {
        try {
          const v1 = oc
            .prepare(
              `SELECT time_created,
                      json_extract(data,'$.providerID') AS provider,
                      json_extract(data,'$.modelID') AS model
               FROM message
               WHERE session_id = ? AND json_extract(data,'$.role') = 'assistant'
                 AND json_extract(data,'$.modelID') IS NOT NULL
               ORDER BY time_created ASC`
            )
            .all(sid) as Array<{ time_created: number; provider: unknown; model: unknown }>;
          for (const r of v1) {
            const m = fmtModel(r.provider, r.model);
            if (m) entries.push({ at: Number(r.time_created) || 0, model: m });
          }
        } catch {
          // ignore if v1 table missing
        }
      }
      sessionModelCache.set(sid, entries);
      return entries;
    };

    const updates: Array<{ rowid: number; model: string }> = [];
    for (const row of unknownRows) {
      const sids = sessionsByKey.get(`${row.channel_id}\0${row.bot_id}`) ?? [];
      const rowTime = Date.parse(row.at) || 0;
      let bestModel: string | undefined;
      let bestDist = Number.POSITIVE_INFINITY;

      for (const sid of sids) {
        const models = loadSessionModels(sid);
        for (const entry of models) {
          const dist = Math.abs(entry.at - rowTime);
          if (dist < bestDist) {
            bestDist = dist;
            bestModel = entry.model;
          }
        }
      }
      if (bestModel) {
        updates.push({ rowid: row.rowid, model: bestModel });
        byModel[bestModel] = (byModel[bestModel] ?? 0) + 1;
      }
    }

    if (apply && updates.length > 0) {
      const stmt = db.prepare(`UPDATE token_usage SET model = ? WHERE rowid = ?`);
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const u of updates) stmt.run(u.model, u.rowid);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    }

    return { apply, candidates: unknownRows.length, repaired: updates.length, byModel };
  } finally {
    oc.close();
  }
}
