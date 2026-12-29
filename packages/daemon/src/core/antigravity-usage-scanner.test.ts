import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  decodeAntigravityGeneration,
  decodeAntigravityWorkspace,
  parseAntigravityConversationDb,
  parseAntigravityWorkspaceUri,
  parseProtobufFields,
  scanAntigravityUsage,
} from "./antigravity-usage-scanner.js";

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

// ── Synthetic Protobuf Helpers ──────────────────────────────────────────────

function varint(value: number | bigint): Buffer {
  const out: number[] = [];
  let n = BigInt(value);
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    out.push(b);
  } while (n > 0n);
  return Buffer.from(out);
}

function fieldVarint(num: number, value: number | bigint): Buffer {
  return Buffer.concat([varint((num << 3) | 0), varint(value)]);
}

function fieldBytes(num: number, value: string | Uint8Array): Buffer {
  const buf = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
  return Buffer.concat([varint((num << 3) | 2), varint(buf.length), buf]);
}

function buildTimestamp(seconds: number, nanos = 0): Buffer {
  return Buffer.concat([fieldVarint(1, seconds), ...(nanos ? [fieldVarint(2, nanos)] : [])]);
}

function buildWorkspaceBlob(uri: string, useFallbackField7 = false): Buffer {
  if (useFallbackField7) return fieldBytes(7, uri);
  return fieldBytes(1, fieldBytes(1, uri));
}

function createConversationDb(
  dbPath: string,
  setup: (db: DatabaseSync) => void,
  walMode = false
): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    if (walMode) {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    }
    setup(db);
  } finally {
    db.close();
  }
}

describe("antigravity protobuf helpers", () => {
  it("decodes generation metadata including display model, responseModel, enum fallback, unknown enum, thinking/response tokens, and request_id", () => {
    const usage = Buffer.concat([
      fieldVarint(2, 1200), // uncached input
      fieldVarint(3, 450), // total output
      fieldVarint(5, 8000), // cache read
      fieldVarint(6, 26), // apiProvider
      fieldVarint(9, 150), // thinkingTokens
      fieldVarint(10, 300), // responseTokens
      fieldBytes(13, "priority"),
    ]);
    const chat = Buffer.concat([
      fieldVarint(3, 1532),
      fieldBytes(4, usage),
      fieldBytes(19, "gemini-neon"),
      fieldBytes(20, Buffer.concat([fieldBytes(1, "request_id"), fieldBytes(2, "req-gen-1")])),
      fieldBytes(21, "Gemini 4 Neon (High)"),
      fieldBytes(22, "models/gemini-neon-20261201"),
    ]);
    const gen = Buffer.concat([
      fieldBytes(1, chat),
      fieldBytes(2, Buffer.concat([varint(1), varint(2)])), // packed stepIndices
      fieldBytes(4, "exec-1"),
    ]);

    const decoded = decodeAntigravityGeneration(gen, 0);
    expect(decoded).toMatchObject({
      index: 0,
      executionId: "exec-1",
      stepIndices: [1, 2],
      modelName: "Gemini 4 Neon (High)",
      responseModel: "gemini-neon",
      responseModelFull: "models/gemini-neon-20261201",
      apiProvider: 26,
      serviceTier: "priority",
      modelEnum: 1532,
      inputTokens: 1200,
      cacheReadTokens: 8000,
      hasCacheRead: true,
      outputTokens: 450,
      thinkingTokens: 150,
      responseTokens: 300,
      requestId: "req-gen-1",
    });

    // Known enum fallback when model string fields are omitted
    const enumOnly = decodeAntigravityGeneration(
      fieldBytes(1, fieldVarint(3, 1026)),
      1
    );
    expect(enumOnly.modelName).toBe("Claude Opus 4.6 (Thinking)");
    expect(enumOnly.hasCacheRead).toBe(false);

    // responseModel fallback when display name is omitted
    const respOnly = decodeAntigravityGeneration(
      fieldBytes(1, Buffer.concat([fieldVarint(3, 9999), fieldBytes(19, "custom-serve-v1")])),
      2
    );
    expect(respOnly.modelName).toBe("custom-serve-v1");

    // Unknown enum fallback preserves usable field
    const unknownEnum = decodeAntigravityGeneration(
      fieldBytes(1, fieldVarint(3, 9876)),
      3
    );
    expect(unknownEnum.modelName).toBe("unknown-model-9876");

    // Truncated protobuf throws cleanly
    expect(() => parseProtobufFields(Buffer.from([0x12, 0x10, 0x01]))).toThrow();

    // Oversized (>32-bit) protobuf field tag throws cleanly instead of truncating via >>> 3
    expect(() => parseProtobufFields(Buffer.concat([varint(0x1_0000_0008n), fieldVarint(1, 1)]))).toThrow();

    // Large packed varint step indices (>2^28) stay non-negative
    const largePacked = fieldBytes(2, Buffer.concat([varint(1), varint(0x2000_0000)]));
    expect(decodeAntigravityGeneration(largePacked, 4).stepIndices).toEqual([1, 0x2000_0000]);
  });

  it("parses file://, vscode-remote://, Windows, and fallback workspace URIs", () => {
    expect(parseAntigravityWorkspaceUri("file:///D:/Desktop/Agent/haoAgent/")).toBe(
      "D:/Desktop/Agent/haoAgent"
    );
    expect(parseAntigravityWorkspaceUri("file://localhost/Users/dev/my%20app/")).toBe(
      "/Users/dev/my app"
    );
    expect(parseAntigravityWorkspaceUri("vscode-remote://ssh-remote+box/opt/repo/")).toBe(
      "/opt/repo"
    );
    expect(decodeAntigravityWorkspace(buildWorkspaceBlob("file:///D:/work/proj"))).toBe(
      "D:/work/proj"
    );
    expect(decodeAntigravityWorkspace(buildWorkspaceBlob("file:///home/dev/fallback", true))).toBe(
      "/home/dev/fallback"
    );
  });
});

describe("parseAntigravityConversationDb", () => {
  it("extracts gen_metadata, checkpoint fallback (field 9 & 28.2), deduplicates requestIds, filters zero-token rows, and sets reportedCostUsd=null", () => {
    const tmp = makeTmpDir("hao-agy-parse-");
    const dbPath = path.join(tmp, "conv-main.db");
    const baseSec = Math.floor(Date.parse("2026-12-10T10:00:00Z") / 1000);

    createConversationDb(dbPath, (db) => {
      db.exec(`
        CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
        CREATE TABLE trajectory_metadata_blob(id TEXT PRIMARY KEY, data BLOB);
      `);
      db.prepare("INSERT INTO trajectory_metadata_blob(id, data) VALUES ('main', ?)").run(
        buildWorkspaceBlob("file:///D:/work/haoAgent")
      );

      // Gen 0 at step 1: Gemini 4 Neon (High), input=5000 uncached + 50000 cacheRead => total input 55000
      const chat1 = Buffer.concat([
        fieldVarint(3, 1532),
        fieldBytes(
          4,
          Buffer.concat([
            fieldVarint(2, 5000),
            fieldVarint(3, 400),
            fieldVarint(5, 50000),
            fieldVarint(9, 100),
            fieldVarint(10, 300),
          ])
        ),
        fieldBytes(20, Buffer.concat([fieldBytes(1, "request_id"), fieldBytes(2, "gen-req-1")])),
        fieldBytes(21, "Gemini 4 Neon (High)"),
      ]);
      db.prepare("INSERT INTO gen_metadata(idx, data) VALUES (0, ?)").run(
        Buffer.concat([fieldBytes(1, chat1), fieldVarint(2, 1), fieldBytes(4, "exec-a")])
      );
      db.prepare("INSERT INTO steps(idx, step_type, status, metadata) VALUES (1, 15, 3, ?)").run(
        fieldBytes(1, buildTimestamp(baseSec))
      );

      // Gen 1 at step 2: zero tokens -> must be filtered out
      const zeroChat = Buffer.concat([
        fieldVarint(3, 1532),
        fieldBytes(4, Buffer.concat([fieldVarint(2, 0), fieldVarint(3, 0)])),
        fieldBytes(21, "Gemini 4 Neon (High)"),
      ]);
      db.prepare("INSERT INTO gen_metadata(idx, data) VALUES (1, ?)").run(
        Buffer.concat([fieldBytes(1, zeroChat), fieldVarint(2, 2), fieldBytes(4, "exec-zero")])
      );
      db.prepare("INSERT INTO steps(idx, step_type, status, metadata) VALUES (2, 15, 3, ?)").run(
        fieldBytes(1, buildTimestamp(baseSec + 5))
      );

      // Gen 2 at step 3: no requestId -> stable executionId-based eventKey
      const noReqIdChat = Buffer.concat([
        fieldVarint(3, 1026),
        fieldBytes(4, Buffer.concat([fieldVarint(2, 1000), fieldVarint(3, 200)])),
      ]);
      db.prepare("INSERT INTO gen_metadata(idx, data) VALUES (2, ?)").run(
        Buffer.concat([fieldBytes(1, noReqIdChat), fieldVarint(2, 3), fieldBytes(4, "exec-no-req")])
      );
      db.prepare("INSERT INTO steps(idx, step_type, status, metadata) VALUES (3, 15, 3, ?)").run(
        fieldBytes(1, buildTimestamp(baseSec + 10))
      );

      // Checkpoint step 4: field 9 usage, enum 1132, requestId in field 11
      const cpField9 = Buffer.concat([
        fieldVarint(1, 1132),
        fieldVarint(2, 1200),
        fieldVarint(3, 90),
        fieldBytes(11, "cp-req-f9"),
      ]);
      db.prepare("INSERT INTO steps(idx, step_type, status, metadata) VALUES (4, 23, 3, ?)").run(
        Buffer.concat([fieldBytes(1, buildTimestamp(baseSec + 20)), fieldBytes(9, cpField9)])
      );

      // Checkpoint step 5: field 28.2 fallback, enum 0 -> resolves preceding gen (Claude Opus 4.6)
      const cpField28 = Buffer.concat([
        fieldVarint(2, 4000),
        fieldVarint(3, 500),
        fieldVarint(5, 10000),
      ]);
      db.prepare("INSERT INTO steps(idx, step_type, status, metadata) VALUES (5, 23, 3, ?)").run(
        Buffer.concat([
          fieldBytes(1, buildTimestamp(baseSec + 30)),
          fieldBytes(28, fieldBytes(2, cpField28)),
          fieldBytes(35, "cp-req-f28"),
        ])
      );

      // Checkpoint step 6: duplicate requestId already in gen_metadata -> must NOT double-count
      const dupCp = Buffer.concat([
        fieldVarint(1, 1532),
        fieldVarint(2, 999),
        fieldVarint(3, 999),
        fieldBytes(7, "gen-req-1"),
      ]);
      db.prepare("INSERT INTO steps(idx, step_type, status, metadata) VALUES (6, 23, 3, ?)").run(
        Buffer.concat([fieldBytes(1, buildTimestamp(baseSec + 40)), fieldBytes(9, dupCp)])
      );

      // Checkpoint step 7: covered step index (step 1) -> must NOT double-count even with different requestId
      // Already tested by gen 0 stepIndices=[1]; add separate gen without requestId at step 7
      db.prepare("INSERT INTO steps(idx, step_type, status, metadata) VALUES (7, 23, 3, ?)").run(
        Buffer.concat([
          fieldBytes(1, buildTimestamp(baseSec + 50)),
          fieldBytes(
            9,
            Buffer.concat([
              fieldVarint(1, 1532),
              fieldVarint(2, 100),
              fieldVarint(3, 50),
              fieldBytes(7, "cp-dup-by-id"),
            ])
          ),
        ])
      );
      db.prepare("INSERT INTO steps(idx, step_type, status, metadata) VALUES (8, 23, 3, ?)").run(
        Buffer.concat([
          fieldBytes(1, buildTimestamp(baseSec + 55)),
          fieldBytes(
            9,
            Buffer.concat([
              fieldVarint(1, 1532),
              fieldVarint(2, 100),
              fieldVarint(3, 50),
              fieldBytes(7, "cp-dup-by-id"),
            ])
          ),
        ])
      );
    });

    const result = parseAntigravityConversationDb(dbPath, { sourceKind: "app" });
    expect(result.sessionId).toBe("conv-main");
    expect(result.parsed.cwd).toBe("D:/work/haoAgent");
    expect(result.records).toHaveLength(5);

    const byKey = new Map(result.records.map((r) => [r.eventKey, r]));
    expect(byKey.get("gen-req-1")).toMatchObject({
      source: "antigravity",
      sessionId: "conv-main",
      cwd: "D:/work/haoAgent",
      projectKey: "d:/work/haoagent",
      model: "Gemini 4 Neon (High)",
      input: 55000,
      output: 400,
      cached: 50000,
      cacheWrite: null,
      reportedCostUsd: null,
      at: new Date(baseSec * 1000).toISOString(),
      day: null,
      meta: "app",
    });

    expect(byKey.get("exec-no-req:2:3")).toMatchObject({
      model: "Claude Opus 4.6 (Thinking)",
      input: 1000,
      output: 200,
      cached: null,
      reportedCostUsd: null,
    });

    expect(byKey.get("cp-req-f9")).toMatchObject({
      model: "Gemini 3.5 Flash (High)",
      input: 1200,
      output: 90,
      cached: null,
      reportedCostUsd: null,
      at: new Date((baseSec + 20) * 1000).toISOString(),
    });

    expect(byKey.get("cp-req-f28")).toMatchObject({
      model: "Claude Opus 4.6 (Thinking)",
      input: 14000,
      output: 500,
      cached: 10000,
      reportedCostUsd: null,
      at: new Date((baseSec + 30) * 1000).toISOString(),
    });

    expect(byKey.has("cp-dup-by-id")).toBe(true);
    expect(result.records.filter((r) => r.eventKey === "cp-dup-by-id")).toHaveLength(1);
  });

  it("deduplicates duplicate requestIds within gen_metadata while letting non-zero rows follow zero-token retries", () => {
    const tmp = makeTmpDir("hao-agy-dup-gen-");
    const dbPath = path.join(tmp, "dup-gen.db");
    const baseSec = Math.floor(Date.parse("2026-12-11T10:00:00Z") / 1000);

    createConversationDb(dbPath, (db) => {
      db.exec(`
        CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      `);
      const makeGen = (reqId: string, input: number, output: number, execId: string, stepIdx: number) =>
        Buffer.concat([
          fieldBytes(
            1,
            Buffer.concat([
              fieldBytes(4, Buffer.concat([fieldVarint(2, input), fieldVarint(3, output)])),
              fieldBytes(20, Buffer.concat([fieldBytes(1, "request_id"), fieldBytes(2, reqId)])),
              fieldBytes(21, "Gemini 4 Neon (High)"),
            ])
          ),
          fieldVarint(2, stepIdx),
          fieldBytes(4, execId),
        ]);

      // Zero-token record sharing reqId MUST NOT suppress subsequent valid record
      db.prepare("INSERT INTO gen_metadata(idx, data) VALUES (0, ?)").run(
        makeGen("shared-gen-req", 0, 0, "exec-0", 1)
      );
      db.prepare("INSERT INTO gen_metadata(idx, data) VALUES (1, ?)").run(
        makeGen("shared-gen-req", 1000, 100, "exec-1", 2)
      );
      // Duplicate non-zero record sharing reqId MUST be deduplicated at parse level
      db.prepare("INSERT INTO gen_metadata(idx, data) VALUES (2, ?)").run(
        makeGen("shared-gen-req", 1000, 100, "exec-2", 3)
      );
      db.prepare("INSERT INTO steps(idx, step_type, status, metadata) VALUES (1, 15, 3, ?)").run(
        fieldBytes(1, buildTimestamp(baseSec))
      );
      db.prepare("INSERT INTO steps(idx, step_type, status, metadata) VALUES (2, 15, 3, ?)").run(
        fieldBytes(1, buildTimestamp(baseSec + 1))
      );
      db.prepare("INSERT INTO steps(idx, step_type, status, metadata) VALUES (3, 15, 3, ?)").run(
        fieldBytes(1, buildTimestamp(baseSec + 2))
      );
    });

    const parsed = parseAntigravityConversationDb(dbPath, { sourceKind: "app" });
    expect(parsed.records).toHaveLength(1);
    expect(parsed.records[0]).toMatchObject({
      eventKey: "shared-gen-req",
      input: 1000,
      output: 100,
    });
  });

  it("handles active rollback journal and stage budget limits safely without throwing unhandled errors", () => {
    const tmp = makeTmpDir("hao-agy-budget-");
    const dbPath = path.join(tmp, "budget-wal.db");
    const baseSec = Math.floor(Date.parse("2026-12-11T12:00:00Z") / 1000);

    createConversationDb(dbPath, (db) => {
      db.exec(`
        CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      `);
      const chat = Buffer.concat([
        fieldBytes(4, Buffer.concat([fieldVarint(2, 500), fieldVarint(3, 50)])),
        fieldBytes(21, "Gemini 4 Neon (High)"),
      ]);
      db.prepare("INSERT INTO gen_metadata(idx, data) VALUES (0, ?)").run(
        Buffer.concat([fieldBytes(1, chat), fieldVarint(2, 1), fieldBytes(4, "exec-b")])
      );
      db.prepare("INSERT INTO steps(idx, step_type, status, metadata) VALUES (1, 15, 3, ?)").run(
        fieldBytes(1, buildTimestamp(baseSec))
      );
    });

    // Non-zero rollback journal blocks immutable open and exhausts retries cleanly
    const journalPath = `${dbPath}-journal`;
    fs.writeFileSync(journalPath, Buffer.alloc(32, 0xaa));
    expect(() => parseAntigravityConversationDb(dbPath)).toThrow(/rollback journal/i);
    fs.rmSync(journalPath);

    // Non-empty WAL with tiny stageBudget fails with STAGE_BUDGET_EXCEEDED without copying
    fs.writeFileSync(`${dbPath}-wal`, Buffer.alloc(4096, 0x01));
    expect(() =>
      parseAntigravityConversationDb(dbPath, { maxStageBytes: 128 })
    ).toThrow(/budget exceeded/i);
  });

  it("handles WAL databases via read-only snapshot without losing uncommitted WAL rows", () => {
    const tmp = makeTmpDir("hao-agy-wal-");
    const dbPath = path.join(tmp, "wal-conv.db");
    const baseSec = Math.floor(Date.parse("2026-12-11T08:00:00Z") / 1000);

    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      `);
      const chat = Buffer.concat([
        fieldVarint(3, 1427),
        fieldBytes(4, Buffer.concat([fieldVarint(2, 2500), fieldVarint(3, 300), fieldVarint(5, 1000)])),
        fieldBytes(20, Buffer.concat([fieldBytes(1, "request_id"), fieldBytes(2, "wal-req-1")])),
        fieldBytes(21, "Gemini 4 Carbon (High)"),
      ]);
      db.prepare("INSERT INTO gen_metadata(idx, data) VALUES (0, ?)").run(
        Buffer.concat([fieldBytes(1, chat), fieldVarint(2, 1), fieldBytes(4, "exec-wal")])
      );
      db.prepare("INSERT INTO steps(idx, step_type, status, metadata) VALUES (1, 15, 3, ?)").run(
        fieldBytes(1, buildTimestamp(baseSec))
      );

      // Keep writer connection open so -wal remains active during snapshot read
      expect(fs.existsSync(`${dbPath}-wal`)).toBe(true);
      const parsed = parseAntigravityConversationDb(dbPath, { sourceKind: "cli" });
      expect(parsed.records).toHaveLength(1);
      expect(parsed.records[0]).toMatchObject({
        eventKey: "wal-req-1",
        input: 3500,
        cached: 1000,
        output: 300,
        meta: "cli",
      });
    } finally {
      db.close();
    }
  });
});

describe("scanAntigravityUsage", () => {
  it("scans app and cli dirs, deduplicates forked requestIds, respects excludedSessionIds, tolerates corrupt/missing-table DBs, and reuses disk cache", async () => {
    const tmp = makeTmpDir("hao-agy-scan-");
    const appDir = path.join(tmp, "antigravity");
    const cliDir = path.join(tmp, "antigravity-cli");
    const cacheDir = path.join(tmp, "cache");
    const baseSec = Math.floor(Date.parse("2026-12-12T12:00:00Z") / 1000);

    const insertGen = (db: DatabaseSync, idx: number, reqId: string, modelName: string, input: number, output: number, sec: number) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      `);
      const chat = Buffer.concat([
        fieldBytes(4, Buffer.concat([fieldVarint(2, input), fieldVarint(3, output)])),
        fieldBytes(20, Buffer.concat([fieldBytes(1, "request_id"), fieldBytes(2, reqId)])),
        fieldBytes(21, modelName),
      ]);
      db.prepare("INSERT INTO gen_metadata(idx, data) VALUES (?, ?)").run(
        idx,
        Buffer.concat([fieldBytes(1, chat), fieldVarint(2, idx + 1), fieldBytes(4, `exec-${idx}`)])
      );
      db.prepare("INSERT INTO steps(idx, step_type, status, metadata) VALUES (?, 15, 3, ?)").run(
        idx + 1,
        fieldBytes(1, buildTimestamp(sec))
      );
    };

    createConversationDb(path.join(appDir, "conversations", "app-1.db"), (db) => {
      insertGen(db, 0, "shared-fork-req", "Gemini 4 Neon (High)", 1000, 100, baseSec);
      insertGen(db, 1, "app-only-req", "Gemini 4 Neon (High)", 2000, 200, baseSec + 10);
    });
    createConversationDb(path.join(cliDir, "conversations", "cli-fork.db"), (db) => {
      // Same requestId as app-1 -> must deduplicate across DBs
      insertGen(db, 0, "shared-fork-req", "Gemini 4 Neon (High)", 1000, 100, baseSec);
      insertGen(db, 1, "cli-only-req", "Gemini 4 Hydrogen (High)", 3000, 300, baseSec + 20);
    });
    createConversationDb(path.join(cliDir, "conversations", "excluded-1.db"), (db) => {
      insertGen(db, 0, "excluded-req", "Gemini 4 Hydrogen (High)", 9999, 999, baseSec + 30);
    });
    // Old / unrelated schema DB (missing gen_metadata & steps)
    createConversationDb(path.join(appDir, "conversations", "old-schema.db"), (db) => {
      db.exec("CREATE TABLE legacy_misc(id INTEGER PRIMARY KEY, val TEXT);");
    });
    // Corrupt DB file
    fs.writeFileSync(path.join(appDir, "conversations", "corrupt.db"), Buffer.from("not a sqlite db"));

    const first = await scanAntigravityUsage({
      appDirs: [appDir],
      cliDirs: [cliDir],
      cacheDir,
      excludedSessionIds: new Set(["excluded-1"]),
    });

    expect(first.source).toBe("antigravity");
    expect(first.files).toBe(5);
    expect(first.failed).toBe(2); // old-schema + corrupt
    expect(first.error).toBeTruthy();
    expect(first.sessions).toBe(2); // app-1 + cli-fork
    expect(first.records).toHaveLength(3); // shared-fork-req + app-only-req + cli-only-req
    expect(first.records.find((r) => r.eventKey === "app-only-req")?.meta).toBe("app");
    expect(first.records.find((r) => r.eventKey === "cli-only-req")?.meta).toBe("cli");
    expect(first.records.some((r) => r.sessionId === "excluded-1")).toBe(false);
    // Internal dedup helper field must not leak into ExternalUsageRecord
    expect(Object.hasOwn(first.records[0], "requestId")).toBe(false);

    // Second scan reuses cached clean DB entries (3 valid DBs)
    const second = await scanAntigravityUsage({
      appDirs: [appDir],
      cliDirs: [cliDir],
      cacheDir,
      excludedSessionIds: new Set(["excluded-1"]),
    });
    expect(second.reused).toBe(3);
    expect(second.records).toHaveLength(3);
  });

  it("returns empty safely when directories do not exist", async () => {
    const tmp = makeTmpDir("hao-agy-missing-");
    const res = await scanAntigravityUsage({
      home: tmp,
      env: {},
    });
    expect(res).toEqual({
      source: "antigravity",
      records: [],
      files: 0,
      sessions: 0,
      reused: 0,
      failed: 0,
    });
  });

  it("stops cooperatively on shouldAbort without overwriting an existing disk cache", async () => {
    const tmp = makeTmpDir("hao-agy-abort-");
    const appDir = path.join(tmp, "antigravity");
    const cacheDir = path.join(tmp, "cache");
    const cachePath = path.join(cacheDir, "antigravity.json");
    fs.mkdirSync(cacheDir, { recursive: true });
    const sentinel = JSON.stringify({
      version: 1,
      computedAt: 1,
      files: { sentinel: { size: 1, mtimeMs: 1, records: [] } },
    });
    fs.writeFileSync(cachePath, sentinel, "utf8");

    createConversationDb(path.join(appDir, "conversations", "a.db"), (db) => {
      db.exec(`
        CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      `);
      const chat = Buffer.concat([
        fieldBytes(4, Buffer.concat([fieldVarint(2, 100), fieldVarint(3, 10)])),
        fieldBytes(21, "Gemini 4 Neon (High)"),
      ]);
      db.prepare("INSERT INTO gen_metadata(idx, data) VALUES (0, ?)").run(
        Buffer.concat([fieldBytes(1, chat), fieldVarint(2, 1), fieldBytes(4, "exec-a")])
      );
      db.prepare("INSERT INTO steps(idx, step_type, status, metadata) VALUES (1, 15, 3, ?)").run(
        fieldBytes(1, buildTimestamp(Math.floor(Date.parse("2026-12-12T00:00:00Z") / 1000)))
      );
    });

    const res = await scanAntigravityUsage({
      appDirs: [appDir],
      cacheDir,
      shouldAbort: () => true,
    });
    expect(res.records).toEqual([]);
    expect(fs.readFileSync(cachePath, "utf8")).toBe(sentinel);
  });
});
