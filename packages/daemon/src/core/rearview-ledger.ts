import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Closed waypoint vocabulary (fail-closed). Custom tool/MCP/skill/bot names MUST
 * collapse into these family tokens; prompts, file paths, errors, and identities
 * are never recorded.
 */
export const REARVIEW_WAYPOINTS = [
  "turn",
  "ref",
  "mcp",
  "skill",
  "worktree",
  "browser",
  "subsession",
  "approval",
  "provider",
  "board",
  "plan",
  "hook",
  "relay",
] as const;

export type RearviewWaypoint = (typeof REARVIEW_WAYPOINTS)[number];
export type RearviewOutcome = "?" | "✓" | "!";

const WAYPOINT_SET = new Set<string>(REARVIEW_WAYPOINTS);
const OUTCOME_RANK: Record<RearviewOutcome, number> = { "?": 0, "✓": 1, "!": 2 };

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
      // Fail-closed: silently drop non-vocabulary strings (paths, prompts, custom names).
      return false;
    }
    const name = rawName as RearviewWaypoint;
    const existing = entry.waypoints.find((w) => w.name === name);
    if (existing) {
      // Failure marks only escalate (never erased by a later retry).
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
    // Outcome rank only increases: `?` -> `✓` -> `!`.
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

  formatPublicLine(entry: RearviewEntry): string {
    const chain = entry.waypoints
      .map((w) => (w.failed ? `${w.name}!` : w.name))
      .join(">");
    return `${entry.atMinute}  ${entry.runId}  ${chain || "turn"} ${entry.outcome}`;
  }

  /**
   * Exports recent entries with local-only channel identifiers completely stripped.
   */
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
}
