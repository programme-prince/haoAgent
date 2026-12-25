import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  REARVIEW_WAYPOINTS,
  type RearviewOutcome,
  type RearviewPublicEntry,
  type RearviewWaypoint,
} from "@haoagent/shared";

export { REARVIEW_WAYPOINTS, type RearviewWaypoint, type RearviewOutcome };

const WAYPOINT_SET = new Set<string>(REARVIEW_WAYPOINTS);
const OUTCOME_RANK: Record<RearviewOutcome, number> = { "?": 0, "✓": 1, "!": 2 };
const MAX_TAIL_LINES = 2000;

export interface RearviewEntry {
  atMinute: string;
  runId: string;
  waypoints: Array<{ name: RearviewWaypoint; failed?: boolean }>;
  outcome: RearviewOutcome;
  /** Local-only metadata stripped during public snapshot export. */
  localChannelId?: string;
}

function formatMinuteIso(date = new Date()): string {
  return `${date.toISOString().slice(0, 16)}Z`;
}

function monthFileName(date = new Date()): string {
  return `${date.toISOString().slice(0, 7)}.jsonl`;
}

function isValidMonth(month: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(month);
}

/**
 * Privacy-safe, fail-closed operational footprint ledger inspired by Alma Rearview.
 * Writes append-only monthly JSONL files under `<baseDir>/YYYY-MM.jsonl`.
 */
export class RearviewLedger {
  private readonly dir: string;
  private readonly active = new Map<string, { entry: RearviewEntry; startedAt: number }>();

  constructor(baseDir: string) {
    this.dir = baseDir;
  }

  private pruneStaleActive(nowMs: number): void {
    const maxAgeMs = 60 * 60 * 1000;
    for (const [id, item] of this.active.entries()) {
      if (nowMs - item.startedAt > maxAgeMs) this.active.delete(id);
    }
  }

  startRun(localChannelId?: string, now = new Date()): string {
    this.pruneStaleActive(now.getTime());
    const runId = `rv_${crypto.randomBytes(4).toString("hex")}`;
    this.active.set(runId, {
      startedAt: now.getTime(),
      entry: {
        atMinute: formatMinuteIso(now),
        runId,
        waypoints: [],
        outcome: "?",
        ...(localChannelId ? { localChannelId } : {}),
      },
    });
    return runId;
  }

  recordWaypoint(runId: string, rawName: string, failed = false): boolean {
    const entry = this.active.get(runId)?.entry;
    if (!entry) return false;
    if (!WAYPOINT_SET.has(rawName)) {
      return false;
    }
    const name = rawName as RearviewWaypoint;
    const existing = entry.waypoints.find((w) => w.name === name);
    if (existing) {
      if (failed) existing.failed = true;
    } else {
      entry.waypoints.push({ name, ...(failed ? { failed: true } : {}) });
    }
    if (failed) {
      entry.outcome = "!";
    }
    return true;
  }

  setOutcome(runId: string, outcome: RearviewOutcome): void {
    const entry = this.active.get(runId)?.entry;
    if (!entry) return;
    if (OUTCOME_RANK[outcome] > OUTCOME_RANK[entry.outcome]) {
      entry.outcome = outcome;
    }
  }

  commitRun(runId: string, now = new Date()): string | null {
    const entry = this.active.get(runId)?.entry;
    if (!entry) return null;
    this.active.delete(runId);
    fs.mkdirSync(this.dir, { recursive: true });
    const filePath = path.join(this.dir, monthFileName(now));
    fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, "utf8");
    return this.formatPublicLine(entry);
  }

  discardRun(runId: string): void {
    this.active.delete(runId);
  }

  formatPublicLine(entry: RearviewEntry): string {
    const chain = entry.waypoints
      .map((w) => (w.failed ? `${w.name}!` : w.name))
      .join(">");
    return `${entry.atMinute}  ${entry.runId}  ${chain || "turn"} ${entry.outcome}`;
  }

  listAvailableMonths(): string[] {
    if (!fs.existsSync(this.dir)) return [];
    try {
      return fs
        .readdirSync(this.dir)
        .filter((name) => /^\d{4}-(0[1-9]|1[0-2])\.jsonl$/.test(name))
        .map((name) => name.slice(0, 7))
        .sort((a, b) => b.localeCompare(a));
    } catch {
      return [];
    }
  }

  exportRecentPublicLines(limit = 20, now = new Date()): string[] {
    const safeLimit = Number.isFinite(limit) ? Math.min(200, Math.max(1, Math.floor(limit))) : 20;
    const filePath = path.join(this.dir, monthFileName(now));
    if (!fs.existsSync(filePath)) return [];
    const lines = fs
      .readFileSync(filePath, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-safeLimit);
    const out: string[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as RearviewEntry;
        out.push(this.formatPublicLine(parsed));
      } catch {
        // Ignore malformed lines.
      }
    }
    return out;
  }

  /**
   * Returns structured public entries (newest first) with `localChannelId` stripped.
   */
  exportRecentEntries(options?: {
    limit?: number;
    month?: string;
    outcome?: RearviewOutcome;
    waypoint?: string;
    now?: Date;
  }): RearviewPublicEntry[] {
    const safeLimit = Number.isFinite(options?.limit)
      ? Math.min(500, Math.max(1, Math.floor(options!.limit!)))
      : 50;
    const month = options?.month?.trim();
    if (month && !isValidMonth(month)) {
      throw new Error("Invalid month format (expected YYYY-MM)");
    }
    const targetFile = month ? `${month}.jsonl` : monthFileName(options?.now ?? new Date());
    const filePath = path.join(this.dir, targetFile);
    if (!fs.existsSync(filePath)) return [];

    const lines = fs
      .readFileSync(filePath, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-MAX_TAIL_LINES);

    const out: RearviewPublicEntry[] = [];
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(lines[i]) as RearviewEntry;
        if (!parsed || typeof parsed.runId !== "string" || !Array.isArray(parsed.waypoints)) continue;
        if (options?.outcome && parsed.outcome !== options.outcome) continue;
        if (options?.waypoint && !parsed.waypoints.some((w) => w.name === options.waypoint)) continue;
        out.push({
          atMinute: parsed.atMinute,
          runId: parsed.runId,
          waypoints: parsed.waypoints
            .filter((w) => WAYPOINT_SET.has(w.name))
            .map((w) => ({ name: w.name, ...(w.failed ? { failed: true } : {}) })),
          outcome: parsed.outcome,
        });
        if (out.length >= safeLimit) break;
      } catch {
        // Ignore malformed lines.
      }
    }
    return out;
  }
}
