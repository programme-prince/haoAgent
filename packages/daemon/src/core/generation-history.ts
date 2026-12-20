import type { DatabaseSync } from "node:sqlite";
import { readOpenCodeTimings } from "@haoagent/runtime";
import type { MagpieUsageResolver } from "./magpie-usage.js";
import { TurnGenerationMetrics } from "./generation-metrics.js";

type Totals = ReturnType<TurnGenerationMetrics["totals"]>;
const cache = new WeakMap<DatabaseSync, Map<string, Totals>>();

// Legacy gen_ms summed arbitrary text fragments. Only recover samples backed
// by original request records. No writes, and no inference from wall time.
export function historicalGeneration(db: DatabaseSync, channelId: string, router: MagpieUsageResolver) {
  const byTurn = cache.get(db) ?? new Map<string, Totals>();
  cache.set(db, byTurn);
  const turns = db.prepare(`SELECT t.message_id AS id, t.runtime, t.created_at AS ended,
      t.duration_ms + t.approval_wait_ms AS elapsed, s.external_session_id AS sid
    FROM turn_metrics t JOIN runtime_sessions s ON s.bot_id=t.bot_id AND s.channel_id=t.channel_id
    WHERE t.channel_id=? AND t.request_timed=0 AND t.runtime IN ('opencode','claude-sdk')`)
    .all(channelId) as Array<{ id: string; runtime: string; ended: string; elapsed: number; sid: string }>;
  const result = { genMs: 0, genOutputTokens: 0 };
  for (const turn of turns) {
    const key = JSON.stringify([turn.id, turn.sid, turn.ended]);
    let totals = byTurn.get(key);
    if (!totals) {
      const rows = db.prepare(`SELECT event_key AS key, output FROM token_usage
        WHERE message_id=? AND channel_id=? AND runtime=? AND event_key NOT LIKE 'live:%'`)
        .all(turn.id, channelId, turn.runtime) as Array<{ key: string; output: number }>;
      const metrics = new TurnGenerationMetrics();
      if (turn.runtime === "opencode") {
        const requests = rows.filter(r => r.key.startsWith("id:msg_")).map(r => ({
          sessionId: turn.sid, messageId: r.key.slice(3), output: r.output,
        }));
        const times = readOpenCodeTimings(requests);
        for (const { messageId, output } of requests) {
          const usage = { input: 0, cached: null, output };
          metrics.record(messageId, { type: "usage", usage,
            requests: [{ id: messageId, usage, genMs: times.get(messageId) }] });
        }
      } else {
        const end = Date.parse(turn.ended);
        const routes = router.turnRequests(turn.sid, end - turn.elapsed, end);
        // Require a matching persisted route, not just a timestamp or a model name.
        const anchors = new Set(rows.map(r => r.key.replace(/^magpie:(session:)?/, "")));
        if (routes.some(r => anchors.has(r.routeId))) {
          const output = rows.reduce((n, row) => n + row.output, 0);
          const usage = { input: 0, cached: null, output };
          const requests = routes.filter(r => anchors.has(r.routeId) && r.responseId)
            .map(r => ({ id: r.responseId!, usage: { ...usage, output: r.output } }));
          metrics.record(turn.id, { type: "usage", usage, requests }, routes);
        }
      }
      totals = metrics.totals();
      byTurn.set(key, totals);
    }
    result.genMs += totals.genMs;
    result.genOutputTokens += totals.genOutputTokens;
  }
  return result;
}
