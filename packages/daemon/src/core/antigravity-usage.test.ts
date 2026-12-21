import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AntigravityTranscriptUsageResolver,
  extractAntigravityStepIndex,
} from "./antigravity-usage.js";

function writeTranscript(brainDir: string, sessionId: string, content: string): string {
  const logsDir = path.join(brainDir, sessionId, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const filePath = path.join(logsDir, "transcript.jsonl");
  fs.writeFileSync(filePath, content, "utf8");
  return filePath;
}

describe("AntigravityTranscriptUsageResolver", () => {
  it("extracts step indices from Antigravity token_usage event keys", () => {
    expect(extractAntigravityStepIndex("id:step:2")).toBe(2);
    expect(extractAntigravityStepIndex("live:id:step:88")).toBe(88);
    expect(extractAntigravityStepIndex("agy:step:125")).toBe(125);
    expect(extractAntigravityStepIndex("step:4")).toBe(4);
    expect(extractAntigravityStepIndex("id:result")).toBeNull();
    expect(extractAntigravityStepIndex("id:result-remainder")).toBeNull();
    expect(extractAntigravityStepIndex(undefined)).toBeNull();
  });

  it("resolves per-step orchestrator usage across planner/executor model switches and incremental flushes", () => {
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-agy-usage-"));
    try {
      const sid = "b8948d6c-0149-4402-9e02-daffe2fe785d";
      const filePath = writeTranscript(
        brainDir,
        sid,
        [
          JSON.stringify({
            step_index: 2,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-21T07:57:08Z",
            model: "gemini-4-neon-high",
            input_tokens: 21472,
            cache_read_tokens: 0,
            output_tokens: 356,
          }),
          JSON.stringify({
            step_index: 85,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-21T08:07:43Z",
            model: "gemini-4-neon-high",
            input_tokens: 2134,
            cache_read_tokens: 130238,
            output_tokens: 2842,
          }),
        ].join("\n") + "\n"
      );

      const resolver = new AntigravityTranscriptUsageResolver(brainDir);

      // Planner step resolves to Neon
      expect(
        resolver.resolveOrchestratorUsage({
          sessionIds: [sid],
          reqModel: "gemini-pro-orchestrator-neon",
          eventKey: "id:step:85",
          atMs: Date.parse("2026-12-21T08:07:45Z"),
          input: 132372,
          output: 2842,
          cached: 130238,
        })
      ).toEqual([
        {
          stepKey: "step:85",
          actualModel: "gemini-4-neon-high",
          input: 132372,
          output: 2842,
          cached: 130238,
          cacheWrite: null,
        },
      ]);

      // Null cached/cacheWrite from SQLite rows recover values from the transcript
      expect(
        resolver.resolveOrchestratorUsage({
          sessionIds: [sid],
          reqModel: "gemini-pro-orchestrator-neon",
          eventKey: "id:step:85",
          atMs: Date.parse("2026-12-21T08:07:45Z"),
          input: 132372,
          output: 2842,
          cached: null,
          cacheWrite: null,
        })
      ).toEqual([
        {
          stepKey: "step:85",
          actualModel: "gemini-4-neon-high",
          input: 132372,
          output: 2842,
          cached: 130238,
          cacheWrite: null,
        },
      ]);

      // Simulate partial trailing line written mid-step, then flushed cleanly
      const step88Line = JSON.stringify({
        step_index: 88,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-21T08:08:09Z",
        model: "gemini-helium-high",
        input_tokens: 114139,
        cache_read_tokens: 0,
        output_tokens: 265,
      });
      fs.appendFileSync(filePath, step88Line.slice(0, 40), "utf8");
      expect(
        resolver.resolveOrchestratorUsage({
          sessionIds: [sid],
          reqModel: "gemini-pro-orchestrator-neon",
          eventKey: "id:step:88",
          input: 114139,
          output: 265,
          cached: 0,
        })
      ).toBeNull();

      fs.appendFileSync(filePath, step88Line.slice(40) + "\n", "utf8");
      expect(
        resolver.resolveOrchestratorUsage({
          sessionIds: [sid],
          reqModel: "gemini-pro-orchestrator-neon",
          eventKey: "id:step:88",
          input: 114139,
          output: 265,
          cached: 0,
        })
      ).toEqual([
        {
          stepKey: "step:88",
          actualModel: "gemini-helium-high",
          input: 114139,
          output: 265,
          cached: 0,
          cacheWrite: null,
        },
      ]);
    } finally {
      fs.rmSync(brainDir, { recursive: true, force: true });
    }
  });

  it("splits turn-aggregated orchestrator result rows across planner and executor steps", () => {
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-agy-rollup-"));
    try {
      const sid = "session-rollup-1";
      writeTranscript(
        brainDir,
        sid,
        [
          JSON.stringify({
            step_index: 2,
            created_at: "2026-12-21T08:00:00Z",
            model: "gemini-4-neon-high",
            input_tokens: 10000,
            cache_read_tokens: 0,
            output_tokens: 400,
          }),
          JSON.stringify({
            step_index: 5,
            created_at: "2026-12-21T08:00:10Z",
            model: "gemini-helium-high",
            input_tokens: 2000,
            cache_read_tokens: 10000,
            output_tokens: 150,
          }),
        ].join("\n") + "\n"
      );

      const resolver = new AntigravityTranscriptUsageResolver(brainDir);
      const segments = resolver.resolveOrchestratorUsage({
        sessionIds: [sid],
        reqModel: "gemini-pro-orchestrator-neon",
        eventKey: "id:result",
        atMs: Date.parse("2026-12-21T08:00:12Z"),
        input: 22000,
        output: 550,
        cached: 10000,
      });

      expect(segments).toEqual([
        {
          stepKey: "step:2",
          actualModel: "gemini-4-neon-high",
          input: 10000,
          output: 400,
          cached: 0,
          cacheWrite: null,
        },
        {
          stepKey: "step:5",
          actualModel: "gemini-helium-high",
          input: 12000,
          output: 150,
          cached: 10000,
          cacheWrite: null,
        },
      ]);
    } finally {
      fs.rmSync(brainDir, { recursive: true, force: true });
    }
  });

  it("rejects unsafe session IDs, non-orchestrator models, and unmatched token totals", () => {
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-agy-safe-"));
    try {
      const sid = "safe-session-1";
      writeTranscript(
        brainDir,
        sid,
        JSON.stringify({
          step_index: 2,
          model: "gemini-4-neon-high",
          input_tokens: 1000,
          cache_read_tokens: 0,
          output_tokens: 50,
        }) + "\n"
      );
      const resolver = new AntigravityTranscriptUsageResolver(brainDir);

      expect(
        resolver.resolveOrchestratorUsage({
          sessionIds: ["../escape"],
          reqModel: "gemini-pro-orchestrator-neon",
          eventKey: "id:step:2",
          input: 1000,
          output: 50,
        })
      ).toBeNull();

      expect(
        resolver.resolveOrchestratorUsage({
          sessionIds: [sid],
          reqModel: "gemini-4-neon-high",
          eventKey: "id:step:2",
          input: 1000,
          output: 50,
        })
      ).toBeNull();

      expect(
        resolver.resolveOrchestratorUsage({
          sessionIds: [sid],
          reqModel: "gemini-pro-orchestrator-neon",
          eventKey: "id:step:2",
          input: 999999,
          output: 9999,
        })
      ).toBeNull();
    } finally {
      fs.rmSync(brainDir, { recursive: true, force: true });
    }
  });
});
