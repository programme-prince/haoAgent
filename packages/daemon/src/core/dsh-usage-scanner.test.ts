import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  dshBucketTotal,
  dshDayKeyOf,
  foldDshSessionBuffer,
  foldDshSessionText,
  mergeDshLedgerAndFold,
  scanDshUsage,
} from "./dsh-usage-scanner.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("dsh fold algorithm", () => {
  it("deduplicates attempt+message, clears last on retry-started, and skips seq regressions", () => {
    const t = Date.parse("2026-11-10T10:00:00+08:00");
    const day = dshDayKeyOf(t)!;
    const lines = [
      JSON.stringify({ type: "session", id: "sess-1" }),
      // Turn 1 step 1: attempt reports partial usage first
      JSON.stringify({
        seq: 1,
        type: "assistant/attempt",
        time: t,
        data: {
          turn: 1,
          step: 1,
          message: { source: { provider: "deepseek-official", model: "deepseek-flash" } },
          stream: [
            { type: "chunk", chunk: { type: "usage", usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 20 } } },
            { type: "chunk", chunk: { type: "usage", usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 40 } } },
          ],
        },
      }),
      // Turn 1 step 1: final message replaces attempt (subtract old, add new -> net 1 call)
      JSON.stringify({
        seq: 2,
        type: "assistant/message",
        time: t + 1000,
        data: {
          turn: 1,
          step: 1,
          message: { source: { provider: "deepseek-official", model: "deepseek-flash" } },
          stream: [
            { type: "chunk", chunk: { type: "usage", usage: { inputTokens: 150, outputTokens: 50, cacheReadTokens: 50 } } },
          ],
        },
      }),
      // Regressed seq row must be skipped completely
      JSON.stringify({
        seq: 1,
        type: "assistant/message",
        time: t + 2000,
        data: {
          turn: 9,
          step: 9,
          message: { source: { provider: "deepseek-official", model: "deepseek-flash" } },
          usage: { inputTokens: 9999, outputTokens: 9999 },
        },
      }),
      // Turn 2 step 1: initial attempt, then retry-started clears `last`, then final message counts separately
      JSON.stringify({
        seq: 3,
        type: "assistant/attempt",
        time: t + 3000,
        data: {
          turn: 2,
          step: 1,
          message: { source: { provider: "deepseek-official", model: "deepseek-flash" } },
          stream: [
            { type: "chunk", chunk: { type: "usage", usage: { inputTokens: 200, outputTokens: 20 } } },
          ],
        },
      }),
      JSON.stringify({
        seq: 4,
        type: "llm/retry-started",
        time: t + 3500,
        data: { turn: 2, step: 1 },
      }),
      JSON.stringify({
        seq: 5,
        type: "assistant/message",
        time: t + 4000,
        data: {
          turn: 2,
          step: 1,
          message: { source: { provider: "deepseek-official", model: "deepseek-flash" } },
          usage: { inputTokens: 250, outputTokens: 40, cacheReadTokens: 10 },
        },
      }),
      "{broken trailing json",
    ];

    const res = foldDshSessionText(lines.join("\n"));
    expect(res.sessionId).toBe("sess-1");
    const entry = res.days.get(day)!;
    // Call 1 (turn 1 replaced): in 150, out 50, cacheRead 50
    // Call 2 (turn 2 attempt kept due to retry): in 200, out 20, cacheRead 0
    // Call 3 (turn 2 final message): in 250, out 40, cacheRead 10
    expect(entry.bucket.calls).toBe(3);
    expect(entry.bucket.inputTokens).toBe(600);
    expect(entry.bucket.outputTokens).toBe(110);
    expect(entry.bucket.cacheReadTokens).toBe(60);
    expect(dshBucketTotal(entry.bucket)).toBe(770);
  });

  it("decodes multi-frame zstd buffers, skips skippable frames, and tolerates torn trailing frames", () => {
    const t = Date.parse("2026-11-11T10:00:00+08:00");
    const day = dshDayKeyOf(t)!;
    const frame1 = zstdCompressSync(Buffer.from(JSON.stringify({ type: "session", id: "zstd-1" }) + "\n", "utf8"));
    // Skippable frame magic 0x184D2A50 + uint32 length 4 + 4 payload bytes
    const skippable = Buffer.alloc(12);
    skippable.writeUInt32LE(0x184d2a50, 0);
    skippable.writeUInt32LE(4, 4);
    skippable.write("test", 8, "ascii");
    const frame2 = zstdCompressSync(
      Buffer.from(
        JSON.stringify({
          seq: 1,
          type: "assistant/message",
          time: t,
          data: {
            turn: 1,
            step: 1,
            message: { source: { provider: "deepseek-official", model: "deepseek-flash" } },
            usage: { inputTokens: 300, outputTokens: 70, cacheReadTokens: 130 },
          },
        }) + "\n",
        "utf8"
      )
    );
    const fullGood = Buffer.concat([frame1, skippable, frame2]);
    const clean = foldDshSessionBuffer(fullGood);
    expect(clean.torn).toBe(false);
    expect(clean.frames).toBe(2);
    expect(clean.sessionId).toBe("zstd-1");
    expect(dshBucketTotal(clean.days.get(day)!.bucket)).toBe(500);

    // Append truncated third zstd frame -> decoded data from frames 1+2 preserved, torn=true
    const frame3 = zstdCompressSync(
      Buffer.from(JSON.stringify({ seq: 2, type: "assistant/message", time: t, data: { usage: { inputTokens: 99, outputTokens: 99 } } }) + "\n")
    );
    const tornBuf = Buffer.concat([fullGood, frame3.subarray(0, Math.floor(frame3.length / 2))]);
    const torn = foldDshSessionBuffer(tornBuf);
    expect(torn.torn).toBe(true);
    expect(dshBucketTotal(torn.days.get(day)!.bucket)).toBe(500);

    // Append genuinely corrupt zstd frame bytes -> frames stays 2, torn=true, data preserved
    const corruptBuf = Buffer.concat([fullGood, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00])]);
    const corrupt = foldDshSessionBuffer(corruptBuf);
    expect(corrupt.torn).toBe(true);
    expect(corrupt.frames).toBe(2);
    expect(dshBucketTotal(corrupt.days.get(day)!.bucket)).toBe(500);
  });

  it("merges ledger and fold by taking the larger day total (never summing) with ledger cost fallback", () => {
    const tDay1 = Date.parse("2026-11-01T12:00:00Z");
    const tDay2 = Date.parse("2026-11-02T12:00:00Z");
    const day1 = dshDayKeyOf(tDay1)!;
    const day2 = dshDayKeyOf(tDay2)!;

    const folded = foldDshSessionText(
      [
        JSON.stringify({
          seq: 1,
          type: "assistant/message",
          time: tDay1,
          data: {
            turn: 1,
            step: 1,
            message: { source: { provider: "deepseek-official", model: "deepseek-flash" } },
            usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 400 },
          },
        }),
        JSON.stringify({
          seq: 2,
          type: "assistant/message",
          time: tDay2,
          data: {
            turn: 2,
            step: 1,
            message: { source: { provider: "deepseek-official", model: "deepseek-flash" } },
            usage: { inputTokens: 100, outputTokens: 10 },
          },
        }),
      ].join("\n")
    ).days;

    const ledger = {
      days: {
        // Day 1: fold (1000) > ledger (400) -> use fold, keep ledger cost 0.42
        [day1]: {
          "deepseek-official": {
            "deepseek-flash": { inputTokens: 300, outputTokens: 100, calls: 1, cost: 0.42 },
          },
        },
        // Day 2: ledger (900) > fold (110) -> use ledger, keep ledger cost 0.99
        [day2]: {
          "deepseek-official": {
            "deepseek-flash": { inputTokens: 700, outputTokens: 200, reasoningTokens: 50, calls: 2, cost: 0.99 },
          },
        },
      },
    };

    const merged = mergeDshLedgerAndFold(ledger, folded);
    expect(merged.days).toBe(2);
    expect(merged.foldDaysUsed).toBe(1);
    expect(merged.ledgerDaysUsed).toBe(1);
    // 1000 + 900 = 1900 (NOT 1000+400+900+110, and excludes reasoningTokens 50)
    expect(merged.totalTokens).toBe(1900);

    const r1 = merged.records.find((r) => r.day === day1)!;
    expect(r1).toMatchObject({
      source: "dsh",
      sessionId: "dsh:daily",
      input: 900, // 500 + 400 cacheRead
      output: 100,
      cached: 400,
      reportedCostUsd: 0.42,
      meta: "fold",
    });

    const r2 = merged.records.find((r) => r.day === day2)!;
    expect(r2).toMatchObject({
      source: "dsh",
      sessionId: "dsh:daily",
      input: 700,
      output: 200,
      cached: 0,
      reportedCostUsd: 0.99,
      meta: "ledger",
    });
  });

  it("picks highest session version, uses atomic fold cache, recovers from corrupt cache, and excludes runtime_sessions", async () => {
    const dshHome = makeTmpDir("hao-dsh-home-");
    const cacheDir = makeTmpDir("hao-dsh-cache-");
    const cachePath = path.join(cacheDir, "dsh-fold.json");
    const s1Dir = path.join(dshHome, "sessions", "proj-a", "sess-keep");
    const s2Dir = path.join(dshHome, "sessions", "proj-a", "sess-skip");
    fs.mkdirSync(s1Dir, { recursive: true });
    fs.mkdirSync(s2Dir, { recursive: true });

    const t = Date.parse("2026-11-15T10:00:00+08:00");
    // Older v1 (must be ignored in favor of v2.zstd)
    fs.writeFileSync(
      path.join(s1Dir, "session.v1.jsonl"),
      JSON.stringify({
        seq: 1,
        type: "assistant/message",
        time: t,
        data: {
          turn: 1,
          step: 1,
          message: { source: { provider: "deepseek-official", model: "deepseek-flash" } },
          usage: { inputTokens: 111, outputTokens: 11 },
        },
      }) + "\n"
    );
    // Newer v2.zstd
    fs.writeFileSync(
      path.join(s1Dir, "session.v2.jsonl.zstd"),
      zstdCompressSync(
        Buffer.from(
          JSON.stringify({
            seq: 1,
            type: "assistant/message",
            time: t,
            data: {
              turn: 1,
              step: 1,
              message: { source: { provider: "deepseek-official", model: "deepseek-flash" } },
              usage: { inputTokens: 400, outputTokens: 80, cacheReadTokens: 20 },
            },
          }) + "\n",
          "utf8"
        )
      )
    );
    fs.writeFileSync(
      path.join(s2Dir, "session.jsonl"),
      JSON.stringify({
        seq: 1,
        type: "assistant/message",
        time: t,
        data: {
          turn: 1,
          step: 1,
          message: { source: { provider: "deepseek-official", model: "deepseek-flash" } },
          usage: { inputTokens: 900, outputTokens: 100 },
        },
      }) + "\n"
    );

    // Seed corrupt cache file -> must recover cleanly
    fs.writeFileSync(cachePath, "{corrupt json", "utf8");

    const first = await scanDshUsage({
      env: { DSH_HOME: dshHome },
      cachePath,
      excludedSessionIds: new Set(["sess-skip"]),
    });
    expect(first.failed).toBe(0);
    expect(first.stats.files).toBe(2);
    expect(first.stats.folded).toBe(2);
    expect(first.stats.sessions).toBe(1);
    expect(first.stats.totalTokens).toBe(500);

    // Second scan reuses cache
    const second = await scanDshUsage({
      env: { DSH_HOME: dshHome },
      cachePath,
      excludedSessionIds: new Set(["sess-skip"]),
    });
    expect(second.stats.reused).toBe(2);
    expect(second.stats.folded).toBe(0);
    expect(second.stats.totalTokens).toBe(500);
  });

  it("preserves model-less residual tokens on mixed days so emitted records equal totalTokens", () => {
    const t = Date.parse("2026-11-20T10:00:00+08:00");
    const day = dshDayKeyOf(t)!;
    const folded = foldDshSessionText(
      [
        JSON.stringify({
          seq: 0,
          type: "session",
          id: "mixed-1",
        }),
        JSON.stringify({
          seq: 1,
          type: "assistant/message",
          time: t,
          data: {
            turn: 1,
            step: 1,
            message: { source: { provider: "deepseek-official", model: "deepseek-flash" } },
            usage: { inputTokens: 400, outputTokens: 100 },
          },
        }),
        // Missing route/model -> counted in day bucket, omitted from chosen.models
        JSON.stringify({
          seq: 2,
          type: "assistant/message",
          time: t + 1000,
          data: {
            turn: 2,
            step: 1,
            usage: { inputTokens: 200, outputTokens: 50 },
          },
        }),
      ].join("\n")
    ).days;

    const merged = mergeDshLedgerAndFold(null, folded);
    expect(merged.totalTokens).toBe(750);
    expect(merged.totalCalls).toBe(2);
    const emittedSum = merged.records.reduce((s, r) => s + r.input + r.output, 0);
    expect(emittedSum).toBe(750);
    const residual = merged.records.find((r) => r.eventKey === `${day}:unknown`);
    expect(residual).toMatchObject({ input: 200, output: 50, meta: "fold" });
  });
});
