import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  normalizeProjectKey,
  projectLabelFromCwd,
  scanClaudeUsage,
  scanCodexUsage,
  scanOpenCodeUsage,
} from "./external-usage-scanner.js";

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

describe("external usage scanner helpers", () => {
  it("normalizes project keys and derives labels for local and remote paths", () => {
    expect(normalizeProjectKey("D:\\Desktop\\Agent\\haoAgent\\")).toBe("d:/desktop/agent/haoagent");
    expect(normalizeProjectKey("/Users/dev/project/")).toBe("/users/dev/project");
    expect(normalizeProjectKey("ssh://user@host/srv/app/")).toBe("ssh://user@host/srv/app");
    expect(normalizeProjectKey("")).toBe("");

    expect(projectLabelFromCwd("D:\\Desktop\\Agent\\haoAgent\\")).toBe("haoAgent");
    expect(projectLabelFromCwd("/home/user/my-repo")).toBe("my-repo");
    expect(projectLabelFromCwd("ssh://user@host/srv/app")).toBe("ssh://user@host/srv/app");
    expect(projectLabelFromCwd("dev@box:/var/www/site")).toBe("dev@box:/var/www/site");
  });
});

describe("Claude usage scanner", () => {
  it("keeps final measurement for duplicate requestRef blocks, respects env override, skips excluded sessions, and caches by fingerprint", async () => {
    const claudeHome = makeTmpDir("hao-ext-claude-");
    const cacheDir = makeTmpDir("hao-ext-cache-");
    const projDir = path.join(claudeHome, "projects", "D--work-app");
    fs.mkdirSync(projDir, { recursive: true });

    const s1 = "11111111-1111-4111-8111-111111111111";
    const s2 = "22222222-2222-4222-8222-222222222222";
    const file1 = path.join(projDir, `${s1}.jsonl`);
    const file2 = path.join(projDir, `${s2}.jsonl`);

    fs.writeFileSync(
      file1,
      [
        JSON.stringify({
          type: "assistant",
          sessionId: s1,
          requestRef: "req-1",
          cwd: "D:\\work\\app",
          timestamp: "2026-12-01T10:00:00Z",
          message: {
            id: "msg-1",
            model: "claude-sonnet-4-5",
            usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 20 },
          },
        }),
        // Same requestRef with final cumulative output -> must overwrite the first one
        JSON.stringify({
          type: "assistant",
          sessionId: s1,
          requestRef: "req-1",
          cwd: "D:\\work\\app",
          timestamp: "2026-12-01T10:00:02Z",
          message: {
            id: "msg-1",
            model: "claude-sonnet-4-5",
            usage: { input_tokens: 100, output_tokens: 55, cache_read_input_tokens: 20 },
          },
        }),
        // Sidechain and synthetic entries must be ignored
        JSON.stringify({
          type: "assistant",
          sessionId: s1,
          isSidechain: true,
          timestamp: "2026-12-01T10:00:03Z",
          message: { id: "msg-side", model: "claude-sonnet-4-5", usage: { input_tokens: 999, output_tokens: 999 } },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: s1,
          timestamp: "2026-12-01T10:00:04Z",
          message: { id: "msg-syn", model: "<synthetic>", usage: { input_tokens: 50, output_tokens: 50 } },
        }),
        "{truncated line",
      ].join("\n") + "\n",
      "utf8"
    );

    fs.writeFileSync(
      file2,
      JSON.stringify({
        type: "assistant",
        sessionId: s2,
        cwd: "D:\\work\\other",
        timestamp: "2026-12-01T11:00:00Z",
        message: {
          id: "msg-2",
          model: "claude-opus-4-5",
          usage: { input_tokens: 200, output_tokens: 40 },
        },
      }) + "\n",
      "utf8"
    );

    const env = { CLAUDE_CONFIG_DIR: claudeHome };
    const first = await scanClaudeUsage({
      env,
      cacheDir,
      excludedSessionIds: new Set([s2]),
    });
    expect(first.failed).toBe(0);
    expect(first.reused).toBe(0);
    expect(first.sessions).toBe(1);
    expect(first.records).toHaveLength(1);
    expect(first.records[0]).toMatchObject({
      source: "claude",
      sessionId: s1,
      projectKey: "d:/work/app",
      model: "claude-sonnet-4-5",
      input: 120,
      output: 55,
      cached: 20,
      eventKey: "req-1",
    });

    // Second scan reuses disk fingerprint cache
    const second = await scanClaudeUsage({ env, cacheDir });
    expect(second.reused).toBe(2);
    expect(second.records).toHaveLength(2);
  });

  it("handles missing directories gracefully", async () => {
    const missing = path.join(makeTmpDir("hao-ext-empty-"), "does-not-exist");
    const res = await scanClaudeUsage({ env: { CLAUDE_CONFIG_DIR: missing } });
    expect(res.records).toEqual([]);
    expect(res.files).toBe(0);
    expect(res.failed).toBe(0);
  });
});

describe("Codex usage scanner", () => {
  it("computes cumulative total_token_usage deltas and skips non-monotonic resets", async () => {
    const codexHome = makeTmpDir("hao-ext-codex-");
    const dayDir = path.join(codexHome, "sessions", "2026", "12", "10");
    fs.mkdirSync(dayDir, { recursive: true });
    const sid = "33333333-3333-4333-8333-333333333333";
    const file = path.join(dayDir, `rollout-2026-12-10-${sid}.jsonl`);

    fs.writeFileSync(
      file,
      [
        JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: "/repo/demo" } }),
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.3-codex" } }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-10T09:00:00Z",
          payload: {
            type: "token_count",
            info: { total_token_usage: { input_tokens: 1000, output_tokens: 100, cached_input_tokens: 400 } },
          },
        }),
        // Cumulative update
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-10T09:01:00Z",
          payload: {
            type: "token_count",
            info: { total_token_usage: { input_tokens: 1800, output_tokens: 250, cached_input_tokens: 700 } },
          },
        }),
        // Duplicate unchanged total -> skipped
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-10T09:01:30Z",
          payload: {
            type: "token_count",
            info: { total_token_usage: { input_tokens: 1800, output_tokens: 250, cached_input_tokens: 700 } },
          },
        }),
        // Regression / lower counter -> skipped
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-10T09:02:00Z",
          payload: {
            type: "token_count",
            info: { total_token_usage: { input_tokens: 500, output_tokens: 50, cached_input_tokens: 0 } },
          },
        }),
      ].join("\n") + "\n",
      "utf8"
    );

    const res = await scanCodexUsage({ env: { CODEX_HOME: codexHome } });
    expect(res.failed).toBe(0);
    expect(res.sessions).toBe(1);
    expect(res.records).toHaveLength(2);
    expect(res.records[0]).toMatchObject({
      source: "codex",
      sessionId: sid,
      projectKey: "/repo/demo",
      model: "gpt-5.3-codex",
      input: 1000,
      output: 100,
      cached: 400,
      eventKey: "1000:100",
    });
    expect(res.records[1]).toMatchObject({
      input: 800,
      output: 150,
      cached: 300,
      eventKey: "1800:250",
    });
  });
});

describe("OpenCode usage scanner", () => {
  it("reads v2 session_message and v1 legacy message without double-counting and respects excluded sessions", async () => {
    const xdgData = makeTmpDir("hao-ext-oc-");
    const ocDir = path.join(xdgData, "opencode");
    fs.mkdirSync(ocDir, { recursive: true });
    const dbPath = path.join(ocDir, "opencode.db");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT);
        CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      `);
      db.prepare("INSERT INTO session VALUES (?, ?)").run("oc-v2", "D:\\proj\\v2");
      db.prepare("INSERT INTO session VALUES (?, ?)").run("oc-v1", "D:\\proj\\v1");
      db.prepare("INSERT INTO session VALUES (?, ?)").run("oc-excl", "D:\\proj\\excl");

      const t = Date.parse("2026-12-12T08:00:00Z");
      db.prepare("INSERT INTO session_message VALUES (?, ?, 'assistant', ?, ?)").run(
        "m-v2-1",
        "oc-v2",
        t,
        JSON.stringify({
          model: { providerID: "deepseek", id: "deepseek-chat" },
          tokens: { input: 300, output: 80, reasoning: 20, cache: { read: 100 } },
        })
      );
      // Same session present in legacy table must not be double-counted
      db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run(
        "m-v2-legacy",
        "oc-v2",
        t,
        JSON.stringify({
          role: "assistant",
          providerID: "deepseek",
          modelID: "deepseek-chat",
          tokens: { input: 300, output: 80 },
        })
      );
      db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run(
        "m-v1-1",
        "oc-v1",
        t,
        JSON.stringify({
          role: "assistant",
          providerID: "openai",
          modelID: "gpt-5",
          tokens: { input: 500, output: 120 },
        })
      );
      db.prepare("INSERT INTO session_message VALUES (?, ?, 'assistant', ?, ?)").run(
        "m-excl-1",
        "oc-excl",
        t,
        JSON.stringify({
          model: { providerID: "openai", id: "gpt-5" },
          tokens: { input: 999, output: 999 },
        })
      );
      // Malformed null/zero timestamp rows must be skipped instead of mapped to 1970-01-01
      db.prepare("INSERT INTO session_message VALUES (?, ?, 'assistant', ?, ?)").run(
        "m-epoch-0",
        "oc-v2",
        0,
        JSON.stringify({
          model: { providerID: "openai", id: "gpt-5" },
          tokens: { input: 123, output: 45 },
        })
      );
      db.prepare("INSERT INTO session_message VALUES (?, ?, 'assistant', NULL, ?)").run(
        "m-epoch-null",
        "oc-v2",
        JSON.stringify({
          model: { providerID: "openai", id: "gpt-5" },
          tokens: { input: 123, output: 45 },
        })
      );
    } finally {
      db.close();
    }

    const res = await scanOpenCodeUsage({
      env: { XDG_DATA_HOME: xdgData },
      excludedSessionIds: new Set(["oc-excl"]),
    });
    expect(res.failed).toBe(0);
    expect(res.sessions).toBe(2);
    expect(res.records).toHaveLength(2);
    expect(res.records.find((r) => r.sessionId === "oc-v2")).toMatchObject({
      source: "opencode",
      projectKey: "d:/proj/v2",
      model: "deepseek/deepseek-chat",
      input: 400,
      output: 100, // 80 + 20 reasoning
      cached: 100,
    });
    expect(res.records.find((r) => r.sessionId === "oc-v1")).toMatchObject({
      source: "opencode",
      projectKey: "d:/proj/v1",
      model: "openai/gpt-5",
      input: 500,
      output: 120,
    });
  });
});
