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
});
