import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type KnownAgentId = "codex" | "claude" | "opencode" | "pi" | "dsh" | "antigravity" | "cursor" | "agents";

export interface AgentPathOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
}

function getEnv(env: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32") return env[key]?.trim() || undefined;
  const actualKey = Object.keys(env).find((entry) => entry.toUpperCase() === key.toUpperCase());
  return actualKey ? env[actualKey]?.trim() || undefined : undefined;
}

function joinWith(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === "win32" ? path.win32.join(...parts) : path.posix.join(...parts);
}

function resolveWith(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === "win32" ? path.win32.resolve(...parts) : path.posix.resolve(...parts);
}

function dirnameWith(platform: NodeJS.Platform, target: string): string {
  return platform === "win32" ? path.win32.dirname(target) : path.posix.dirname(target);
}

export interface OpenCodeDirs {
  dataDir: string;
  configDir: string;
  stateDir: string;
  cacheDir: string;
  /** Ordered candidate data roots (primary XDG/platform first, legacy ~/.local/share fallback last). */
  dataDirCandidates: string[];
  /** Ordered candidate config roots. */
  configDirCandidates: string[];
  /** Ordered candidate cache roots. */
  cacheDirCandidates: string[];
}

export function resolveOpenCodeDirs(options: AgentPathOptions = {}): OpenCodeDirs {
  const { env = process.env, platform = process.platform, home = os.homedir() } = options;
  const xdgData = getEnv(env, "XDG_DATA_HOME", platform);
  const xdgConfig = getEnv(env, "XDG_CONFIG_HOME", platform);
  const xdgState = getEnv(env, "XDG_STATE_HOME", platform);
  const xdgCache = getEnv(env, "XDG_CACHE_HOME", platform);
  const appData = getEnv(env, "APPDATA", platform);
  const localAppData = getEnv(env, "LOCALAPPDATA", platform);

  const fallbackData = joinWith(platform, home, ".local", "share", "opencode");
  const fallbackConfig = joinWith(platform, home, ".config", "opencode");
  const fallbackState = joinWith(platform, home, ".local", "state", "opencode");
  const fallbackCache = joinWith(platform, home, ".cache", "opencode");

  const dedupe = (list: Array<string | undefined>): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of list) {
      if (!raw) continue;
      const norm = resolveWith(platform, raw);
      const key = platform === "win32" ? norm.toLowerCase() : norm;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(norm);
    }
    return out;
  };

  const dataDirCandidates = xdgData
    ? [resolveWith(platform, joinWith(platform, xdgData, "opencode"))]
    : dedupe([
        platform === "win32" && localAppData ? joinWith(platform, localAppData, "opencode") : undefined,
        platform === "win32" && appData ? joinWith(platform, appData, "opencode") : undefined,
        fallbackData,
      ]);
  const configDirCandidates = xdgConfig
    ? [resolveWith(platform, joinWith(platform, xdgConfig, "opencode"))]
    : dedupe([
        platform === "win32" && appData ? joinWith(platform, appData, "opencode") : undefined,
        platform === "darwin" ? joinWith(platform, home, "Library", "Application Support", "opencode") : undefined,
        fallbackConfig,
      ]);
  const cacheDirCandidates = xdgCache
    ? [resolveWith(platform, joinWith(platform, xdgCache, "opencode"))]
    : dedupe([
        platform === "win32" && localAppData ? joinWith(platform, localAppData, "opencode", "cache") : undefined,
        platform === "darwin" ? joinWith(platform, home, "Library", "Caches", "opencode") : undefined,
        fallbackCache,
      ]);

  const dataDir = dataDirCandidates[0] ?? fallbackData;
  const configDir = configDirCandidates[0] ?? fallbackConfig;
  const stateDir = xdgState
    ? joinWith(platform, xdgState, "opencode")
    : platform === "win32" && localAppData
      ? joinWith(platform, localAppData, "opencode", "state")
      : fallbackState;
  const cacheDir = cacheDirCandidates[0] ?? fallbackCache;

  return { dataDir, configDir, stateDir, cacheDir, dataDirCandidates, configDirCandidates, cacheDirCandidates };
}

export function resolveAgentHome(agent: KnownAgentId, options: AgentPathOptions = {}): string {
  const { env = process.env, platform = process.platform, home = os.homedir() } = options;
  switch (agent) {
    case "codex":
      return resolveWith(platform, getEnv(env, "CODEX_HOME", platform) || joinWith(platform, home, ".codex"));
    case "claude":
      return resolveWith(platform, getEnv(env, "CLAUDE_CONFIG_DIR", platform) || joinWith(platform, home, ".claude"));
    case "dsh":
      return resolveWith(platform, getEnv(env, "DSH_HOME", platform) || joinWith(platform, home, ".dsh"));
    case "pi":
      return resolveWith(platform, getEnv(env, "PI_CODING_AGENT_DIR", platform) || joinWith(platform, home, ".pi", "agent"));
    case "antigravity":
      return resolveWith(
        platform,
        getEnv(env, "ANTIGRAVITY_CLI_HOME", platform) ||
          getEnv(env, "ANTIGRAVITY_APP_DATA_DIR", platform) ||
          joinWith(platform, home, ".gemini", "antigravity-cli"),
      );
    case "opencode": {
      // OpenCode data may live in any platform candidate (LOCALAPPDATA / APPDATA /
      // legacy ~/.local/share). Return the parent of the candidate that actually
      // contains opencode.db so history indexing finds it, falling back to primary.
      const dirs = resolveOpenCodeDirs(options);
      const existing = dirs.dataDirCandidates.find((dir) => {
        try {
          return existsSync(joinWith(platform, dir, "opencode.db"));
        } catch {
          return false;
        }
      });
      return dirnameWith(platform, existing ?? dirs.dataDir);
    }
    case "cursor":
      return resolveWith(platform, getEnv(env, "CURSOR_CONFIG_DIR", platform) || joinWith(platform, home, ".cursor"));
    case "agents":
      return resolveWith(platform, joinWith(platform, home, ".agents"));
  }
}

function basenameWith(platform: NodeJS.Platform, target: string): string {
  return platform === "win32" ? path.win32.basename(target) : path.posix.basename(target);
}

export interface AntigravityDataDir {
  kind: "app" | "cli";
  dir: string;
}

/**
 * Discovers Antigravity Desktop App (`antigravity`) and CLI (`antigravity-cli`) data directories
 * across Windows/macOS/Linux while honoring explicit environment overrides.
 */
export function resolveAntigravityDataDirs(options: AgentPathOptions = {}): AntigravityDataDir[] {
  const { env = process.env, platform = process.platform, home = os.homedir() } = options;
  const explicitApp =
    getEnv(env, "ANTIGRAVITY_DATA_DIR", platform) ||
    getEnv(env, "ANTIGRAVITY_APP_DATA_DIR", platform);
  const explicitCli =
    getEnv(env, "ANTIGRAVITY_CLI_DATA_DIR", platform) ||
    getEnv(env, "ANTIGRAVITY_CLI_HOME", platform);

  const out: AntigravityDataDir[] = [];
  const seen = new Set<string>();
  const add = (kind: "app" | "cli", raw: string) => {
    const resolved = resolveWith(platform, raw);
    const key = pathDedupeKey(resolved, platform);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ kind, dir: resolved });
  };

  if (explicitApp || explicitCli) {
    if (explicitApp) {
      const appResolved = resolveWith(platform, explicitApp);
      const base = basenameWith(platform, appResolved).toLowerCase();
      add(base === "antigravity-cli" ? "cli" : "app", appResolved);
      if (!explicitCli && base === "antigravity") {
        add("cli", joinWith(platform, dirnameWith(platform, appResolved), "antigravity-cli"));
      } else if (base === "antigravity-cli") {
        add("app", joinWith(platform, dirnameWith(platform, appResolved), "antigravity"));
      }
    }
    if (explicitCli) {
      const cliResolved = resolveWith(platform, explicitCli);
      const base = basenameWith(platform, cliResolved).toLowerCase();
      add("cli", cliResolved);
      if (!explicitApp && base === "antigravity-cli") {
        add("app", joinWith(platform, dirnameWith(platform, cliResolved), "antigravity"));
      }
    }
    return out.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "app" ? -1 : 1));
  }

  if (!home || !home.trim()) return [];
  add("app", joinWith(platform, home, ".gemini", "antigravity"));
  add("cli", joinWith(platform, home, ".gemini", "antigravity-cli"));
  return out;
}

export function resolveAgentSkillDirs(options: AgentPathOptions = {}): Array<{ id: string; dir: string; source: string }> {
  const { env = process.env, platform = process.platform, home = os.homedir() } = options;
  const claudeDir = resolveAgentHome("claude", options);
  const codexDir = resolveAgentHome("codex", options);
  const cursorDir = resolveAgentHome("cursor", options);
  const agyCliDir = resolveAgentHome("antigravity", options);
  const agyDesktopDir = joinWith(platform, home, ".gemini", "antigravity");
  const agentsDir = resolveAgentHome("agents", options);
  return [
    { id: "agents", dir: joinWith(platform, agentsDir, "skills"), source: "~/.agents/skills" },
    { id: "claude", dir: joinWith(platform, claudeDir, "skills"), source: getEnv(env, "CLAUDE_CONFIG_DIR", platform) ? claudeDir : "~/.claude/skills" },
    { id: "codex", dir: joinWith(platform, codexDir, "skills"), source: getEnv(env, "CODEX_HOME", platform) ? codexDir : "~/.codex/skills" },
    { id: "cursor", dir: joinWith(platform, cursorDir, "skills"), source: "~/.cursor/skills" },
    { id: "antigravity-cli", dir: joinWith(platform, agyCliDir, "skills"), source: "~/.gemini/antigravity-cli/skills" },
    { id: "antigravity", dir: joinWith(platform, agyDesktopDir, "skills"), source: "~/.gemini/antigravity/skills" },
  ];
}

export function resolveClaudeJsonPath(options: AgentPathOptions = {}): string {
  const { env = process.env, platform = process.platform, home = os.homedir() } = options;
  const claudeDir = getEnv(env, "CLAUDE_CONFIG_DIR", platform);
  if (claudeDir) return joinWith(platform, claudeDir, ".claude.json");
  return joinWith(platform, home, ".claude.json");
}

export function pathDedupeKey(filePath: string, platform: NodeJS.Platform = process.platform): string {
  const normalized = platform === "win32" ? path.win32.normalize(filePath) : path.posix.normalize(filePath);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

/**
 * Expands a leading `~/` (or bare `~`) against the given home directory, mirroring the
 * remote `~/` handling in `workspace-fs.ts` and the local expansion in `ssh-auth.ts`.
 * Paths without a tilde prefix are returned unchanged. `~user` forms are not expanded.
 */
export function expandHomePath(filePath: string, home: string = os.homedir(), platform: NodeJS.Platform = process.platform): string {
  const trimmed = filePath.trim();
  if (trimmed === "~") return home;
  if (!/^~[\\/]/.test(trimmed)) return filePath;
  const rest = trimmed.slice(2);
  return rest ? joinWith(platform, home, rest) : home;
}
