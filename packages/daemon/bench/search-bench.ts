/**
 * Repeatable benchmark for sidebar message search (`ConversationSearchIndex.searchForUser`).
 *
 * Usage:
 *   pnpm bench:search
 *   pnpm bench:search -- --sizes 1000,10000,50000 --iterations 10 --warmup 2
 *   pnpm bench:search -- --disk --sizes 1000,10000,50000
 *   pnpm bench:search -- --local-db
 *   pnpm bench:search -- --db /path/to/haoagent.db --copy
 *
 * Safety guarantees for `--local-db` / `--db`:
 * - Source database is ONLY opened with `{ readOnly: true }` and `PRAGMA query_only = ON`.
 * - Never prints message content, snippets, channel names, or query results beyond aggregate counts.
 * - If `--copy` is passed or the FTS index is behind `MAX(rowid)`, benchmarks a disposable temp copy
 *   and deletes it in `finally` without touching the source file.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { getDataDir, type MessageSearch } from "@haoagent/shared";
import { openDaemonDatabase } from "../src/db/schema.js";
import { ConversationSearchIndex } from "../src/core/conversation-search.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as {
  DatabaseSync: new (location: string, options?: { readOnly?: boolean }) => DatabaseSyncType;
};

interface ProbeDef {
  label: string;
  input: MessageSearch;
  paginate?: boolean;
}

interface ProbeResult {
  dataset: string;
  label: string;
  category: string;
  ftsBoundary: boolean;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  hits: number;
  more: boolean;
}

interface CliArgs {
  sizes: number[];
  iterations: number;
  warmup: number;
  disk: boolean;
  localDb: boolean;
  dbPath?: string;
  forceCopy: boolean;
  json: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    sizes: [1000, 10_000, 50_000],
    iterations: 10,
    warmup: 2,
    disk: false,
    localDb: false,
    forceCopy: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") continue;
    if (token === "--sizes" && argv[i + 1]) {
      const parsed = argv[++i]
        .split(/[,\s]+/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n > 0)
        .map((n) => Math.floor(n));
      if (parsed.length > 0) args.sizes = parsed;
    } else if (token === "--iterations" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 1) args.iterations = Math.min(200, Math.floor(n));
    } else if (token === "--warmup" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 0) args.warmup = Math.min(50, Math.floor(n));
    } else if (token === "--disk") {
      args.disk = true;
    } else if (token === "--local-db") {
      args.localDb = true;
    } else if (token === "--db" && argv[i + 1]) {
      args.dbPath = argv[++i];
    } else if (token === "--copy") {
      args.forceCopy = true;
    } else if (token === "--json") {
      args.json = true;
    }
  }
  return args;
}

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1));
  return roundMs(sorted[idx]);
}

const SYNTHETIC_VOCAB = [
  "项目配置",
  "代码审查",
  "工作树",
  "异步回调",
  "数据库索引",
  "服务端延迟",
  "自动化任务",
  "前端界面",
  "并发控制",
  "单元测试",
  "错误边界",
  "多语言文案",
  "部署流程",
  "缓存策略",
  "类型检查",
  "日志采集",
  "权限校验",
  "模块拆分",
  "接口设计",
  "监控告警",
];

const SYNTHETIC_EN = [
  "daemon",
  "sqlite",
  "fts5",
  "timeout",
  "retry",
  "stream",
  "commit",
  "branch",
  "webhook",
  "metrics",
  "payload",
  "schema",
];

function buildSyntheticMessage(i: number, total: number, rng: () => number): string {
  const parts: string[] = [];
  const sentenceCount = 2 + Math.floor(rng() * 5);
  for (let s = 0; s < sentenceCount; s++) {
    const a = SYNTHETIC_VOCAB[Math.floor(rng() * SYNTHETIC_VOCAB.length)];
    const b = SYNTHETIC_VOCAB[Math.floor(rng() * SYNTHETIC_VOCAB.length)];
    const e = SYNTHETIC_EN[Math.floor(rng() * SYNTHETIC_EN.length)];
    parts.push(`正在处理${a}与${b}的相关逻辑，参考 ${e} 配置并保持兼容性。`);
  }

  // Controlled hit distributions for reproducible benchmark paths
  if (i % 7 === 0) parts.push("这里讨论了搜索策略和候选剪枝的具体步骤。");
  if (i % 25 === 0) parts.push("本轮关注性能指标以及基线对比结果。");
  if (i % 20 === 0) parts.push("嗯，收到这个安排，我先继续推进。");
  if (i % 33 === 0) parts.push("参考 GitHub PR 代理设置和回滚记录。");

  // Exactly 3 rare-word messages spread across the dataset
  const rarePositions = new Set([
    Math.floor(total * 0.15),
    Math.floor(total * 0.5),
    Math.floor(total * 0.85),
  ]);
  if (rarePositions.has(i)) {
    parts.push("特殊实验标记：量子纠缠仪校准日志。");
  }

  return parts.join("\n");
}

function seedSyntheticDb(db: DatabaseSyncType, count: number): { totalChars: number; indexMs: number } {
  const channelCount = Math.max(5, Math.min(50, Math.floor(count / 200)));
  const insertCh = db.prepare(
    `INSERT INTO channels (id, type, name, archived, created_at, updated_at)
     VALUES (?, 'group', ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
  );
  const insertMsg = db.prepare(
    `INSERT INTO messages (id, channel_id, trace_id, sender_type, content, status, created_at, updated_at)
     VALUES (?, ?, 'tr_bench', ?, ?, 'done', ?, ?)`
  );

  const rng = createRng(20261226 + count);
  let totalChars = 0;
  const baseMs = Date.parse("2026-01-01T00:00:00.000Z");

  db.exec("BEGIN");
  try {
    for (let c = 0; c < channelCount; c++) {
      insertCh.run(`ch_${c}`, `Bench Channel ${c}`, c % 10 === 0 ? 1 : 0);
    }
    for (let i = 0; i < count; i++) {
      const id = `msg_${String(i).padStart(8, "0")}`;
      const ch = `ch_${i % channelCount}`;
      const sender = i % 2 === 0 ? "user" : "bot";
      const content = buildSyntheticMessage(i, count, rng);
      const ts = new Date(baseMs + i * 1000).toISOString();
      totalChars += content.length;
      insertMsg.run(id, ch, sender, content, ts, ts);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  const index = new ConversationSearchIndex(db);
  const indexStart = performance.now();
  try {
    index.backfillAllSync(1000);
  } finally {
    index.stop();
  }
  return { totalChars, indexMs: roundMs(performance.now() - indexStart) };
}

function runProbes(
  dataset: string,
  index: ConversationSearchIndex,
  probes: ProbeDef[],
  iterations: number,
  warmup: number
): ProbeResult[] {
  const results: ProbeResult[] = [];
  for (const probe of probes) {
    let probeInput = probe.input;
    if (probe.paginate) {
      const first = index.searchForUser(probe.input);
      const cursor = first.hits.at(-1)?.id;
      if (cursor) {
        probeInput = { ...probe.input, before: cursor };
      }
    }

    for (let w = 0; w < warmup; w++) {
      index.searchForUser(probeInput);
    }

    index.telemetry.reset();
    const timings: number[] = [];
    let lastHits = 0;
    let lastMore = false;

    for (let it = 0; it < iterations; it++) {
      const start = performance.now();
      const out = index.searchForUser(probeInput);
      timings.push(performance.now() - start);
      lastHits = out.hits.length;
      lastMore = out.more;
    }

    const snap = index.telemetry.snapshot({ recentLimit: 1 });
    const sample = snap.recent[0];
    timings.sort((a, b) => a - b);

    results.push({
      dataset,
      label: probe.label,
      category: sample?.category ?? "unknown",
      ftsBoundary: Boolean(sample?.usedFtsBoundary),
      p50Ms: percentile(timings, 50),
      p95Ms: percentile(timings, 95),
      maxMs: roundMs(timings[timings.length - 1] ?? 0),
      hits: lastHits,
      more: lastMore,
    });
  }
  return results;
}

function printMarkdownTable(rows: ProbeResult[]): void {
  const headers = ["Dataset", "Probe", "Category", "FTS Bound", "p50 (ms)", "p95 (ms)", "max (ms)", "Hits", "More"];
  const lines = [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map((_, i) => (i >= 4 && i <= 7 ? "---:" : "---")).join(" | ")} |`,
  ];
  for (const r of rows) {
    lines.push(
      `| ${r.dataset} | ${r.label} | ${r.category} | ${r.ftsBoundary ? "yes" : "no"} | ${r.p50Ms.toFixed(2)} | ${r.p95Ms.toFixed(2)} | ${r.maxMs.toFixed(2)} | ${r.hits} | ${r.more ? "yes" : "no"} |`
    );
  }
  console.log(lines.join("\n"));
}

const SYNTHETIC_PROBES: ProbeDef[] = [
  { label: "common_cjk (搜索)", input: { query: "搜索" } },
  { label: "common_cjk_page2 (搜索)", input: { query: "搜索" }, paginate: true },
  { label: "multi_term (性能 基线)", input: { query: "性能 基线" } },
  { label: "rare_cjk (量子纠缠仪)", input: { query: "量子纠缠仪" } },
  { label: "single_cjk (嗯)", input: { query: "嗯" } },
  { label: "en_infix (hub)", input: { query: "hub" } },
  { label: "no_hit (完全不存在的查询词XYZ)", input: { query: "完全不存在的查询词XYZ" } },
];

const LOCAL_PROBES: ProbeDef[] = [
  { label: "common_probe (我们)", input: { query: "我们" } },
  { label: "common_probe (搜索)", input: { query: "搜索" } },
  { label: "multi_term_probe (性能 基线)", input: { query: "性能 基线" } },
  { label: "single_cjk_probe (嗯)", input: { query: "嗯" } },
  { label: "en_infix_probe (hub)", input: { query: "hub" } },
  { label: "no_hit_probe", input: { query: "完全不存在的基准探测词999" } },
];

function formatDbStats(db: DatabaseSyncType): {
  messages: number;
  totalChars: number;
  ftsRows: number;
  maxRowid: number;
  ftsVersion: string | null;
  lastIndexedRowid: number;
} {
  const msgStats = db
    .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(content)), 0) AS chars, COALESCE(MAX(rowid), 0) AS maxRowid FROM messages")
    .get() as { n: number; chars: number; maxRowid: number };
  const ftsStats = db.prepare("SELECT COUNT(*) AS n FROM messages_fts").get() as { n: number };
  const verRow = db
    .prepare("SELECT value_json FROM app_settings WHERE key = 'messages_fts_version'")
    .get() as { value_json: string } | undefined;
  const cursorRow = db
    .prepare("SELECT value_json FROM app_settings WHERE key = 'messages_fts_last_rowid'")
    .get() as { value_json: string } | undefined;

  let ftsVersion: string | null = null;
  let lastIndexedRowid = 0;
  try {
    if (verRow) ftsVersion = String(JSON.parse(verRow.value_json));
  } catch {
    ftsVersion = null;
  }
  try {
    if (cursorRow) {
      const parsed = Number(JSON.parse(cursorRow.value_json));
      if (Number.isFinite(parsed)) lastIndexedRowid = parsed;
    }
  } catch {
    lastIndexedRowid = 0;
  }
  return {
    messages: Number(msgStats.n) || 0,
    totalChars: Number(msgStats.chars) || 0,
    ftsRows: Number(ftsStats.n) || 0,
    maxRowid: Number(msgStats.maxRowid) || 0,
    ftsVersion,
    lastIndexedRowid,
  };
}

function runLocalDbBenchmark(args: CliArgs): ProbeResult[] {
  const targetPath = path.resolve(args.dbPath ?? path.join(getDataDir(), "haoagent.db"));
  if (!fs.existsSync(targetPath)) {
    throw new Error(`Database file not found: ${targetPath}`);
  }
  const stat = fs.statSync(targetPath);
  if (!stat.isFile()) {
    throw new Error(`Database path is not a regular file: ${targetPath}`);
  }

  // Always inspect source DB in strict read-only mode first.
  const roSource = new DatabaseSync(targetPath, { readOnly: true });
  roSource.exec("PRAGMA query_only = ON;");
  let stats: ReturnType<typeof formatDbStats>;
  try {
    stats = formatDbStats(roSource);
  } catch (err) {
    roSource.close();
    throw err;
  }

  const needsSync = stats.ftsVersion !== "v2" || stats.lastIndexedRowid < stats.maxRowid;
  const useTempCopy = args.forceCopy || needsSync;

  let tempDir: string | null = null;
  let benchDb: DatabaseSyncType = roSource;

  try {
    if (useTempCopy) {
      roSource.close();
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-search-bench-"));
      const copyPath = path.join(tempDir, "haoagent.db");
      fs.copyFileSync(targetPath, copyPath);
      for (const suffix of ["-wal", "-shm"]) {
        if (fs.existsSync(`${targetPath}${suffix}`)) {
          fs.copyFileSync(`${targetPath}${suffix}`, `${copyPath}${suffix}`);
        }
      }
      benchDb = new DatabaseSync(copyPath);
      const syncIdx = new ConversationSearchIndex(benchDb, { slowQueryThresholdMs: 10_000_000 });
      try {
        if (needsSync) syncIdx.backfillAllSync(1000);
      } finally {
        syncIdx.stop();
      }
      benchDb.exec("PRAGMA query_only = ON;");
    }

    const index = new ConversationSearchIndex(benchDb, { slowQueryThresholdMs: 10_000_000 });
    try {
      const label = `local-db (${stats.messages} msgs)`;
      const results = runProbes(label, index, LOCAL_PROBES, args.iterations, args.warmup);
      if (!args.json) {
        console.log(
          `[bench:search] local-db (read-only${useTempCopy ? " temp copy" : ""}): ` +
            `fileMB=${(stat.size / (1024 * 1024)).toFixed(2)}, ` +
            `messages=${stats.messages}, totalChars=${stats.totalChars}, ` +
            `ftsRows=${stats.ftsRows}, ftsVersion=${stats.ftsVersion ?? "none"}, ` +
            `lastRowid=${stats.lastIndexedRowid}/${stats.maxRowid}`
        );
      }
      return results;
    } finally {
      index.stop();
    }
  } finally {
    try {
      benchDb.close();
    } catch {
      // ignore double-close
    }
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

function runSyntheticBenchmarks(args: CliArgs): ProbeResult[] {
  const allResults: ProbeResult[] = [];
  for (const size of args.sizes) {
    let tempDir: string | null = null;
    const dbLocation = args.disk
      ? (() => {
          tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-search-synth-"));
          return path.join(tempDir, "bench.db");
        })()
      : ":memory:";

    const db = openDaemonDatabase(dbLocation);
    try {
      const seedStart = performance.now();
      const { totalChars, indexMs } = seedSyntheticDb(db, size);
      const totalSeedMs = roundMs(performance.now() - seedStart);
      const dbBytes = tempDir ? fs.statSync(dbLocation).size : null;

      const index = new ConversationSearchIndex(db, { slowQueryThresholdMs: 10_000_000 });
      try {
        const datasetLabel = `${size >= 1000 ? `${size / 1000}k` : size}${args.disk ? " (disk)" : " (mem)"}`;
        const rows = runProbes(datasetLabel, index, SYNTHETIC_PROBES, args.iterations, args.warmup);
        allResults.push(...rows);
        if (!args.json) {
          const sizeMeta = dbBytes !== null ? `, dbMB=${(dbBytes / (1024 * 1024)).toFixed(2)}` : "";
          console.log(
            `[bench:search] dataset=${datasetLabel}, totalChars=${totalChars}, ` +
              `seed+indexMs=${totalSeedMs.toFixed(1)}, indexOnlyMs=${indexMs.toFixed(1)}${sizeMeta}`
          );
        }
      } finally {
        index.stop();
      }
    } finally {
      db.close();
      if (tempDir) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }
  }
  return allResults;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const results = args.localDb || args.dbPath ? runLocalDbBenchmark(args) : runSyntheticBenchmarks(args);
  if (args.json) {
    console.log(JSON.stringify({ args: { ...args, dbPath: args.dbPath ? "<redacted>" : undefined }, results }, null, 2));
  } else {
    console.log("");
    printMarkdownTable(results);
  }
}

main();
