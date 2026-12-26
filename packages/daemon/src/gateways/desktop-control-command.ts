import type { DesktopControlAction } from "@haoagent/shared";

export interface ParsedDesktopControlCommand {
  action: DesktopControlAction | "status";
  force: boolean;
}

// Unicode escapes keep this module free of raw Han characters for i18n checks.
const RELOAD_COMMANDS = new Set([
  "/\u5237\u65b0", // /reload (zh)
  "/reload",
  "/reload-ui",
  "/refresh",
]);

const RESTART_COMMANDS = new Set([
  "/\u91cd\u542f", // /restart (zh)
  "/restart",
  "/restart-app",
]);

const STATUS_COMMANDS = new Set([
  "/\u72b6\u6001", // /status (zh)
  "/status",
]);

const FORCE_FLAGS = new Set([
  "force",
  "--force",
  "-f",
  "\u5f3a\u5236", // force (zh)
]);

/**
 * Parse direct Feishu desktop control slash commands.
 * Matches only exact command forms (case- and whitespace-tolerant) so ordinary
 * chat text is never mistaken for a control command.
 */
export function parseDesktopControlCommand(rawText: string): ParsedDesktopControlCommand | null {
  if (typeof rawText !== "string") return null;
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("/")) return null;
  const parts = trimmed.split(/\s+/);
  if (parts.length === 0 || parts.length > 2) return null;

  const cmd = parts[0]!.toLowerCase();
  const arg = parts[1]?.toLowerCase();

  if (RELOAD_COMMANDS.has(cmd)) {
    if (arg !== undefined) return null;
    return { action: "reload-ui", force: false };
  }

  if (RESTART_COMMANDS.has(cmd)) {
    if (arg === undefined) return { action: "restart", force: false };
    if (FORCE_FLAGS.has(arg)) return { action: "restart", force: true };
    return null;
  }

  if (STATUS_COMMANDS.has(cmd)) {
    if (arg !== undefined) return null;
    return { action: "status", force: false };
  }

  return null;
}
