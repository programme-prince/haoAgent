import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MagpieUsageResolver } from "./magpie-usage.js";
import { TurnGenerationMetrics } from "./generation-metrics.js";

describe("MagpieUsageResolver", () => {
  it("uses the successful retry once, within the current turn and with its own generation time", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-tps-"));
    try {
      const file = path.join(tmp, "usage.jsonl");
      const row = { route_id: 1, session: "a", req: "group/r", served: "m", t: new Date(2000).toISOString(),
        response_id: "msg", in: 20, out: 898, ms: 32173, ttft_ms: 28941, status: 200 };
      fs.writeFileSync(file, [{ ...row, out: 0, status: 502 }, row, row,
        { ...row, route_id: 2, response_id: "b", ttft_ms: undefined },
        { ...row, route_id: 3, t: new Date(1999).toISOString() }].map(r => JSON.stringify(r)).join("\n") + "\n");
      const resolver = new MagpieUsageResolver(file);
      expect(resolver.turnRequests("a", 2000, 3000)).toMatchObject([
        { responseId: "msg", output: 898, genMs: 3232 }, { responseId: "b", genMs: undefined },
      ]);
      expect(resolver.turnRequests("other", 2000, 3000)).toEqual([]);
      const usage = { input: 20, output: 898, cached: null };
      const measured = new TurnGenerationMetrics();
      measured.record("model", { type: "usage", usage: { ...usage, output: 1796 },
        requests: [{ id: "msg", usage, genMs: 125 }, { id: "b", usage, genMs: 4000 }] },
        resolver.turnRequests("a", 2000, 3000, "group/r[1m]"));
      expect(measured.totals()).toEqual({ genMs: 7232, genOutputTokens: 1796 });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
  it("resolves single-step and multi-step group/* turns to actual served models by session ID", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-magpie-"));
    const usageFile = path.join(tmp, "usage.jsonl");
    try {
      const lines = [
        // Single-step Trae group call
        JSON.stringify({
          route_id: 101,
          t: "2026-12-19T19:11:18.775+08:00",
          req: "group/trae-group",
          served: "deepseek-v4.1-flash-max",
          in: 20306,
          out: 62,
          cache_read: 2048,
          cache_write: 0,
          session: "f7b283a0-ddc9-420f-bbe4-b2765f6942fe",
        }),
        // Multi-step group call mixing two different models inside one Claude SDK turn
        JSON.stringify({
          route_id: 102,
          t: "2026-12-19T19:14:30.000+08:00",
          req: "group/workbuddy-test",
          served: "minimax-m4-highspeed",
          in: 18832,
          out: 77,
          cache_read: 2816,
          cache_write: 0,
          session: "438621e8-5f77-4634-aea2-91a5b36eefcf",
        }),
        JSON.stringify({
          route_id: 103,
          t: "2026-12-19T19:14:36.000+08:00",
          req: "group/workbuddy-test",
          served: "glm-5.3-flash",
          in: 20000,
          out: 120,
          cache_read: 5000,
          cache_write: 0,
          session: "438621e8-5f77-4634-aea2-91a5b36eefcf",
        }),
      ];
      fs.writeFileSync(usageFile, `${lines.join("\n")}\n`, "utf8");

      const resolver = new MagpieUsageResolver(usageFile);

      // Single-step exact match
      const single = resolver.resolveGroupUsage({
        sessionIds: ["f7b283a0-ddc9-420f-bbe4-b2765f6942fe"],
        reqModel: "group/trae-group[1m]",
        atMs: Date.parse("2026-12-19T19:11:22.000+08:00"),
        input: 22354,
        output: 62,
      });
      expect(single).toEqual([
        {
          routeId: "101",
          actualModel: "deepseek-v4.1-flash-max",
          input: 22354,
          output: 62,
          cached: 2048,
          cacheWrite: 0,
        },
      ]);

      // Multi-step rolled-up turn splits back into both actual models
      const multi = resolver.resolveGroupUsage({
        sessionIds: ["438621e8-5f77-4634-aea2-91a5b36eefcf"],
        reqModel: "group/workbuddy-test[1m]",
        atMs: Date.parse("2026-12-19T19:14:40.000+08:00"),
        input: 21648 + 25000,
        output: 77 + 120,
      });
      expect(multi).toHaveLength(2);
      expect(multi?.[0].actualModel).toBe("minimax-m4-highspeed");
      expect(multi?.[1].actualModel).toBe("glm-5.3-flash");

      // Long-session (>15min) cumulative prefix match
      const longSession = resolver.resolveGroupUsage({
        sessionIds: ["f7b283a0-ddc9-420f-bbe4-b2765f6942fe"],
        reqModel: "group/trae-group[1m]",
        atMs: Date.parse("2026-12-19T20:30:00.000+08:00"),
        input: 22354,
        output: 62,
      });
      expect(longSession?.[0].actualModel).toBe("deepseek-v4.1-flash-max");

      // Unmatched session returns null (never guesses)
      expect(
        resolver.resolveGroupUsage({
          sessionIds: ["unknown-session"],
          reqModel: "group/trae-group[1m]",
          atMs: Date.parse("2026-12-19T19:11:22.000+08:00"),
          input: 22354,
          output: 62,
        })
      ).toBeNull();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("streams in fixed chunks, skips oversized head, handles UTF-8 boundaries, and enforces LRU caps", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-magpie-lru-"));
    const usageFile = path.join(tmp, "usage.jsonl");
    try {
      const makeLine = (routeId: number, sid: string, model: string, pad = "") =>
        JSON.stringify({
          route_id: routeId,
          t: new Date(10_000 + routeId * 1000).toISOString(),
          req: "group/demo",
          served: model,
          provider: pad,
          in: 100 + routeId,
          out: 10 + routeId,
          status: 200,
          response_id: `resp_${routeId}`,
          session: sid,
        });

      // Multi-byte UTF-8 padding ensures chunk splits don't corrupt characters.
      const lines: string[] = [];
      for (let i = 1; i <= 12; i += 1) {
        lines.push(makeLine(i, `sess_${i}`, `model-${i}`, "中文边界填充".repeat(6)));
      }
      fs.writeFileSync(usageFile, `${lines.join("\n")}\n`, "utf8");

      const resolver = new MagpieUsageResolver(usageFile, {
        maxSessions: 2,
        maxRouteIds: 3,
        chunkBytes: 128,
        maxTailBytes: 900,
      });

      // Only the most recent 2 sessions remain after tail + LRU cap.
      const latest = resolver.resolveGroupUsage({
        sessionIds: ["sess_12"],
        reqModel: "group/demo",
        atMs: 10_000 + 13 * 1000,
        input: 112,
        output: 22,
      });
      expect(latest?.[0].actualModel).toBe("model-12");

      const evicted = resolver.resolveGroupUsage({
        sessionIds: ["sess_1"],
        reqModel: "group/demo",
        atMs: 10_000 + 2 * 1000,
        input: 101,
        output: 11,
      });
      expect(evicted).toBeNull();

      // Incremental append without trailing newline is held until newline arrives.
      fs.appendFileSync(usageFile, makeLine(13, "sess_13", "model-13"), "utf8");
      expect(
        resolver.resolveGroupUsage({
          sessionIds: ["sess_13"],
          reqModel: "group/demo",
          atMs: 10_000 + 14 * 1000,
          input: 113,
          output: 23,
        })
      ).toBeNull();

      fs.appendFileSync(usageFile, "\n", "utf8");
      expect(
        resolver.resolveGroupUsage({
          sessionIds: ["sess_13"],
          reqModel: "group/demo",
          atMs: 10_000 + 14 * 1000,
          input: 113,
          output: 23,
        })?.[0].actualModel
      ).toBe("model-13");

      // Previous session 12 stays warm, older ones evicted (maxSessions=2).
      expect(
        resolver.resolveGroupUsage({
          sessionIds: ["sess_11"],
          reqModel: "group/demo",
          atMs: 10_000 + 12 * 1000,
          input: 111,
          output: 21,
        })
      ).toBeNull();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps the first line intact when maxTailBytes lands exactly after a newline", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-magpie-align-"));
    const usageFile = path.join(tmp, "usage.jsonl");
    try {
      const line1 =
        JSON.stringify({
          route_id: 1,
          t: "2026-12-31T10:00:01.000Z",
          req: "group/demo",
          served: "model-1",
          in: 10,
          out: 5,
          status: 200,
          session: "s1",
        }) + "\n";
      const line2 =
        JSON.stringify({
          route_id: 2,
          t: "2026-12-31T10:00:02.000Z",
          req: "group/demo",
          served: "model-2",
          in: 20,
          out: 10,
          status: 200,
          session: "s2",
        }) + "\n";
      fs.writeFileSync(usageFile, line1 + line2, "utf8");

      const resolver = new MagpieUsageResolver(usageFile, {
        chunkBytes: 64,
        maxTailBytes: Buffer.byteLength(line2, "utf8"),
      });
      expect(
        resolver.resolveGroupUsage({
          sessionIds: ["s2"],
          reqModel: "group/demo",
          atMs: Date.parse("2026-12-31T10:00:03.000Z"),
          input: 20,
          output: 10,
        })?.[0].actualModel
      ).toBe("model-2");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
