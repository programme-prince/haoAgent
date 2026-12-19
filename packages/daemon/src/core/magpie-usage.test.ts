import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MagpieUsageResolver } from "./magpie-usage.js";

describe("MagpieUsageResolver", () => {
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
