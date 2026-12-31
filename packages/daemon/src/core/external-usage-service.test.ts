import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDaemonDatabase } from "../db/schema.js";
import { startDaemonServer } from "../server.js";
import {
  buildProjectAttributor,
  ExternalUsageService,
  loadExcludedSessionIdsBySource,
  persistExternalSourceRecords,
  queryExternalUsageDetails,
  queryExternalUsageRows,
} from "./external-usage-service.js";
import { ModelPricingService } from "./model-pricing.js";
import { getTokenMilestones } from "./usage-milestones.js";
import { scanClaudeUsage } from "./external-usage-scanner.js";

vi.mock("./external-usage-scanner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./external-usage-scanner.js")>();
  return {
    ...actual,
    scanClaudeUsage: vi.fn(actual.scanClaudeUsage),
  };
});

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

describe("ExternalUsageService & project attribution", () => {
  it("matches exact project root, longest parent prefix for worktrees, cwd basename, and verbatim remote paths", () => {
    const db = openDaemonDatabase(":memory:");
    try {
      db.prepare("INSERT INTO projects (id, name, root) VALUES (?, ?, ?)").run(
        "p1",
        "haoAgent",
        "D:\\Desktop\\Agent\\haoAgent"
      );
      db.prepare("INSERT INTO projects (id, name, root) VALUES (?, ?, ?)").run(
        "p2",
        "InnerPkg",
        "D:\\Desktop\\Agent\\haoAgent\\packages\\daemon"
      );
      const attr = buildProjectAttributor(db);

      expect(attr("D:\\Desktop\\Agent\\haoAgent")).toEqual({
        key: "d:/desktop/agent/haoagent",
        name: "haoAgent",
      });
      // Worktree / subdirectory inside project
      expect(attr("d:/desktop/agent/haoagent/.haoagent/worktrees/feat")).toEqual({
        key: "d:/desktop/agent/haoagent",
        name: "haoAgent",
      });
      // Longest prefix wins
      expect(attr("D:\\Desktop\\Agent\\haoAgent\\packages\\daemon\\src")).toEqual({
        key: "d:/desktop/agent/haoagent/packages/daemon",
        name: "InnerPkg",
      });
      // Unmatched local cwd -> Orca-style basename
      expect(attr("/Users/dev/standalone-app")).toEqual({
        key: "/users/dev/standalone-app",
        name: "standalone-app",
      });
      // Remote encoded path -> verbatim display
      expect(attr("ssh://dev@server/opt/repo")).toEqual({
        key: "ssh://dev@server/opt/repo",
        name: "ssh://dev@server/opt/repo",
      });
    } finally {
      db.close();
    }
  });

  it("runs single-flight scans across claude/codex/opencode/dsh/antigravity and excludes runtime_sessions", async () => {
    const tmp = makeTmpDir("hao-ext-svc-");
    const claudeHome = path.join(tmp, "claude");
    const codexHome = path.join(tmp, "codex");
    const xdgData = path.join(tmp, "xdg");
    const dshHome = path.join(tmp, "dsh");
    const agyAppDir = path.join(tmp, "agy-app");
    const agyCliDir = path.join(tmp, "agy-cli");
    const dataDir = path.join(tmp, "data");

    const claudeProj = path.join(claudeHome, "projects", "p");
    fs.mkdirSync(claudeProj, { recursive: true });
    fs.writeFileSync(
      path.join(claudeProj, "ext-1.jsonl"),
      JSON.stringify({
        type: "assistant",
        sessionId: "ext-1",
        cwd: "/work/alpha",
        timestamp: "2026-12-01T10:00:00Z",
        message: { id: "m1", model: "claude-sonnet-4-5", usage: { input_tokens: 100, output_tokens: 50 } },
      }) + "\n"
    );
    fs.writeFileSync(
      path.join(claudeProj, "owned-1.jsonl"),
      JSON.stringify({
        type: "assistant",
        sessionId: "owned-1",
        cwd: "/work/alpha",
        timestamp: "2026-12-01T10:01:00Z",
        message: { id: "m2", model: "claude-sonnet-4-5", usage: { input_tokens: 999, output_tokens: 999 } },
      }) + "\n"
    );

    const dshSess = path.join(dshHome, "sessions", "proj", "dsh-ext-1");
    fs.mkdirSync(dshSess, { recursive: true });
    fs.writeFileSync(
      path.join(dshSess, "session.jsonl"),
      JSON.stringify({
        seq: 1,
        type: "assistant/message",
        time: Date.parse("2026-12-01T12:00:00Z"),
        data: {
          turn: 1,
          step: 1,
          message: { source: { provider: "deepseek-official", model: "deepseek-flash" } },
          usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 300 },
        },
      }) + "\n"
    );

    const db = openDaemonDatabase(":memory:");
    try {
      db.prepare("INSERT INTO bots (id, name, role, persona_path, memory_path, runtime_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
        "b1", "Bot", "", "", "", "claude-sdk", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z"
      );
      db.prepare("INSERT INTO channels (id, name, type, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
        "ch1", "Chan", "dm", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z"
      );
      db.prepare(
        "INSERT INTO runtime_sessions (id, bot_id, channel_id, runtime_type, external_session_id, cwd, last_active_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).run("rs1", "b1", "ch1", "claude-sdk", "owned-1", "/work/alpha", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z");

      const encodeVarint = (v: number): Buffer => {
        const out: number[] = [];
        let n = v >>> 0;
        do {
          let b = n & 0x7f;
          n >>>= 7;
          if (n) b |= 0x80;
          out.push(b);
        } while (n);
        return Buffer.from(out);
      };
      const fVarint = (num: number, v: number) => Buffer.concat([encodeVarint(num << 3), encodeVarint(v)]);
      const fBytes = (num: number, v: string | Buffer) => {
        const b = typeof v === "string" ? Buffer.from(v, "utf8") : v;
        return Buffer.concat([encodeVarint((num << 3) | 2), encodeVarint(b.length), b]);
      };
      const agyConvDir = path.join(agyAppDir, "conversations");
      fs.mkdirSync(agyConvDir, { recursive: true });
      const agyDb = new DatabaseSync(path.join(agyConvDir, "agy-ext-1.db"));
      try {
        agyDb.exec(
          "CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);"
        );
        const chat = Buffer.concat([
          fVarint(3, 1532),
          fBytes(4, Buffer.concat([fVarint(2, 400), fVarint(3, 100), fVarint(5, 200)])),
          fBytes(20, Buffer.concat([fBytes(1, "request_id"), fBytes(2, "agy-req-1")])),
          fBytes(21, "Gemini 4 Neon (High)"),
        ]);
        agyDb.prepare("INSERT INTO gen_metadata(idx, data) VALUES (0, ?)").run(
          Buffer.concat([fBytes(1, chat), fVarint(2, 1), fBytes(4, "exec-1")])
        );
        const sec = Math.floor(Date.parse("2026-12-01T14:00:00Z") / 1000);
        agyDb.prepare("INSERT INTO steps(idx, step_type, status, metadata) VALUES (1, 15, 3, ?)").run(
          fBytes(1, fVarint(1, sec))
        );
      } finally {
        agyDb.close();
      }

      const service = new ExternalUsageService({
        db,
        dataDir,
        home: tmp,
        env: {
          CLAUDE_CONFIG_DIR: claudeHome,
          CODEX_HOME: codexHome,
          XDG_DATA_HOME: xdgData,
          DSH_HOME: dshHome,
          ANTIGRAVITY_APP_DATA_DIR: agyAppDir,
          ANTIGRAVITY_CLI_DATA_DIR: agyCliDir,
        },
        dshOptions: { dshHome },
        antigravityOptions: { appDirs: [agyAppDir], cliDirs: [agyCliDir] },
      });

      // Concurrent calls share the same single-flight Promise
      const p1 = service.scanNow();
      const p2 = service.scanNow();
      expect(p1).toBe(p2);
      const status = await p1;
      expect(status.scanning).toBe(false);
      expect(status.sources.claude.records).toBe(1);
      expect(status.sources.dsh.records).toBe(1);
      expect(status.sources.antigravity.records).toBe(1);

      const pricing = new ModelPricingService({ disableNetworkSync: true, opencodeCatalogPath: "" });
      const attr = buildProjectAttributor(db);
      const rows = queryExternalUsageRows({ db, from: "", to: "9999", pricingService: pricing, attribute: attr });
      expect(rows).toHaveLength(3);
      expect(rows.find((r) => r.source === "dsh")).toMatchObject({
        input: 1300,
        output: 200,
        cached: 300,
        meta: "fold",
      });
      expect(rows.find((r) => r.source === "antigravity")).toMatchObject({
        input: 600,
        output: 100,
        cached: 200,
        meta: "app",
      });

      const details = queryExternalUsageDetails({
        db,
        from: "",
        to: "9999",
        pricingService: pricing,
        attribute: attr,
      });
      expect(details.total).toBe(3);

      // Milestones include external usage rows (claude ext-1: 150 + dsh: 1500 + agy: 700 = 2350)
      const milestones = getTokenMilestones(db);
      expect(milestones.totalTokens).toBe(2350);
      expect(milestones.platforms.map((p) => [p.runtime, p.label, p.tokens])).toEqual([
        ["dsh", "DeepSeek Harness", 1500],
        ["antigravity", "Antigravity", 700],
        ["claude-sdk", "Claude", 150],
      ]);
    } finally {
      db.close();
    }
  });

  it("scopes excluded session IDs by source across runtime_sessions and external_agent_session_links", () => {
    const db = openDaemonDatabase(":memory:");
    try {
      db.prepare("INSERT INTO bots (id, name, role, persona_path, memory_path, runtime_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
        "b1", "Bot", "", "", "", "claude-sdk", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z"
      );
      db.prepare("INSERT INTO channels (id, name, type, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
        "ch1", "Chan", "dm", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z"
      );
      db.prepare(
        "INSERT INTO runtime_sessions (id, bot_id, channel_id, runtime_type, external_session_id, cwd, last_active_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).run("rs1", "b1", "ch1", "claude-sdk", "shared-id", "/work", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z");
      db.prepare(
        "INSERT INTO external_agent_session_links (external_session_id, channel_id, provider_session_id, runtime_type, storage_home, canonical_cwd, linked_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).run("ext-link-1", "ch1", "codex-linked-1", "codex-app", "/codex", "/work", "2026-12-01T00:00:00Z");

      const bySource = loadExcludedSessionIdsBySource(db);
      expect(bySource.get("claude")?.has("shared-id")).toBe(true);
      expect(bySource.get("codex")?.has("shared-id")).toBe(false);
      expect(bySource.get("codex")?.has("codex-linked-1")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("applies over200k tiered pricing to single Claude requests in usage_external", () => {
    const db = openDaemonDatabase(":memory:");
    try {
      const pricing = new ModelPricingService({ disableNetworkSync: true, opencodeCatalogPath: "" });
      pricing.loadCatalogEntries({
        "anthropic/claude-sonnet-4-5": {
          input: 3,
          output: 15,
          over200k: { input: 6, output: 22.5 },
        },
      });
      persistExternalSourceRecords(db, "claude", [
        {
          source: "claude",
          sessionId: "c1",
          cwd: "/work",
          projectKey: "/work",
          model: "claude-sonnet-4-5",
          input: 250_000,
          output: 1_000,
          cached: 0,
          cacheWrite: 0,
          reportedCostUsd: null,
          at: "2026-12-01T10:00:00Z",
          day: null,
          eventKey: "req-250k",
        },
      ]);
      const attr = buildProjectAttributor(db);
      const rows = queryExternalUsageRows({ db, from: "", to: "9999", pricingService: pricing, attribute: attr });
      const details = queryExternalUsageDetails({ db, from: "", to: "9999", pricingService: pricing, attribute: attr });
      // (250k * 6 + 1k * 22.5) / 1M = 1.5225 (NOT base tier 0.765)
      expect(rows[0].costUsd).toBeCloseTo(1.5225, 6);
      expect(details.details[0].costUsd).toBeCloseTo(1.5225, 6);
    } finally {
      db.close();
    }
  });
});

describe("ExternalUsageService retention & upsert semantics", () => {
  function makeClaudeEnv(tmp: string) {
    const claudeHome = path.join(tmp, "claude");
    const codexHome = path.join(tmp, "codex");
    const xdgData = path.join(tmp, "xdg");
    const dshHome = path.join(tmp, "dsh");
    const agyAppDir = path.join(tmp, "agy-app");
    const agyCliDir = path.join(tmp, "agy-cli");
    const dataDir = path.join(tmp, "data");
    const claudeProj = path.join(claudeHome, "projects", "p");
    fs.mkdirSync(claudeProj, { recursive: true });
    const createService = (db: DatabaseSync) =>
      new ExternalUsageService({
        db,
        dataDir,
        home: tmp,
        env: {
          CLAUDE_CONFIG_DIR: claudeHome,
          CODEX_HOME: codexHome,
          XDG_DATA_HOME: xdgData,
          DSH_HOME: dshHome,
          ANTIGRAVITY_APP_DATA_DIR: agyAppDir,
          ANTIGRAVITY_CLI_DATA_DIR: agyCliDir,
        },
        dshOptions: { dshHome },
        antigravityOptions: { appDirs: [agyAppDir], cliDirs: [agyCliDir] },
      });
    return { claudeProj, dataDir, createService };
  }

  function writeClaudeLine(
    dir: string,
    fileName: string,
    opts: { sessionId: string; msgId: string; input: number; output: number; model?: string; cwd?: string }
  ): string {
    const filePath = path.join(dir, fileName);
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        type: "assistant",
        sessionId: opts.sessionId,
        cwd: opts.cwd ?? "/work/alpha",
        timestamp: "2026-12-01T10:00:00Z",
        message: {
          id: opts.msgId,
          model: opts.model ?? "claude-sonnet-4-5",
          usage: { input_tokens: opts.input, output_tokens: opts.output },
        },
      }) + "\n"
    );
    return filePath;
  }

  function readSummary(db: DatabaseSync, source = "claude") {
    return db
      .prepare(
        "SELECT COUNT(*) AS count, COALESCE(SUM(input), 0) AS input, COALESCE(SUM(output), 0) AS output FROM usage_external WHERE source = ?"
      )
      .get(source) as { count: number; input: number; output: number };
  }

  it("retains persisted rows and id after source jsonl files are deleted", async () => {
    const tmp = makeTmpDir("hao-ext-retain-");
    const { claudeProj, createService } = makeClaudeEnv(tmp);
    const file = writeClaudeLine(claudeProj, "s1.jsonl", {
      sessionId: "s1",
      msgId: "m1",
      input: 1200,
      output: 300,
    });
    const db = openDaemonDatabase(":memory:");
    try {
      const first = createService(db);
      const st1 = await first.scanNow();
      expect(st1.sources.claude.records).toBe(1);
      const before = db
        .prepare("SELECT id, input, output FROM usage_external WHERE source = 'claude'")
        .all() as Array<{ id: number; input: number; output: number }>;
      expect(before).toHaveLength(1);
      expect(readSummary(db, "claude")).toEqual({ count: 1, input: 1200, output: 300 });

      fs.rmSync(file);

      const second = createService(db);
      const st2 = await second.scanNow();
      expect(st2.sources.claude.records).toBe(0);
      const after = db
        .prepare("SELECT id, input, output FROM usage_external WHERE source = 'claude'")
        .all() as Array<{ id: number; input: number; output: number }>;
      expect(after).toEqual(before);
      expect(readSummary(db, "claude")).toEqual({ count: 1, input: 1200, output: 300 });
    } finally {
      db.close();
    }
  });

  it("updates matching (source, session_id, event_key) in place without duplicating or drifting id", async () => {
    const tmp = makeTmpDir("hao-ext-upsert-");
    const { claudeProj, createService } = makeClaudeEnv(tmp);
    writeClaudeLine(claudeProj, "s1.jsonl", {
      sessionId: "s1",
      msgId: "m1",
      input: 100,
      output: 20,
    });
    const db = openDaemonDatabase(":memory:");
    try {
      const svc = createService(db);
      await svc.scanNow();
      const first = db
        .prepare("SELECT id, input, output, model, cwd, project_key FROM usage_external WHERE source = 'claude'")
        .all() as Array<{ id: number; input: number; output: number; model: string; cwd: string; project_key: string }>;
      expect(first).toHaveLength(1);

      // Modify same session/message with larger token counts so file size changes and triggers re-parse
      writeClaudeLine(claudeProj, "s1.jsonl", {
        sessionId: "s1",
        msgId: "m1",
        input: 2500,
        output: 400,
        model: "claude-opus-4-5",
        cwd: "/work/beta",
      });
      await svc.scanNow();

      const second = db
        .prepare("SELECT id, input, output, model, cwd, project_key FROM usage_external WHERE source = 'claude'")
        .all() as Array<{ id: number; input: number; output: number; model: string; cwd: string; project_key: string }>;
      expect(second).toHaveLength(1);
      expect(second[0]).toEqual({
        id: first[0].id,
        input: 2500,
        output: 400,
        model: "claude-opus-4-5",
        cwd: "/work/beta",
        project_key: "/work/beta",
      });
    } finally {
      db.close();
    }
  });

  it("removes excluded session rows scoped by source across runtime_sessions and external_agent_session_links", async () => {
    const tmp = makeTmpDir("hao-ext-excl-");
    const { claudeProj, createService } = makeClaudeEnv(tmp);
    writeClaudeLine(claudeProj, "owned-rt.jsonl", {
      sessionId: "owned-rt",
      msgId: "m1",
      input: 100,
      output: 10,
    });
    writeClaudeLine(claudeProj, "owned-link.jsonl", {
      sessionId: "owned-link",
      msgId: "m2",
      input: 200,
      output: 20,
    });
    writeClaudeLine(claudeProj, "keep-claude.jsonl", {
      sessionId: "keep-claude",
      msgId: "m3",
      input: 300,
      output: 30,
    });

    const db = openDaemonDatabase(":memory:");
    try {
      const svc = createService(db);
      // Seed codex row sharing the same session_id as owned-rt
      persistExternalSourceRecords(db, "codex", [
        {
          source: "codex",
          sessionId: "owned-rt",
          cwd: "/work/alpha",
          projectKey: "/work/alpha",
          model: "gpt-5",
          input: 777,
          output: 77,
          cached: 0,
          cacheWrite: 0,
          reportedCostUsd: null,
          at: "2026-12-01T10:00:00Z",
          day: null,
          eventKey: "cx-1",
        },
      ]);

      // First scan ingests all three claude sessions
      await svc.scanNow();
      expect(readSummary(db, "claude").count).toBe(3);
      expect(readSummary(db, "codex").count).toBe(1);

      // Later haoAgent takes over owned-rt (via runtime_sessions) and owned-link (via external_agent_session_links)
      db.prepare("INSERT INTO bots (id, name, role, persona_path, memory_path, runtime_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
        "b1", "Bot", "", "", "", "claude-sdk", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z"
      );
      db.prepare("INSERT INTO channels (id, name, type, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
        "ch1", "Chan", "dm", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z"
      );
      db.prepare(
        "INSERT INTO runtime_sessions (id, bot_id, channel_id, runtime_type, external_session_id, cwd, last_active_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).run("rs1", "b1", "ch1", "claude-sdk", "owned-rt", "/work/alpha", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z");
      db.prepare(
        "INSERT INTO external_agent_session_links (external_session_id, channel_id, provider_session_id, runtime_type, storage_home, canonical_cwd, linked_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).run("ext-1", "ch1", "owned-link", "claude-sdk", "/claude", "/work/alpha", "2026-12-01T00:00:00Z");

      await svc.scanNow();

      const claudeSessions = db
        .prepare("SELECT session_id FROM usage_external WHERE source = 'claude' ORDER BY session_id")
        .all() as Array<{ session_id: string }>;
      expect(claudeSessions.map((r) => r.session_id)).toEqual(["keep-claude"]);
      expect(readSummary(db, "codex")).toEqual({ count: 1, input: 777, output: 77 });
    } finally {
      db.close();
    }
  });

  it("batches excluded session deletion past 500 IDs and strips excluded sessions passed in records", () => {
    const db = openDaemonDatabase(":memory:");
    try {
      const bulkIds = Array.from({ length: 520 }, (_, i) => `bulk-${i}`);
      const makeRec = (source: "claude" | "codex", sessionId: string, eventKey: string, input: number) => ({
        source,
        sessionId,
        cwd: "/work",
        projectKey: "/work",
        model: "claude-sonnet-4-5",
        input,
        output: 1,
        cached: 0,
        cacheWrite: 0,
        reportedCostUsd: null,
        at: "2026-12-01T10:00:00Z",
        day: null,
        eventKey,
      });
      persistExternalSourceRecords(db, "claude", [
        makeRec("claude", "bulk-0", "e0", 10),
        makeRec("claude", "bulk-519", "e519", 20),
        makeRec("claude", "survivor", "es", 30),
      ]);
      persistExternalSourceRecords(db, "codex", [makeRec("codex", "bulk-519", "cx", 99)]);

      persistExternalSourceRecords(
        db,
        "claude",
        [makeRec("claude", "bulk-5", "e5", 50)],
        new Set(bulkIds)
      );

      const claudeSessions = db
        .prepare("SELECT session_id FROM usage_external WHERE source = 'claude' ORDER BY session_id")
        .all() as Array<{ session_id: string }>;
      expect(claudeSessions.map((r) => r.session_id)).toEqual(["survivor"]);
      expect(readSummary(db, "codex")).toEqual({ count: 1, input: 99, output: 1 });
    } finally {
      db.close();
    }
  });

  it("preserves existing rows when a source scanner throws or partially fails", async ({ onTestFinished }) => {
    const tmp = makeTmpDir("hao-ext-fail-");
    const { claudeProj, createService } = makeClaudeEnv(tmp);
    writeClaudeLine(claudeProj, "s1.jsonl", {
      sessionId: "s1",
      msgId: "m1",
      input: 500,
      output: 50,
    });
    const db = openDaemonDatabase(":memory:");
    const mockedScan = vi.mocked(scanClaudeUsage);
    const originalScanClaude = mockedScan.getMockImplementation();
    onTestFinished(() => {
      mockedScan.mockReset();
      if (originalScanClaude) {
        mockedScan.mockImplementation(originalScanClaude);
      }
    });
    try {
      const svc = createService(db);
      await svc.scanNow();
      expect(readSummary(db, "claude")).toEqual({ count: 1, input: 500, output: 50 });

      mockedScan.mockRejectedValueOnce(new Error("claude scan boom"));
      const stErr = await svc.scanNow();
      expect(stErr.sources.claude.failed).toBe(-1);
      expect(stErr.sources.claude.error).toContain("claude scan boom");
      expect(readSummary(db, "claude")).toEqual({ count: 1, input: 500, output: 50 });

      // Partial failure: failed file's existing row stays while succeeded record is upserted
      mockedScan.mockResolvedValueOnce({
        source: "claude",
        records: [
          {
            source: "claude",
            sessionId: "s2",
            cwd: "/work/alpha",
            projectKey: "/work/alpha",
            model: "claude-sonnet-4-5",
            input: 200,
            output: 25,
            cached: 0,
            cacheWrite: 0,
            reportedCostUsd: null,
            at: "2026-12-01T11:00:00Z",
            day: null,
            eventKey: "m2",
          },
        ],
        files: 2,
        sessions: 1,
        reused: 0,
        failed: 1,
        error: "s1.jsonl: corrupt line",
      });
      const stPartial = await svc.scanNow();
      expect(stPartial.sources.claude.failed).toBe(1);
      expect(readSummary(db, "claude")).toEqual({ count: 2, input: 700, output: 75 });
    } finally {
      db.close();
    }
  });

  it("does not clear existing rows on an empty scan", async () => {
    const tmp = makeTmpDir("hao-ext-empty-");
    const { createService } = makeClaudeEnv(tmp);
    const db = openDaemonDatabase(":memory:");
    try {
      persistExternalSourceRecords(db, "claude", [
        {
          source: "claude",
          sessionId: "existing",
          cwd: "/work/alpha",
          projectKey: "/work/alpha",
          model: "claude-sonnet-4-5",
          input: 900,
          output: 100,
          cached: 0,
          cacheWrite: 0,
          reportedCostUsd: null,
          at: "2026-12-01T10:00:00Z",
          day: null,
          eventKey: "e-existing",
        },
      ]);

      const svc = createService(db);
      const st = await svc.scanNow();
      expect(st.error).toBeNull();
      expect(st.sources.claude.records).toBe(0);
      expect(st.sources.claude.failed).toBe(0);
      expect(st.sources.claude.error).toBeUndefined();
      expect(readSummary(db, "claude")).toEqual({ count: 1, input: 900, output: 100 });

      // Explicit empty excluded set must not emit invalid IN () SQL or clear rows
      persistExternalSourceRecords(db, "claude", [], new Set());
      expect(readSummary(db, "claude")).toEqual({ count: 1, input: 900, output: 100 });
    } finally {
      db.close();
    }
  });

  it("updates all mutable columns on conflict and rolls back the entire transaction on batch failure", () => {
    const db = openDaemonDatabase(":memory:");
    try {
      const base = {
        source: "claude" as const,
        sessionId: "s-cols",
        cwd: "/work/a",
        projectKey: "/work/a",
        model: "claude-sonnet-4-5",
        input: 100,
        output: 10,
        cached: 20,
        cacheWrite: 30,
        reportedCostUsd: 0.12,
        at: "2026-12-01T10:00:00Z",
        day: "2026-12-01",
        eventKey: "ek-1",
        meta: "v1",
      };
      persistExternalSourceRecords(db, "claude", [base]);
      const idBefore = (
        db.prepare("SELECT id FROM usage_external WHERE source = 'claude' AND event_key = 'ek-1'").get() as {
          id: number;
        }
      ).id;

      persistExternalSourceRecords(db, "claude", [
        {
          ...base,
          cwd: "/work/b",
          projectKey: "/work/b",
          model: "claude-opus-4-5",
          input: 500,
          output: 50,
          cached: 80,
          cacheWrite: 90,
          reportedCostUsd: 0.99,
          at: "2026-12-02T11:00:00Z",
          day: "2026-12-02",
          meta: undefined,
        },
      ]);

      const updated = db
        .prepare(
          `SELECT id, cwd, project_key, model, input, output, cached, cache_write,
                  reported_cost_usd, at, day, meta
           FROM usage_external WHERE source = 'claude' AND event_key = 'ek-1'`
        )
        .get() as Record<string, unknown>;
      expect(updated).toEqual({
        id: idBefore,
        cwd: "/work/b",
        project_key: "/work/b",
        model: "claude-opus-4-5",
        input: 500,
        output: 50,
        cached: 80,
        cache_write: 90,
        reported_cost_usd: 0.99,
        at: "2026-12-02T11:00:00Z",
        day: "2026-12-02",
        meta: null,
      });

      // Second batch fails NOT NULL constraint on model -> first batch must roll back too
      const badBatch = Array.from({ length: 501 }, (_, i) => ({
        ...base,
        sessionId: `tx-${i}`,
        eventKey: `tx-ek-${i}`,
        model: i === 500 ? (null as unknown as string) : "claude-sonnet-4-5",
      }));
      expect(() => persistExternalSourceRecords(db, "claude", badBatch)).toThrow();
      const txCount = (
        db.prepare("SELECT COUNT(*) AS n FROM usage_external WHERE session_id LIKE 'tx-%'").get() as { n: number }
      ).n;
      expect(txCount).toBe(0);
      expect(readSummary(db, "claude")).toEqual({ count: 1, input: 500, output: 50 });
    } finally {
      db.close();
    }
  });

  it("cleans up a session linked into runtime_sessions while an async scan is in flight", async ({
    onTestFinished,
  }) => {
    const tmp = makeTmpDir("hao-ext-midscan-");
    const { createService } = makeClaudeEnv(tmp);
    const db = openDaemonDatabase(":memory:");
    const mockedScan = vi.mocked(scanClaudeUsage);
    const originalScanClaude = mockedScan.getMockImplementation();
    onTestFinished(() => {
      mockedScan.mockReset();
      if (originalScanClaude) {
        mockedScan.mockImplementation(originalScanClaude);
      }
    });
    try {
      persistExternalSourceRecords(db, "claude", [
        {
          source: "claude",
          sessionId: "mid-takeover",
          cwd: "/work/alpha",
          projectKey: "/work/alpha",
          model: "claude-sonnet-4-5",
          input: 400,
          output: 40,
          cached: 0,
          cacheWrite: 0,
          reportedCostUsd: null,
          at: "2026-12-01T10:00:00Z",
          day: null,
          eventKey: "m-old",
        },
      ]);

      mockedScan.mockImplementationOnce(async () => {
        db.prepare(
          "INSERT INTO bots (id, name, role, persona_path, memory_path, runtime_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
        ).run("b1", "Bot", "", "", "", "claude-sdk", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z");
        db.prepare(
          "INSERT INTO channels (id, name, type, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
        ).run("ch1", "Chan", "dm", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z");
        db.prepare(
          "INSERT INTO runtime_sessions (id, bot_id, channel_id, runtime_type, external_session_id, cwd, last_active_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
        ).run("rs1", "b1", "ch1", "claude-sdk", "mid-takeover", "/work/alpha", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z");
        return {
          source: "claude",
          records: [
            {
              source: "claude",
              sessionId: "mid-takeover",
              cwd: "/work/alpha",
              projectKey: "/work/alpha",
              model: "claude-sonnet-4-5",
              input: 600,
              output: 60,
              cached: 0,
              cacheWrite: 0,
              reportedCostUsd: null,
              at: "2026-12-01T10:05:00Z",
              day: null,
              eventKey: "m-new",
            },
          ],
          files: 1,
          sessions: 1,
          reused: 0,
          failed: 0,
        };
      });

      const svc = createService(db);
      const st = await svc.scanNow();
      expect(st.error).toBeNull();
      expect(readSummary(db, "claude")).toEqual({ count: 0, input: 0, output: 0 });
    } finally {
      db.close();
    }
  });
});

describe("/api/v1/usage scope & facets integration", () => {
  it("supports scope=all|internal|external, source/project filters, and includes external rows in milestones", async ({ onTestFinished }) => {
    // This test seeds scanner output directly. A startup or stale refresh could replace those rows.
    const scan = vi.spyOn(ExternalUsageService.prototype, "scanNow")
      .mockImplementation(function (this: ExternalUsageService) { return Promise.resolve(this.getStatus()); });
    onTestFinished(() => { scan.mockRestore(); });
    const tmp = makeTmpDir("hao-usage-api-");
    const daemon = await startDaemonServer({
      dataDir: tmp,
      dbPath: path.join(tmp, "haoagent.db"),
      port: 0,
      seedDefaults: false,
      watchMemoryFiles: false,
      startAutomationScheduler: false,
      warmupRuntimes: false,
    });
    try {
      const bot = daemon.botRegistry.createBot({
        id: "alpha",
        name: "Alpha",
        role: "",
        persona: "",
        avatar: "",
        runtimeType: "mock",
        runtimeConfig: {},
        workspaceRoot: tmp,
        isMaster: false,
        extraMcpServers: [],
        approvalPolicy: "ask-all",
      });
      const ch = daemon.collabEngine.createChannel({
        name: "Test",
        type: "dm",
        memberBotIds: [bot.id],
        workspaceRoot: "D:\\work\\shared-proj",
      });
      const db = openDaemonDatabase(path.join(tmp, "haoagent.db"));
      try {
        db.prepare("INSERT INTO projects (id, name, root) VALUES (?, ?, ?)").run(
          "proj-1",
          "SharedProj",
          "D:\\work\\shared-proj"
        );
        db.prepare(`INSERT INTO token_usage
          (message_id, event_key, channel_id, bot_id, runtime, model, input, output, cached, cache_write, reported_cost_usd, aggregated, at)
          VALUES ('m1', 'e1', ?, ?, 'claude-sdk', 'claude-sonnet-4-5', 200, 100, 50, 0, NULL, 0, '2026-12-01T10:00:00Z')`
        ).run(ch.id, bot.id);

        persistExternalSourceRecords(db, "dsh", [
          {
            source: "dsh",
            sessionId: "dsh:daily",
            cwd: "",
            projectKey: "",
            model: "deepseek-official/deepseek-flash",
            input: 5000,
            output: 1000,
            cached: 4000,
            cacheWrite: 0,
            reportedCostUsd: null,
            at: "2026-12-01T12:00:00.000Z",
            day: "2026-12-01",
            eventKey: "2026-12-01:deepseek-official::deepseek-flash",
            meta: "fold",
          },
        ]);
        persistExternalSourceRecords(db, "claude", [
          {
            source: "claude",
            sessionId: "ext-claude-1",
            cwd: "D:\\work\\shared-proj",
            projectKey: "d:/work/shared-proj",
            model: "unpriced-custom-model-xyz",
            input: 400,
            output: 100,
            cached: 0,
            cacheWrite: 0,
            reportedCostUsd: null,
            at: "2026-12-01T11:00:00Z",
            day: null,
            eventKey: "r1",
          },
        ]);
      } finally {
        db.close();
      }

      // scope=internal returns only internal token_usage
      const internal = await (await fetch(`${daemon.baseUrl}/api/v1/usage?scope=internal&page=0`)).json();
      expect(internal.total).toBe(1);
      expect(internal.rows).toHaveLength(1);
      expect(internal.rows[0].source).toBe("haoagent");
      expect(internal.sessionCounts).toEqual({ internal: 1, external: 0, sources: 1 });

      // scope=external returns only usage_external rows
      const external = await (await fetch(`${daemon.baseUrl}/api/v1/usage?scope=external&page=0`)).json();
      expect(external.total).toBe(2);
      expect(external.facets.sources).toEqual(["dsh", "claude"]);
      expect(external.sessionCounts).toEqual({
        internal: 0,
        external: 1,
        sources: 2,
        hasDailyAggregates: true,
      });
      const unpriced = external.details.find((d: { model: string }) => d.model === "unpriced-custom-model-xyz");
      expect(unpriced.costUsd).toBeNull();
      expect(unpriced.costSource).toBe("unknown");

      // scope=all combines both and attributes both internal and external to SharedProj
      const all = await (await fetch(`${daemon.baseUrl}/api/v1/usage?scope=all&page=0`)).json();
      expect(all.total).toBe(3);
      expect(all.facets.sources).toEqual(["dsh", "claude", "haoagent"]);
      expect(all.facets.projects).toEqual([{ key: "d:/work/shared-proj", name: "SharedProj" }]);
      expect(all.sessionCounts).toEqual({
        internal: 1,
        external: 1,
        sources: 3,
        hasDailyAggregates: true,
      });

      // project filter returns both internal and external rows for SharedProj
      const proj = await (
        await fetch(`${daemon.baseUrl}/api/v1/usage?scope=all&project=${encodeURIComponent("d:/work/shared-proj")}&page=0`)
      ).json();
      expect(proj.total).toBe(2);
      expect(proj.sessionCounts).toEqual({ internal: 1, external: 1, sources: 2 });

      // source filter returns only dsh
      const dshOnly = await (await fetch(`${daemon.baseUrl}/api/v1/usage?scope=all&source=dsh&page=0`)).json();
      expect(dshOnly.total).toBe(1);
      expect(dshOnly.rows[0].meta).toBe("fold");
      expect(dshOnly.sessionCounts).toEqual({
        internal: 0,
        external: 0,
        sources: 1,
        hasDailyAggregates: true,
      });

      // source=haoagent with scope=all must exclude external rows, details, sessions, and daily aggregates
      const haoOnly = await (await fetch(`${daemon.baseUrl}/api/v1/usage?scope=all&source=haoagent&page=0`)).json();
      expect(haoOnly.total).toBe(1);
      expect(haoOnly.rows).toHaveLength(1);
      expect(haoOnly.details).toHaveLength(1);
      expect(haoOnly.details[0].origin).toBe("internal");
      expect(haoOnly.sessionCounts).toEqual({
        internal: 1,
        external: 0,
        sources: 1,
      });

      // invalid scope returns 400
      expect((await fetch(`${daemon.baseUrl}/api/v1/usage?scope=bogus`)).status).toBe(400);

      // milestones match /api/v1/usage?scope=all total (internal 300 + dsh 6000 + claude 500 = 6800)
      const allSum = all.rows.reduce((n: number, r: { input: number; output: number }) => n + r.input + r.output, 0);
      const milestones = await (await fetch(`${daemon.baseUrl}/api/v1/usage/milestones`)).json();
      expect(milestones.totalTokens).toBe(allSum);
      expect(milestones.totalTokens).toBe(6800);
      expect(milestones.platforms.map((p: { runtime: string; label: string; tokens: number }) => [p.runtime, p.label, p.tokens])).toEqual([
        ["dsh", "DeepSeek Harness", 6000],
        ["claude-sdk", "Claude", 800],
      ]);

      // celebrate accepts stepped IDs beyond 10b (e.g. 105y) and persists monotonically
      const cel105 = await (
        await fetch(`${daemon.baseUrl}/api/v1/usage/milestones/celebrate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ milestoneId: "105y" }),
        })
      ).json();
      expect(cel105).toEqual({ celebratedId: "105y" });
      const cel40 = await (
        await fetch(`${daemon.baseUrl}/api/v1/usage/milestones/celebrate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ milestoneId: "40y" }),
        })
      ).json();
      expect(cel40).toEqual({ celebratedId: "105y" });
      const afterCel = await (await fetch(`${daemon.baseUrl}/api/v1/usage/milestones`)).json();
      expect(afterCel.celebratedId).toBe("105y");
    } finally {
      await daemon.close();
    }
  });
});
