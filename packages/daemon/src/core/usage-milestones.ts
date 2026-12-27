import type { DatabaseSync } from "node:sqlite";
import {
  TokenMilestoneIdSchema,
  buildTokenMilestones,
  formatRuntimePlatformLabel,
  getTokenMilestoneIndex,
  type PlatformTokenTotal,
  type TokenMilestoneId,
  type TokenMilestoneStatus,
  type TokenMilestonesResponse,
} from "@haoagent/shared";

const SETTINGS_KEY = "token_milestones";

interface StoredMilestoneState {
  celebratedId?: string | null;
}

function readCelebratedId(db: DatabaseSync): TokenMilestoneId | null {
  const row = db
    .prepare("SELECT value_json FROM app_settings WHERE key = ?")
    .get(SETTINGS_KEY) as { value_json: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value_json) as StoredMilestoneState;
    const valid = TokenMilestoneIdSchema.safeParse(parsed.celebratedId);
    return valid.success ? valid.data : null;
  } catch {
    return null;
  }
}

export function markTokenMilestoneCelebrated(
  db: DatabaseSync,
  milestoneId: TokenMilestoneId
): TokenMilestoneId {
  const current = readCelebratedId(db);
  const next =
    getTokenMilestoneIndex(milestoneId) > getTokenMilestoneIndex(current)
      ? milestoneId
      : (current ?? milestoneId);

  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO app_settings (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  ).run(SETTINGS_KEY, JSON.stringify({ celebratedId: next }), now);

  return next;
}

const PLATFORM_KEY_ALIASES: Record<string, string> = {
  claude: "claude-sdk",
  codex: "codex-app",
};

function normalizeMilestonePlatformKey(runtime: string): string {
  return PLATFORM_KEY_ALIASES[runtime] ?? runtime;
}

function hasTable(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return Boolean(row);
}

export function getTokenMilestones(db: DatabaseSync): TokenMilestonesResponse {
  const includeExternal = hasTable(db, "usage_external");

  const mergedPlatforms = new Map<
    string,
    { runtime: string; input: number; output: number; tokens: number }
  >();
  const addPlatformRows = (
    rows: Array<{ runtime: string; input: number; output: number; tokens: number }>
  ) => {
    for (const row of rows) {
      const key = normalizeMilestonePlatformKey(row.runtime);
      const input = Number(row.input) || 0;
      const output = Number(row.output) || 0;
      const tokens = Number(row.tokens) || 0;
      const prev = mergedPlatforms.get(key);
      if (prev) {
        prev.input += input;
        prev.output += output;
        prev.tokens += tokens;
      } else {
        mergedPlatforms.set(key, { runtime: key, input, output, tokens });
      }
    }
  };

  const internalPlatformRows = db
    .prepare(
      `SELECT runtime,
              COALESCE(SUM(input), 0) AS input,
              COALESCE(SUM(output), 0) AS output,
              COALESCE(SUM(input + output), 0) AS tokens
       FROM token_usage
       GROUP BY runtime`
    )
    .all() as Array<{ runtime: string; input: number; output: number; tokens: number }>;
  addPlatformRows(internalPlatformRows);

  if (includeExternal) {
    const externalPlatformRows = db
      .prepare(
        `SELECT source AS runtime,
                COALESCE(SUM(input), 0) AS input,
                COALESCE(SUM(output), 0) AS output,
                COALESCE(SUM(input + output), 0) AS tokens
         FROM usage_external
         GROUP BY source`
      )
      .all() as Array<{ runtime: string; input: number; output: number; tokens: number }>;
    addPlatformRows(externalPlatformRows);
  }

  const platformRows = [...mergedPlatforms.values()].sort(
    (a, b) => b.tokens - a.tokens || a.runtime.localeCompare(b.runtime)
  );

  let totalTokens = 0;
  let totalInput = 0;
  let totalOutput = 0;
  for (const row of platformRows) {
    totalInput += row.input;
    totalOutput += row.output;
    totalTokens += row.tokens;
  }

  const platforms: PlatformTokenTotal[] = platformRows
    .filter((row) => row.tokens > 0)
    .map((row) => ({
      runtime: row.runtime,
      label: formatRuntimePlatformLabel(row.runtime),
      tokens: row.tokens,
      input: row.input,
      output: row.output,
      share: totalTokens > 0 ? row.tokens / totalTokens : 0,
    }));

  const ladder = buildTokenMilestones(totalTokens);
  const achievedAtById = new Map<TokenMilestoneId, string>();
  const unlockedDefs = ladder.filter((m) => totalTokens >= m.threshold);

  if (unlockedDefs.length > 0) {
    let running = 0;
    let nextIdx = 0;
    const stmt = includeExternal
      ? db.prepare(
          `SELECT at, (input + output) AS delta, 0 AS src_order, rowid AS sort_id
           FROM token_usage
           UNION ALL
           SELECT at, (input + output) AS delta, 1 AS src_order, id AS sort_id
           FROM usage_external
           ORDER BY at ASC, src_order ASC, sort_id ASC`
        )
      : db.prepare(
          `SELECT at, (input + output) AS delta
           FROM token_usage
           ORDER BY at ASC, rowid ASC`
        );
    for (const row of stmt.iterate() as Iterable<{ at: string; delta: number }>) {
      const delta = Number(row.delta) || 0;
      if (delta <= 0) continue;
      running += delta;
      while (nextIdx < unlockedDefs.length && running >= unlockedDefs[nextIdx].threshold) {
        achievedAtById.set(unlockedDefs[nextIdx].id, String(row.at));
        nextIdx += 1;
      }
      if (nextIdx >= unlockedDefs.length) break;
    }
  }

  const milestones: TokenMilestoneStatus[] = ladder.map((def) => {
    const unlocked = totalTokens >= def.threshold;
    return {
      id: def.id,
      threshold: def.threshold,
      unlocked,
      achievedAt: unlocked ? (achievedAtById.get(def.id) ?? null) : null,
    };
  });

  const highestUnlockedId =
    unlockedDefs.length > 0 ? unlockedDefs[unlockedDefs.length - 1].id : null;
  const celebratedId = readCelebratedId(db);

  // Rolling 14-day daily pace for gentle ETA estimation on the next locked milestone
  const nowMs = Date.now();
  const windowDays = 14;
  const sinceIso = new Date(nowMs - windowDays * 86_400_000).toISOString();
  const recentRow = (includeExternal
    ? db
        .prepare(
          `SELECT COALESCE(SUM(delta), 0) AS recentTokens,
                  MIN(at) AS firstAt
           FROM (
             SELECT at, (input + output) AS delta FROM token_usage WHERE at >= ?
             UNION ALL
             SELECT at, (input + output) AS delta FROM usage_external WHERE at >= ?
           )`
        )
        .get(sinceIso, sinceIso)
    : db
        .prepare(
          `SELECT COALESCE(SUM(input + output), 0) AS recentTokens,
                  MIN(at) AS firstAt
           FROM token_usage
           WHERE at >= ?`
        )
        .get(sinceIso)) as { recentTokens: number; firstAt: string | null } | undefined;

  let recentDailyAverage = 0;
  const recentTokens = Number(recentRow?.recentTokens) || 0;
  if (recentTokens > 0) {
    const firstMs = recentRow?.firstAt ? Date.parse(recentRow.firstAt) : nowMs;
    const elapsedDays = Number.isFinite(firstMs)
      ? Math.max(1, Math.min(windowDays, (nowMs - firstMs) / 86_400_000))
      : windowDays;
    recentDailyAverage = Math.round(recentTokens / elapsedDays);
  }

  return {
    totalTokens,
    totalInput,
    totalOutput,
    recentDailyAverage,
    platforms,
    milestones,
    highestUnlockedId,
    celebratedId,
  };
}
