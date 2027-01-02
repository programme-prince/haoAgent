import path from "node:path";
import type { WorkspaceFileListEntry } from "@haoagent/shared";
import type { WorkspaceFs } from "./workspace-fs.js";

const ALWAYS_IGNORED = new Set([".git", "node_modules", "__pycache__", ".next", ".turbo", "dist", "build"]);
/** Hard ceiling on visited dirents so a filtered query can never walk an unbounded tree forever. */
const MAX_SCANNED_ENTRIES = 200_000;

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
    if (!line || line.startsWith("\\#")) continue;
    let negated = false;
    if (line.startsWith("!")) {
      negated = true;
      line = line.slice(1);
    }
    if (!line || line.startsWith("#")) continue;
    const directoryOnly = line.endsWith("/");
    if (directoryOnly) line = line.slice(0, -1);
    const anchored = line.startsWith("/");
    if (anchored) line = line.slice(1);
    if (!line) continue;
    const pattern = line.replace(/\\/g, "/");
    rules.push({ pattern, regex: globToRegExp(pattern), negated, directoryOnly, anchored, base });
  }
  return rules;
}

function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i += 1;
        source += ".*";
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
}

export async function listWorkspaceFiles(
  fsImpl: WorkspaceFs,
  rootDir: string,
  options: WorkspaceFileListOptions = {},
): Promise<{ files: WorkspaceFileListEntry[]; truncated: boolean }> {
  const maxResults = Math.max(1, Math.min(options.maxResults ?? 5_000, 20_000));
  const query = options.query?.trim().toLowerCase();
  const files: WorkspaceFileListEntry[] = [];
  let truncated = false;
  let scanned = 0;
  // Resolve the root first so a symlinked workspace root lists its target, matching workspace reads.
  let root: string;
  try {
    root = fsImpl.kind === "remote" ? rootDir.replace(/\/+$/, "") || "/" : await fsImpl.realpath(rootDir);
  } catch {
    return { files: [], truncated: false };
  }
  const pending: Array<{ absDir: string; relDir: string; inherited: IgnoreRule[] }> = [{ absDir: root, relDir: "", inherited: [] }];

  while (pending.length && files.length < maxResults && scanned <= MAX_SCANNED_ENTRIES) {
    const current = pending.pop()!;
    const localRules = await readIgnoreRules(fsImpl, current.absDir, current.relDir);
    const rules = [...current.inherited, ...localRules];
    let entries;
    try {
      entries = await fsImpl.readdir(current.absDir);
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    for (const [entryIndex, entry] of entries.entries()) {
      if (files.length >= maxResults) {
        truncated = entryIndex < entries.length;
        break;
      }
      scanned += 1;
      if (scanned > MAX_SCANNED_ENTRIES) break;
      if (!entry.name || entry.name === "." || entry.name === ".." || entry.name.includes("/") || entry.name.includes("\\")) continue;
      if (ALWAYS_IGNORED.has(entry.name)) continue;
      // Never follow symlinks while walking: a link inside the workspace may point outside it.
      if (entry.isSymbolicLink) continue;
      const relPath = current.relDir ? `${current.relDir}/${entry.name}` : entry.name;
      const ignored = rules.reduce((value, rule) => ruleMatches(rule, relPath, entry.isDirectory) ? !rule.negated : value, false);
      if (ignored) continue;
      if (entry.isDirectory) {
        pending.push({
          absDir: fsImpl.kind === "remote" ? `${current.absDir}/${entry.name}` : path.join(current.absDir, entry.name),
          relDir: relPath,
          inherited: rules,
        });
        continue;
      }
      if (!entry.isDirectory && (!query || relPath.toLowerCase().includes(query))) {
        files.push({ path: relPath, name: entry.name });
      }
    }
    if (scanned > MAX_SCANNED_ENTRIES) truncated = true;
  }
  files.sort((a, b) => a.path.localeCompare(b.path, undefined, { sensitivity: "base" }));
  return { files, truncated: truncated || scanned > MAX_SCANNED_ENTRIES || pending.length > 0 };
}
