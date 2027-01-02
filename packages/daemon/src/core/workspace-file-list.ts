import path from "node:path";
import type { WorkspaceFileListEntry } from "@haoagent/shared";
import type { WorkspaceFs } from "./workspace-fs.js";

export const WORKSPACE_ALWAYS_IGNORED: ReadonlySet<string> = new Set([
  ".git", "node_modules", "__pycache__", ".next", ".turbo", "dist", "build",
]);
/** Hard ceiling on visited dirents so a filtered query can never walk an unbounded tree forever. */
const MAX_SCANNED_ENTRIES = 200_000;
/** Soft wall-clock budget so a huge local tree or slow SSH scan still returns a partial list promptly. */
const DEFAULT_TIME_BUDGET_MS = 10_000;

/** Regex-free trailing slash trim (avoids CodeQL js/polynomial-redos on repeated '/'). */
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

interface IgnoreRule {
  pattern: string;
  regex: RegExp;
  negated: boolean;
  directoryOnly: boolean;
  anchored: boolean;
  base: string;
}

function parseIgnoreFile(content: string, base: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    let negated = false;
    if (line.startsWith("!")) {
      negated = true;
      line = line.slice(1);
    } else if (line.startsWith("\\#") || line.startsWith("\\!")) {
      // Escaped leading `#` or `!` is a literal pattern character, not a comment / negation marker.
      line = line.slice(1);
    }
    if (!line) continue;
    const directoryOnly = line.endsWith("/");
    if (directoryOnly) line = line.slice(0, -1);
    const anchored = line.startsWith("/");
    if (anchored) line = line.slice(1);
    if (!line) continue;
    const pattern = line.replace(/\\/g, "/");
    let regex: RegExp;
    try {
      regex = globToRegExp(pattern);
    } catch {
      // A malformed character class must not disable the rest of the .gitignore file.
      continue;
    }
    rules.push({ pattern, regex, negated, directoryOnly, anchored, base });
  }
  return rules;
}

export function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          source += "(?:.*/)?";
          i += 2;
        } else {
          source += ".*";
          i += 1;
        }
      } else {
        source += "[^/]*";
      }
    } else if (ch === "?") {
      source += "[^/]";
    } else if (ch === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end > i) {
        source += pattern.slice(i, end + 1);
        i = end;
      } else source += "\\[";
    } else {
      source += /[.+^${}()|\\]/.test(ch) ? `\\${ch}` : ch;
    }
  }
  return new RegExp(`^${source}$`, "i");
}

function ruleMatches(rule: IgnoreRule, relPath: string, isDirectory: boolean): boolean {
  if (rule.directoryOnly && !isDirectory) return false;
  const relativeToRule = path.posix.relative(rule.base, relPath).replace(/\\/g, "/");
  if (!relativeToRule || relativeToRule.startsWith("../") || relativeToRule === "..") return false;
  // Patterns without a slash (or anchored with `/`) match on the basename / rule-relative path;
  // patterns containing a slash otherwise match against the rule-relative path.
  const candidates = rule.anchored || !rule.pattern.includes("/")
    ? [rule.anchored ? relativeToRule : path.posix.basename(relativeToRule)]
    : [relativeToRule];
  return candidates.some(candidate => rule.regex.test(candidate));
}

async function readIgnoreRules(fsImpl: WorkspaceFs, dir: string, relativeDir: string): Promise<IgnoreRule[]> {
  try {
    const ignorePath = fsImpl.kind === "remote" ? path.posix.join(dir, ".gitignore") : path.join(dir, ".gitignore");
    const content = (await fsImpl.readFile(ignorePath)).toString("utf8");
    return parseIgnoreFile(content, relativeDir);
  } catch {
    return [];
  }
}

export interface WorkspaceFileListOptions {
  maxResults?: number;
  query?: string;
  /** Internal soft time budget (ms); not exposed on the HTTP route. */
  timeBudgetMs?: number;
}

export async function listWorkspaceFiles(
  fsImpl: WorkspaceFs,
  rootDir: string,
  options: WorkspaceFileListOptions = {},
): Promise<{ files: WorkspaceFileListEntry[]; truncated: boolean }> {
  const maxResults = Math.max(1, Math.min(options.maxResults ?? 5_000, 20_000));
  const query = options.query?.trim().toLowerCase();
  const deadline = Date.now() + Math.max(0, options.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS);
  const files: WorkspaceFileListEntry[] = [];
  let truncated = false;
  let scanned = 0;
  // Resolve the root first so a symlinked workspace root lists its target, matching workspace reads.
  let root: string;
  try {
    root = fsImpl.kind === "remote" ? stripTrailingSlashes(rootDir) || "/" : await fsImpl.realpath(rootDir);
  } catch {
    return { files: [], truncated: false };
  }
  const pending: Array<{ absDir: string; relDir: string; inherited: IgnoreRule[] }> = [{ absDir: root, relDir: "", inherited: [] }];

  scan: while (pending.length && files.length < maxResults) {
    if (Date.now() >= deadline) {
      truncated = true;
      break;
    }
    const current = pending.pop()!;
    let entries;
    try {
      entries = await fsImpl.readdir(current.absDir);
    } catch {
      continue;
    }
    // Skip the extra .gitignore read (a SFTP round-trip on remote hosts) when the directory has none.
    const localRules = entries.some(entry => entry.name === ".gitignore")
      ? await readIgnoreRules(fsImpl, current.absDir, current.relDir)
      : [];
    const rules = [...current.inherited, ...localRules];
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    for (const [entryIndex, entry] of entries.entries()) {
      if (files.length >= maxResults) {
        truncated = entryIndex < entries.length;
        break;
      }
      if (scanned >= MAX_SCANNED_ENTRIES) {
        truncated = true;
        break scan;
      }
      if ((scanned & 255) === 0 && Date.now() >= deadline) {
        truncated = true;
        break scan;
      }
      scanned += 1;
      if (!entry.name || entry.name === "." || entry.name === ".." || entry.name.includes("/") || entry.name.includes("\\")) continue;
      if (WORKSPACE_ALWAYS_IGNORED.has(entry.name)) continue;
      // Never follow symlinks while walking: a link inside the workspace may point outside it.
      if (entry.isSymbolicLink) continue;
      const relPath = current.relDir ? `${current.relDir}/${entry.name}` : entry.name;
      const ignored = rules.reduce((value, rule) => ruleMatches(rule, relPath, entry.isDirectory) ? !rule.negated : value, false);
      if (ignored) continue;
      if (entry.isDirectory) {
        const absDir = fsImpl.kind === "remote"
          ? path.posix.join(current.absDir, entry.name)
          : path.join(current.absDir, entry.name);
        pending.push({ absDir, relDir: relPath, inherited: rules });
        continue;
      }
      if (!entry.isDirectory && (!query || relPath.toLowerCase().includes(query))) {
        files.push({ path: relPath, name: entry.name });
      }
    }
  }
  if (pending.length > 0) truncated = true;
  files.sort((a, b) => a.path.localeCompare(b.path, undefined, { sensitivity: "base" }));
  return { files, truncated };
}
