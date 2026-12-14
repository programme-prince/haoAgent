import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readCodexContext } from "./codex-context.js";

describe("readCodexContext", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function createRollout(sessionId: string, createdIso: string, lines: unknown[]): { home: string; file: string } {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-codex-ctx-"));
    dirs.push(home);
    const date = createdIso.slice(0, 10).split("-");
    const dir = path.join(home, "sessions", ...date);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `rollout-2026-12-14T10-33-26-${sessionId}.jsonl`);
    fs.writeFileSync(
      file,
      lines.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
      "utf-8"
    );
    return { home, file };
  }

  it("reads live last_token_usage and model_context_window while ignoring null-info rate limit entries", async () => {
    const sid = "01a27265-d68e-7f10-ba45-d16b8d766dbf";
    const createdAt = "2026-12-14T02:33:26.000Z";
    const { home } = createRollout(sid, createdAt, [
      { type: "session_meta", payload: { id: sid } },
      {
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 205326, cached_input_tokens: 195200, output_tokens: 930, total_tokens: 206256 },
            model_context_window: 285000,
          },
        },
      },
      {
        type: "event_msg",
        payload: { type: "token_count", info: null },
      },
    ]);

    const usage = await readCodexContext(sid, createdAt, home);
    expect(usage).toEqual({
      tokens: 206256,
      window: 285000,
      lastCompaction: null,
    });
  });

  it("tracks compaction and incremental appends including post-compaction total_tokens-only entries", async () => {
    const sid = "01a25efd-78d7-7182-8f95-0493304eaa37";
    const createdAt = "2026-12-10T08:06:39.000Z";
    const { home, file } = createRollout(sid, createdAt, [
      { type: "session_meta", payload: { id: sid } },
      {
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 261168, output_tokens: 1014, total_tokens: 262182 },
            model_context_window: 380000,
          },
        },
      },
    ]);

    const before = await readCodexContext(sid, createdAt, home);
    expect(before).toEqual({
      tokens: 262182,
      window: 380000,
      lastCompaction: null,
    });

    // Append compaction + post-compaction token_count (input=0, output=0, total_tokens=19334)
    fs.appendFileSync(
      file,
      [
        JSON.stringify({ type: "compacted", payload: { message: "summary" } }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 0, output_tokens: 0, total_tokens: 19334 },
              model_context_window: 380000,
            },
          },
        }),
      ].join("\n") + "\n",
      "utf-8"
    );

    const after = await readCodexContext(sid, createdAt, home);
    expect(after).toEqual({
      tokens: 19334,
      window: 380000,
      lastCompaction: { automatic: true, tokens: 19334 },
    });

    // Append next turn token_count; lastCompaction should preserve post-compaction count
    fs.appendFileSync(
      file,
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 24000, output_tokens: 500, total_tokens: 24500 },
            model_context_window: 380000,
          },
        },
      }) + "\n",
      "utf-8"
    );

    const next = await readCodexContext(sid, createdAt, home);
    expect(next).toEqual({
      tokens: 24500,
      window: 380000,
      lastCompaction: { automatic: true, tokens: 19334 },
    });
  });

  it("rejects non-UUID session IDs", async () => {
    expect(await readCodexContext("../escape", "2026-12-14T00:00:00.000Z")).toBeNull();
  });
});
