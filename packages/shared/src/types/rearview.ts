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

export interface RearviewPublicEntry {
  atMinute: string;
  runId: string;
  waypoints: Array<{ name: RearviewWaypoint; failed?: boolean }>;
  outcome: RearviewOutcome;
}
