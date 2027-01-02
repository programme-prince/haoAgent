import { CodedError } from "@haoagent/shared";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type {
  CreateBotSessionInput,
  GitChange,
  GitCommitEntry,
  GitCompareResult,
  GitRefList,
  GitWorkspace,
  RegisteredWorktree,
} from "@haoagent/shared";

import { parseGiteeRemote } from "./code-hosts/gitee/parser.js";
import { githubRepository } from "./github-read.js";

const run = promisify(execFile);
const BLAME_CACHE_MAX_ENTRIES = 200;
const blameCache = new Map<string, { head: string; mtimeMs: number; size: number; rows: GitBlameRow[] }>();

export interface GitBlameRow {
  line: number;
  oid: string;
  author: string;
  authorTime?: string;
  summary: string;
}

export function parseGitBlameOutput(output: string): GitBlameRow[] {
  const rows: GitBlameRow[] = [];
  let current: Partial<GitBlameRow> | undefined;
  const flush = () => {
    if (current?.line && current.oid) {
      rows.push({
        line: current.line,
        oid: current.oid,
        author: current.author || "",
        authorTime: current.authorTime,
        summary: current.summary || "",
      });
    }
  };
  for (const line of output.split(/\r?\n/)) {
    const header = line.match(/^([0-9a-f]{7,40}) \d+ (\d+)/);
    if (header) {
      flush();
      current = { oid: header[1], line: Number(header[2]) };
    } else if (current) {
      if (line.startsWith("author ")) current.author = line.slice(7);
      else if (line.startsWith("author-time ")) {
        const ts = Number(line.slice(12));
        if (Number.isFinite(ts) && ts > 0) {
          const date = new Date(ts * 1000);
          if (Number.isFinite(date.getTime())) current.authorTime = date.toISOString();
        }
      } else if (line.startsWith("summary ")) current.summary = line.slice(8);
    }
  }
  flush();
  return rows;
}
async function git(cwd: string, args: string[], maxBuffer = 8 * 1024 * 1024, timeoutMs?: number) {
  try {
    const pathspec = args[0] === "check-ignore" ? [] : ["--literal-pathspecs"];
    const defaultTimeout = args[0] === "worktree" && ["add", "remove"].includes(args[1]) ? 120000 : 15000;
    // A read-only diff can refresh index stat bytes after a restore, invalidating undo.
    const diffOptions = args[0] === "diff" ? ["-c", "diff.autoRefreshIndex=false"] : [];
    const { stdout } = await run("git", ["--no-optional-locks", ...pathspec, "-c", "core.fsmonitor=false", ...diffOptions, ...args], {
      cwd, windowsHide: true, maxBuffer, timeout: timeoutMs ?? defaultTimeout,
      env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout;
  } catch (error) {
    const e = error as { code?: string; stderr?: string };
    if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new CodedError("core.gitOutputTooLarge", undefined, 413);
    if (e.code === "ENOENT") {
      throw new CodedError(fs.existsSync(cwd) ? "core.gitBinaryNotFound" : "core.gitOrDirNotFound", undefined, 400);
    }
    if (e.stderr?.includes("not a git repository")) throw new CodedError("remote.localNotGitRepository", undefined, 400);
    throw new Error(e.stderr?.trim().slice(0, 500) || "Git 操作未完成");
  }
}

export function localDirectory(value: unknown) {
  if (typeof value !== "string" || !path.isAbsolute(value) || /^[/\\]{2}/.test(value) ||
      (process.platform === "win32" && !/^[a-z]:[/\\]/i.test(value))) throw new CodedError("core.selectLocalAbsDir", undefined, 400);
  const directory = fs.realpathSync.native(value);
  if (directory === path.parse(directory).root || !fs.statSync(directory).isDirectory()) throw new CodedError("core.selectValidProjectDir", undefined, 400);
  return directory;
}

async function repository(directory: string) {
  const root = path.normalize((await git(directory, ["rev-parse", "--show-toplevel"])).trimEnd());
  return { root, prefix: path.relative(root, directory).split(path.sep).join("/") };
}

export function containsDirectory(root: string, directory: string): boolean {
  const relative = path.relative(root, directory);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

async function registeredWorktrees(root: string): Promise<RegisteredWorktree[]> {
  const output = await git(root, ["worktree", "list", "--porcelain", "-z"]);
  return output.split("\0\0").flatMap((entry, index) => {
    const fields = entry.split("\0");
    if (!fields[0].startsWith("worktree ") || fields.includes("bare")) return [];
    const directory = path.normalize(fields[0].slice(9));
    const branch = fields.find(line => line.startsWith("branch refs/heads/"))?.slice(18) || "HEAD";
    return [{ path: directory, branch, main: index === 0, locked: fields.some(line => line === "locked" || line.startsWith("locked ")),
      missing: !fs.lstatSync(directory, { throwIfNoEntry: false }), detached: fields.includes("detached") }];
  });
}

export async function listRegisteredWorktrees(directory: string): Promise<{
  root: string;
  prefix: string;
  worktrees: RegisteredWorktree[];
}> {
  const { root, prefix } = await repository(directory);
  return { root, prefix, worktrees: await registeredWorktrees(root) };
}

function availableWorktrees(trees: RegisteredWorktree[], prefix: string): GitWorkspace["worktrees"] {
  return trees.flatMap(tree => {
    const directory = path.join(tree.path, prefix);
    return !tree.missing && fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()
      ? [{ path: directory, branch: tree.branch }] : [];
  });
}

export async function removeWorktree(directory: string, target: string, missing: boolean,
  withWorkspaceRemoval: (target: string, remove: () => Promise<void>) => Promise<void>) {
  const { root } = await repository(directory);
  const trees = await registeredWorktrees(root);
  const tree = path.isAbsolute(target) && trees.find(tree => !path.relative(tree.path, target));
  if (!tree) throw new CodedError("core.worktreeMissingOrForeign", undefined, 404);
  if (tree.main || containsDirectory(tree.path, directory)) throw new CodedError("core.worktreeDeleteMainBlocked", undefined, 400);
  if (tree.locked) throw new CodedError("core.worktreeLocked", undefined, 409);
  if (tree.detached) throw new CodedError("core.worktreeDetachedHead", undefined, 409);
  if (trees.some(other => other !== tree && containsDirectory(tree.path, other.path))) {
    throw new CodedError("core.worktreeHasNested", undefined, 409);
  }
  await withWorkspaceRemoval(tree.path, async () => {
    const targetStat = fs.lstatSync(tree.path, { throwIfNoEntry: false });
    if (missing !== !targetStat) throw new CodedError("core.worktreeStateChanged", undefined, 409);
    if (targetStat) {
      if (!targetStat.isDirectory()) throw new CodedError("core.worktreePathOccupied", undefined, 409);
      const { changes } = await status(tree.path, "");
      if (changes.length) throw new CodedError("core.worktreeHasDirtyFiles", undefined, 409);
    }
    await git(root, ["worktree", "remove", "--", tree.path]);
  });
  await pruneManagedWorktree(root, tree.path, trees);
}

/** Worktrees live in a hidden tool directory so they never mix with source folders. */
const WORKTREE_SEGMENTS = [".haoagent", "worktrees"];

function managedWorktreeRoot(projectDirectory: string) {
  return path.join(projectDirectory, ...WORKTREE_SEGMENTS);
}

/** Directory-level ignore rule, so no per-worktree rule piles up in .git/info/exclude. */
function directoryRule(root: string, directory: string) {
  return "/" + path.relative(root, directory).split(path.sep).join("/") + "/";
}

async function excludePath(root: string) {
  const args = ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"];
  return path.normalize((await git(root, args)).trimEnd());
}

async function appendExcludeRule(root: string, rule: string) {
  const exclude = await excludePath(root);
  const existing = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
  if (existing.split(/\r?\n/).includes(rule)) return false;
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  const separator = existing && !existing.endsWith("\n") ? "\n" : "";
  fs.appendFileSync(exclude, separator + rule + "\n");
  return true;
}

async function dropExcludeRule(root: string, rule: string) {
  try {
    const exclude = await excludePath(root);
    if (!fs.existsSync(exclude)) return;
    const current = fs.readFileSync(exclude, "utf8");
    const next = current.split(/(?<=\n)/).filter(line => line.replace(/\r?\n$/, "") !== rule).join("");
    if (next !== current) fs.writeFileSync(exclude, next);
  } catch {}
}

/** Drops the ignore rule and empty .haoagent/worktrees folders once the last worktree is gone. */
async function pruneManagedWorktree(root: string, treePath: string, trees: RegisteredWorktree[]) {
  const parent = path.dirname(treePath);
  if (path.basename(parent) !== WORKTREE_SEGMENTS[1] || path.basename(path.dirname(parent)) !== WORKTREE_SEGMENTS[0]) return;
  if (!containsDirectory(root, parent)) return;
  if (trees.some(tree => tree.path !== treePath && containsDirectory(parent, tree.path))) return;
  // Keep the ignore rule while the folder is still occupied (e.g. user files),
  // otherwise those files would suddenly surface as untracked in Git.
  try {
    fs.rmdirSync(parent);
  } catch {
    return;
  }
  await dropExcludeRule(root, directoryRule(root, parent));
  try {
    fs.rmdirSync(path.dirname(parent));
  } catch {}
}

async function addProjectWorktree(root: string, projectDirectory: string, branch: string) {
  const { root: projectRepo } = await repository(projectDirectory);
  const exclude = await excludePath(projectRepo);
  if (path.relative(root, projectRepo) && path.relative(exclude, await excludePath(root))) {
    throw new CodedError("core.worktreeDifferentRepo", undefined, 400);
  }

  let name = branch.replace(/[\/<>"|]/g, "-");
  if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) name = "-" + name;
  const parent = managedWorktreeRoot(projectDirectory);
  const target = path.join(parent, name);
  const relative = path.relative(projectDirectory, target).split(path.sep).join("/");
  const tracked = (await git(projectDirectory, ["ls-files", "-z", "--", ...WORKTREE_SEGMENTS])).split("\0");
  if (tracked.some(file => file === WORKTREE_SEGMENTS[0] || file === relative || file.startsWith(relative + "/"))) {
    throw new CodedError("core.worktreeTargetHasTracked", undefined, 409);
  }

  fs.mkdirSync(parent, { recursive: true });
  if (!fs.lstatSync(parent).isDirectory()) throw new CodedError("core.worktreeParentNotDir", undefined, 400);
  try {
    fs.mkdirSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new CodedError("core.worktreeTargetExists", { target }, 409);
    throw error;
  }

  const rule = directoryRule(projectRepo, parent);
  let addedRule = false;
  try {
    addedRule = await appendExcludeRule(projectRepo, rule);
    await git(projectDirectory, ["check-ignore", "-q", "--no-index", "--", relative + "/"]).catch(() => {
      throw new CodedError("core.worktreeNotIgnored", undefined, 400);
    });
    await git(root, ["worktree", "add", "-b", branch, "--", target, "HEAD"]);
    return target;
  } catch (error) {
    // Keep the exclusion if Git left files in the reserved directory.
    try {
      fs.rmdirSync(target);
      if (addedRule) await dropExcludeRule(projectRepo, rule);
    } catch {}
    throw error;
  }
}

export async function getGitUserIdentity(cwd?: string): Promise<{ name: string; email: string }> {
  const readConfig = async (key: string): Promise<string> => {
    if (cwd && fs.existsSync(cwd)) {
      const local = await git(cwd, ["config", "--get", key]).catch(() => "");
      if (local.trim()) return local.trim();
    }
    const globalVal = await git(process.cwd(), ["config", "--global", "--get", key]).catch(() => "");
    return globalVal.trim();
  };
  const [name, email] = await Promise.all([readConfig("user.name"), readConfig("user.email")]);
  return { name, email };
}

export async function fastForwardLocalBaseBranch(
  root: string
): Promise<{ updated: boolean; baseBranch?: string; reason?: string }> {
  const remoteHead = await git(root, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]).catch(() => "");
  const match = remoteHead.trim().match(/^refs\/remotes\/origin\/(.+)$/);
  let baseBranch = match?.[1] ?? "";
  if (!baseBranch) {
    for (const candidate of ["main", "master"]) {
      const exists = await git(root, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${candidate}`]).catch(() => "");
      if (exists.trim()) {
        baseBranch = candidate;
        break;
      }
    }
  }
  if (!baseBranch) return { updated: false, reason: "no-remote-base" };

  try {
    await git(root, ["fetch", "--no-tags", "origin", baseBranch], undefined, 15_000);
  } catch {
    return { updated: false, baseBranch, reason: "fetch-failed" };
  }

  const localRef = `refs/heads/${baseBranch}`;
  const remoteRef = `refs/remotes/origin/${baseBranch}`;
  const localHash = (await git(root, ["rev-parse", "--verify", "--quiet", localRef]).catch(() => "")).trim();
  const remoteHash = (await git(root, ["rev-parse", "--verify", "--quiet", remoteRef]).catch(() => "")).trim();
  if (!localHash || !remoteHash || localHash === remoteHash) {
    return { updated: false, baseBranch, reason: "up-to-date" };
  }

  // Only fast-forward when local base is a strict ancestor of remote base.
  const isAncestor = await git(root, ["merge-base", "--is-ancestor", localRef, remoteRef])
    .then(() => true)
    .catch(() => false);
  if (!isAncestor) {
    return { updated: false, baseBranch, reason: "diverged" };
  }

  const headRef = (await git(root, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => "")).trim();
  if (headRef === localRef) {
    const dirty = (await git(root, ["status", "--porcelain"]).catch(() => "dirty")).trim();
    if (dirty) {
      return { updated: false, baseBranch, reason: "dirty-worktree" };
    }
    await git(root, ["merge", "--ff-only", remoteRef]);
    return { updated: true, baseBranch };
  }

  // Moving the ref while the base branch is checked out in another linked
  // worktree corrupts that worktree (its index keeps the old tree). Skip.
  const worktreePath = (
    await git(root, ["for-each-ref", localRef, "--format=%(worktreepath)"]).catch(() => "")
  ).trim();
  if (worktreePath && path.resolve(worktreePath) !== path.resolve(root)) {
    return { updated: false, baseBranch, reason: "checked-out-elsewhere" };
  }

  await git(root, ["update-ref", localRef, remoteHash, localHash]);
  return { updated: true, baseBranch };
}

export async function resolveWorktree(
  directory: string,
  selection: NonNullable<CreateBotSessionInput["worktree"]>,
  dataDir: string,
  projectDirectory?: string,
  options?: { updateLocalBaseBranch?: boolean }
) {
  const { root, prefix } = await repository(directory);
  if ("path" in selection) {
    const tree = availableWorktrees(await registeredWorktrees(root), prefix).find(t => !path.relative(t.path, selection.path));
    if (!tree || !path.isAbsolute(selection.path)) throw new CodedError("core.worktreeMissingOrForeign", undefined, 404);
    return { directory: localDirectory(tree.path), branch: tree.branch, created: false };
  }
  const { branch } = selection;
  if (branch.startsWith("-") || branch.includes("@{") || branch === "HEAD") throw new CodedError("core.worktreeBranchInvalid", undefined, 400);
  await git(root, ["check-ref-format", "--branch", branch]);
  await git(root, ["rev-parse", "--verify", "HEAD"]).catch(() => { throw new CodedError("core.gitInitialCommitRequired", undefined, 400); });
  if (options?.updateLocalBaseBranch) {
    await fastForwardLocalBaseBranch(root).catch(() => {});
  }
  if (prefix && (await git(root, ["cat-file", "-t", `HEAD:${prefix}`]).catch(() => "")).trim() !== "tree") {
    throw new CodedError("core.worktreeSubdirUncommitted", undefined, 400);
  }
  if (projectDirectory) {
    const target = await addProjectWorktree(root, projectDirectory, branch);
    return { directory: path.join(target, prefix), branch, created: true };
  }
  const parent = path.resolve(dataDir, "worktrees");
  const relative = path.relative(root, parent);
  if (!relative || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative))) {
    throw new CodedError("core.worktreeParentInsideRepo", undefined, 400);
  }
  const target = path.join(parent, `${path.basename(root)}-${randomUUID().slice(0, 8)}`);
  await git(root, ["worktree", "add", "-b", branch, "--", target, "HEAD"]);
  return { directory: path.join(target, prefix), branch, created: true };
}

// Porcelain v2 -z leaves paths untouched, including whitespace and non-ASCII characters.
function parseStatus(output: string, prefix: string) {
  const changes: GitChange[] = [];
  const headers = new Map<string, string>();
  const records = output.split("\0");
  const relative = (file: string) => !prefix ? file : file.startsWith(prefix + "/") ? file.slice(prefix.length + 1) : "";
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record) continue;
    if (record.startsWith("# ")) {
      const [, key, ...values] = record.split(" ");
      headers.set(key, values.join(" "));
      continue;
    }
    const kind = record[0];
    const fields = kind === "1" ? 8 : kind === "2" ? 9 : kind === "u" ? 10 : 1;
    const file = relative(record.split(" ").slice(fields).join(" ").replace(/\/$/, ""));
    const originalPath = kind === "2" ? relative(records[++i]) : undefined;
    if (!file) continue;
    const x = record[2], y = record[3];
    const extra = kind === "?" || kind === "!";
    const status = kind === "u" ? "conflict" : kind === "?" ? "U" : kind === "!" ? "!" :
      x === "R" || x === "C" ? x : y === "D" || x === "D" ? "D" : x === "A" ? "A" : "M";
    changes.push({ path: file, originalPath, status, staged: !extra && x !== ".", unstaged: extra || y !== "." });
  }
  const [ahead, behind] = (headers.get("branch.ab") || "+0 -0").split(" ");
  const branch = headers.get("branch.head") || "HEAD";
  return { changes, branch, upstream: headers.get("branch.upstream"), ahead: Number(ahead), behind: Math.abs(Number(behind)) };
}

async function status(directory: string, prefix: string) {
  const output = await git(directory, ["status", "--porcelain=v2", "--branch", "-z", "--ignored=matching", "-uall", "--", "."]);
  return parseStatus(output, prefix);
}

function parseNumstat(output: string, prefix: string) {
  const stats = new Map<string, { additions: number; deletions: number }>();
  const relative = (file: string) => !prefix ? file : file.startsWith(prefix + "/") ? file.slice(prefix.length + 1) : "";
  const records = output.split("\0");
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record) continue;
    const firstTab = record.indexOf("\t");
    if (firstTab === -1) continue;
    const secondTab = record.indexOf("\t", firstTab + 1);
    if (secondTab === -1) continue;
    const addRaw = record.slice(0, firstTab);
    const delRaw = record.slice(firstTab + 1, secondTab);
    let file = record.slice(secondTab + 1);
    if (!file) {
      // Rename/copy entry in --numstat -z: <add>\t<del>\t\0<old>\0<new>\0
      i += 2;
      file = records[i] || "";
    }
    const rel = relative(file);
    if (!rel) continue;
    const additions = addRaw === "-" ? 0 : Number(addRaw) || 0;
    const deletions = delRaw === "-" ? 0 : Number(delRaw) || 0;
    const prev = stats.get(rel);
    stats.set(rel, {
      additions: (prev?.additions ?? 0) + additions,
      deletions: (prev?.deletions ?? 0) + deletions,
    });
  }
  return stats;
}

async function countUntrackedLines(directory: string, file: string): Promise<number> {
  const full = path.join(directory, file);
  const stat = fs.lstatSync(full, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size === 0 || stat.size > 512 * 1024) return 0;
  try {
    const buf = await fs.promises.readFile(full);
    if (buf.includes(0)) return 0;
    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);
    return text.endsWith("\n") ? Math.max(0, lines.length - 1) : lines.length;
  } catch {
    return 0;
  }
}

function normalizeRelPaths(directory: string, paths: unknown): string[] {
  if (!Array.isArray(paths)) throw new CodedError("core.gitPathListInvalid", undefined, 400);
  const normalized: string[] = [];
  for (const item of paths) {
    if (typeof item !== "string") throw new CodedError("core.filePathInvalid", undefined, 400);
    const cleaned = item.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    if (!cleaned || path.isAbsolute(cleaned) || /^[a-z]:/i.test(cleaned)) {
      throw new CodedError("core.gitPathMustBeRelative", undefined, 400);
    }
    const parts = cleaned.split("/");
    if (parts.some(part => !part || part === "." || part === ".." || /^\.git$/i.test(part))) {
      throw new CodedError("core.gitPathDisallowedSegment", undefined, 400);
    }
    const resolved = path.resolve(directory, cleaned);
    if (!containsDirectory(directory, resolved)) {
      throw new CodedError("core.gitPathOutsideWorkspace", undefined, 403);
    }
    normalized.push(cleaned);
  }
  return normalized;
}

function validateGitRef(ref: unknown): string {
  if (typeof ref !== "string") throw new CodedError("core.gitRefRequired", undefined, 400);
  const trimmed = ref.trim();
  if (!trimmed || trimmed.length > 256 || trimmed.startsWith("-") || /[\s\0]/.test(trimmed) || trimmed.includes("..")) {
    throw new CodedError("core.gitRefInvalid", undefined, 400);
  }
  return trimmed;
}

async function hasHeadCommit(directory: string): Promise<boolean> {
  return git(directory, ["rev-parse", "--verify", "HEAD"]).then(() => true, () => false);
}

export async function gitWorkspace(directory: string, includeRegistered = false): Promise<GitWorkspace> {
  const { root, prefix } = await repository(directory);
  const [state, registered, head, remote, unstagedNumstatRaw, stagedNumstatRaw] = await Promise.all([
    status(directory, prefix), registeredWorktrees(root),
    git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).catch(() => ""),
    git(root, ["remote", "get-url", "origin"]).catch(() => ""),
    git(directory, ["diff", "--numstat", "-z", "--", "."]).catch(() => ""),
    git(directory, ["diff", "--cached", "--numstat", "-z", "--", "."]).catch(() => ""),
  ]);
  const unstagedStats = parseNumstat(unstagedNumstatRaw, prefix);
  const stagedStats = parseNumstat(stagedNumstatRaw, prefix);
  let untrackedCounted = 0;
  let totalAdditions = 0;
  let totalDeletions = 0;
  const enrichedChanges = await Promise.all(state.changes.map(async (change) => {
    if (change.status === "!") return change;
    const sStat = change.staged ? stagedStats.get(change.path) : undefined;
    let uAdd = change.unstaged ? (unstagedStats.get(change.path)?.additions ?? 0) : 0;
    const uDel = change.unstaged ? (unstagedStats.get(change.path)?.deletions ?? 0) : 0;
    if (change.status === "U" && untrackedCounted < 200) {
      untrackedCounted++;
      uAdd = await countUntrackedLines(directory, change.path);
    }
    const sAdd = sStat?.additions ?? 0;
    const sDel = sStat?.deletions ?? 0;
    const additions = sAdd + uAdd;
    const deletions = sDel + uDel;
    totalAdditions += additions;
    totalDeletions += deletions;
    return {
      ...change,
      additions,
      deletions,
      ...(change.staged ? { stagedAdditions: sAdd, stagedDeletions: sDel } : {}),
      ...(change.unstaged ? { unstagedAdditions: uAdd, unstagedDeletions: uDel } : {}),
    };
  }));
  const worktrees = availableWorktrees(registered, prefix);
  const baseBranch = head.trim().replace(/^origin\//, "") || worktrees.find(t => /^(main|master)$/.test(t.branch))?.branch;
  const repo = githubRepository(remote);
  const giteeRef = repo ? undefined : parseGiteeRemote(remote);
  const compareUrl = repo && baseBranch !== state.branch && state.branch !== "(detached)"
    ? `https://github.com/${repo}/compare/${baseBranch ? encodeURIComponent(baseBranch) + "..." : ""}${encodeURIComponent(state.branch)}?expand=1` : undefined;
  return {
    hasGit: true,
    directory, ...state, changes: enrichedChanges, totalAdditions, totalDeletions, worktrees, baseBranch, compareUrl, githubRepo: repo,
    ...(giteeRef ? { codeHostProvider: giteeRef.provider, codeHostRepo: giteeRef.repo } : {}),
    mainWorktree: registered.find(tree => !path.relative(root, tree.path))?.main,
    registeredWorktrees: includeRegistered ? registered.map(tree => ({ ...tree, current: !path.relative(root, tree.path) })) : undefined,
  };
}

export async function gitStage(directory: string, paths?: string[]) {
  await repository(directory);
  if (!paths || paths.length === 0) {
    await git(directory, ["add", "-A", "--", "."]);
    return;
  }
  const safePaths = normalizeRelPaths(directory, paths);
  await git(directory, ["add", "-A", "--", ...safePaths]);
}

export async function gitUnstage(directory: string, paths?: string[]) {
  await repository(directory);
  const hasHead = await hasHeadCommit(directory);
  if (!paths || paths.length === 0) {
    if (hasHead) await git(directory, ["reset", "HEAD", "--", "."]);
    else await git(directory, ["rm", "--cached", "-r", "-f", "--", "."]).catch(() => {});
    return;
  }
  const safePaths = normalizeRelPaths(directory, paths);
  if (hasHead) await git(directory, ["reset", "HEAD", "--", ...safePaths]);
  else await git(directory, ["rm", "--cached", "-r", "-f", "--", ...safePaths]);
}

export async function gitDiscard(directory: string, paths?: string[]) {
  const { prefix } = await repository(directory);
  const current = await status(directory, prefix);
  const targetSet = paths && paths.length > 0 ? new Set(normalizeRelPaths(directory, paths)) : null;
  const targets = current.changes.filter(c =>
    c.status !== "!" && c.unstaged && (!targetSet || targetSet.has(c.path))
  );
  const trackedPaths = targets.filter(c => c.status !== "U").map(c => c.path);
  const untrackedPaths = targets.filter(c => c.status === "U").map(c => c.path);
  if (trackedPaths.length > 0) {
    await git(directory, ["checkout", "--", ...trackedPaths]);
  }
  if (untrackedPaths.length > 0) {
    await git(directory, ["clean", "-fd", "--", ...untrackedPaths]);
  }
}

export async function gitCommit(
  directory: string,
  options: { message: string; stageAll?: boolean; amend?: boolean; push?: boolean; aiAuthorTrailer?: string | null }
): Promise<{ hash: string; pushed: boolean; pushError?: string }> {
  await repository(directory);
  let message = typeof options.message === "string" ? options.message.trim() : "";
  if (!message) throw new CodedError("core.gitCommitMessageRequired", undefined, 400);
  if (options.aiAuthorTrailer && !message.includes(options.aiAuthorTrailer)) {
    message = `${message}\n\n${options.aiAuthorTrailer}`;
  }
  if (options.stageAll) {
    await git(directory, ["add", "-A", "--", "."]);
  }
  const args = ["commit"];
  if (options.amend) args.push("--amend");
  args.push("-m", message);
  await git(directory, args, undefined, 30000);
  const hash = (await git(directory, ["rev-parse", "--short", "HEAD"])).trim();
  let pushed = false;
  let pushError: string | undefined;
  if (options.push) {
    try {
      await git(directory, ["push"], undefined, 60000);
      pushed = true;
    } catch (error) {
      pushError = error instanceof Error ? error.message : "推送失败";
    }
  }
  return { hash, pushed, ...(pushError ? { pushError } : {}) };
}

export async function gitSync(directory: string, action: "push" | "pull" | "fetch"): Promise<{ output: string }> {
  await repository(directory);
  const args = action === "push" ? ["push"] : action === "pull" ? ["pull"] : ["fetch", "--prune"];
  const output = await git(directory, args, undefined, 60000);
  return { output: output.trim() };
}

export async function gitRefs(directory: string): Promise<GitRefList> {
  const { root } = await repository(directory);
  const [currentRaw, branchesRaw, remotesRaw, tagsRaw] = await Promise.all([
    git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "HEAD"),
    git(root, ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads"]).catch(() => ""),
    git(root, ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/remotes"]).catch(() => ""),
    git(root, ["for-each-ref", "--sort=-creatordate", "--format=%(refname:short)", "refs/tags"]).catch(() => ""),
  ]);
  const splitLines = (raw: string) => raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  return {
    current: currentRaw.trim() || "HEAD",
    branches: splitLines(branchesRaw),
    remoteBranches: splitLines(remotesRaw).filter(r => !r.endsWith("/HEAD")),
    tags: splitLines(tagsRaw).slice(0, 60),
  };
}

export async function gitCompare(directory: string, baseRefInput: string): Promise<GitCompareResult> {
  const { prefix } = await repository(directory);
  const baseRef = validateGitRef(baseRefInput);
  await git(directory, ["rev-parse", "--verify", `${baseRef}^{commit}`]).catch(() => {
    throw new CodedError("core.gitBaseRefNotFound", { ref: baseRef }, 404);
  });
  const [headRefRaw, countsRaw, nameStatusRaw, numstatRaw] = await Promise.all([
    git(directory, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "HEAD"),
    git(directory, ["rev-list", "--left-right", "--count", `${baseRef}...HEAD`]).catch(() => "0\t0"),
    git(directory, ["diff", "--name-status", "-z", baseRef, "--", "."]),
    git(directory, ["diff", "--numstat", "-z", baseRef, "--", "."]),
  ]);
  const [behindStr = "0", aheadStr = "0"] = countsRaw.trim().split(/\s+/);
  const stats = parseNumstat(numstatRaw, prefix);
  const relative = (file: string) => !prefix ? file : file.startsWith(prefix + "/") ? file.slice(prefix.length + 1) : "";
  const tokens = nameStatusRaw.split("\0");
  const changes: GitChange[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  for (let i = 0; i < tokens.length; i++) {
    const code = tokens[i];
    if (!code) continue;
    const letter = code[0];
    let originalPath: string | undefined;
    let filePath = "";
    if (letter === "R" || letter === "C") {
      originalPath = relative(tokens[++i] || "");
      filePath = relative(tokens[++i] || "");
    } else {
      filePath = relative(tokens[++i] || "");
    }
    if (!filePath) continue;
    const statusMap: Record<string, GitChange["status"]> = {
      A: "A", M: "M", D: "D", R: "R", C: "C", U: "conflict",
    };
    const st = statusMap[letter] || "M";
    const fileStat = stats.get(filePath);
    const additions = fileStat?.additions ?? 0;
    const deletions = fileStat?.deletions ?? 0;
    totalAdditions += additions;
    totalDeletions += deletions;
    changes.push({
      path: filePath,
      originalPath,
      status: st,
      staged: false,
      unstaged: true,
      additions,
      deletions,
    });
  }
  return {
    baseRef,
    headRef: headRefRaw.trim() || "HEAD",
    ahead: Number(aheadStr) || 0,
    behind: Number(behindStr) || 0,
    changes,
    totalAdditions,
    totalDeletions,
  };
}

export async function gitLog(directory: string, limit = 50): Promise<GitCommitEntry[]> {
  await repository(directory);
  const count = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
  const raw = await git(directory, [
    "log",
    "--all",
    "--decorate=short",
    "--parents",
    "--date=iso-strict",
    `--max-count=${count}`,
    "--format=%H%x1f%h%x1f%P%x1f%an%x1f%aI%x1f%s%x1f%D%x1e",
  ]).catch(() => "");
  const commits: GitCommitEntry[] = [];
  for (const record of raw.split("\x1e")) {
    const trimmed = record.replace(/^\r?\n/, "");
    if (!trimmed) continue;
    const [hash = "", shortHash = "", parentsRaw = "", author = "", date = "", subject = "", refsRaw = ""] = trimmed.split("\x1f");
    if (!hash) continue;
    const parents = parentsRaw.trim() ? parentsRaw.trim().split(/\s+/) : [];
    const refs = refsRaw.trim()
      ? refsRaw.split(",").map(r => r.trim()).filter(Boolean)
      : [];
    commits.push({ hash, shortHash, parents, author, date, subject, refs });
  }
  return commits;
}

export async function gitSuggestCommitMessage(directory: string): Promise<string> {
  const { prefix } = await repository(directory);
  const { changes } = await status(directory, prefix);
  const active = changes.filter(c => c.status !== "!");
  if (!active.length) throw new CodedError("core.gitNothingToCommit", undefined, 400);
  const staged = active.filter(c => c.staged);
  const scopeFiles = staged.length > 0 ? staged : active;

  const statuses = new Set(scopeFiles.map(c => c.status));
  const onlyAdded = [...statuses].every(s => s === "A" || s === "U");
  const onlyDeleted = [...statuses].every(s => s === "D");
  const verb = onlyAdded ? "feat" : onlyDeleted ? "chore" : scopeFiles.every(c => /\.(test|spec)\./i.test(c.path)) ? "test" : scopeFiles.every(c => /\.md$/i.test(c.path)) ? "docs" : "feat";

  const topSegments = scopeFiles.map(c => {
    const parts = c.path.split("/");
    if (parts[0] === "packages" && parts[1]) return parts[1];
    if (parts[0] === "apps" && parts[1]) return parts[1];
    return parts.length > 1 ? parts[0] : "";
  }).filter(Boolean);
  const uniqueScopes = [...new Set(topSegments)];
  const scope = uniqueScopes.length === 1 ? `(${uniqueScopes[0]})` : "";

  const names = scopeFiles.map(c => path.posix.basename(c.path));
  const actionWord = onlyAdded ? "add" : onlyDeleted ? "remove" : "update";
  const summary = names.length <= 2
    ? `${actionWord} ${names.join(" and ")}`
    : `${actionWord} ${names.slice(0, 2).join(", ")} and ${names.length - 2} more files`;

  return `${verb}${scope}: ${summary}`;
}

export async function gitDiff(
  directory: string,
  file: string,
  options?: { section?: "all" | "staged" | "unstaged"; base?: string; commit?: string }
) {
  const { prefix } = await repository(directory);
  if (options?.commit) {
    const commitRef = validateGitRef(options.commit);
    const args = ["show", "--no-ext-diff", "--no-textconv", "--no-color", commitRef];
    if (file) {
      const [safeFile] = normalizeRelPaths(directory, [file]);
      args.push("--", safeFile);
    } else {
      args.splice(1, 0, "--stat");
    }
    return (await git(directory, args, 512 * 1024)) || "没有可显示的文本差异";
  }
  if (options?.base) {
    const baseRef = validateGitRef(options.base);
    const [safeFile] = normalizeRelPaths(directory, [file]);
    const diffOut = await git(directory, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", baseRef, "--", safeFile], 512 * 1024);
    return diffOut || "没有可显示的文本差异";
  }
  const change = (await status(directory, prefix)).changes.find(c => c.path === file && c.status !== "!");
  if (!change) throw new CodedError("core.gitFileStatusChanged", undefined, 409);
  const section = options?.section || "all";
  if (change.status === "U") {
    if (section === "staged") return "没有可显示的文本差异";
    const full = path.join(directory, file);
    const stat = fs.lstatSync(full);
    if (!stat.isFile() || stat.size > 512 * 1024) throw new CodedError("core.gitPreviewTextOnly", undefined, 413);
    const content = await fs.promises.readFile(full, "utf8");
    if (content.includes("\0")) return "二进制文件";
    return content ? content.split(/\r?\n/).map(line => "+" + line).join("\n") : "空文件";
  }
  const paths = change.originalPath ? [change.originalPath, file] : [file];
  const diff = (args: string[]) => git(directory, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", ...args, "--", ...paths], 512 * 1024);
  if (section === "staged") {
    return (change.staged ? await diff(["--cached"]) : "") || "没有可显示的文本差异";
  }
  if (section === "unstaged") {
    return (change.unstaged ? await diff([]) : "") || "没有可显示的文本差异";
  }
  const staged = change.staged ? await diff(["--cached"]) : "";
  const unstaged = change.unstaged ? await diff([]) : "";
  return [staged && "已暂存\n" + staged, unstaged && "未暂存\n" + unstaged].filter(Boolean).join("\n") || "没有可显示的文本差异";
}

/**
 * Reads a file's text content at a given git ref (default `HEAD`) for Monaco DiffEditor.
 * Uses strict ref validation and normalized relative paths to prevent injection or traversal.
 */
export async function gitFileContent(
  directory: string,
  file: string,
  ref = "HEAD",
): Promise<{ content: string; missing: boolean }> {
  const { prefix } = await repository(directory);
  const safeRef = validateGitRef(ref);
  const [safeFile] = normalizeRelPaths(directory, [file]);
  let cleanPrefix = prefix;
  while (cleanPrefix.endsWith("/")) {
    cleanPrefix = cleanPrefix.slice(0, -1);
  }
  const repoRel = cleanPrefix ? `${cleanPrefix}/${safeFile}` : safeFile;
  try {
    const out = await git(directory, ["show", `${safeRef}:${repoRel}`], 2 * 1024 * 1024);
    if (out.includes("\0")) {
      throw new CodedError("core.gitPreviewTextOnly", undefined, 413);
    }
    return { content: out, missing: false };
  } catch (error) {
    if (error instanceof CodedError && error.code === "core.gitPreviewTextOnly") throw error;
    const msg = error instanceof Error ? error.message : String(error);
    if (/exists on disk, but not in|does not exist in|path .* exists on disk|unknown revision|bad revision|invalid object name/i.test(msg)) {
      return { content: "", missing: true };
    }
    throw error;
  }
}

export async function gitBlame(directory: string, file: string): Promise<{ rows: GitBlameRow[]; head?: string }> {
  const [safeFile] = normalizeRelPaths(directory, [file]);
  const realRoot = fs.realpathSync.native(path.resolve(directory));
  const candidate = path.resolve(realRoot, ...safeFile.split("/"));
  if (fs.existsSync(candidate)) {
    const realTarget = fs.realpathSync.native(candidate);
    if (!containsDirectory(realRoot, realTarget) || realTarget === realRoot) {
      throw new CodedError("core.gitPathOutsideWorkspace", undefined, 403);
    }
  }
  let prefix = "";
  try {
    ({ prefix } = await repository(directory));
  } catch (error) {
    if (error instanceof CodedError && (error.code === "remote.localNotGitRepository" || error.code === "core.gitBinaryNotFound")) {
      return { rows: [] };
    }
    throw error;
  }
  const head = (await git(directory, ["rev-parse", "HEAD"]).catch(() => "")).trim();
  if (!head) return { rows: [] };
  let stat: fs.Stats | null = null;
  try {
    stat = fs.statSync(candidate);
  } catch {
    return { rows: [], head };
  }
  const key = `${realRoot}\0${safeFile}`;
  const cached = blameCache.get(key);
  if (cached && cached.head === head && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    blameCache.delete(key);
    blameCache.set(key, cached);
    return { rows: cached.rows, head };
  }
  let cleanPrefix = prefix;
  while (cleanPrefix.endsWith("/")) cleanPrefix = cleanPrefix.slice(0, -1);
  const repoFile = cleanPrefix ? `${cleanPrefix}/${safeFile}` : safeFile;
  const output = await git(directory, ["blame", "--line-porcelain", "--", repoFile], 2 * 1024 * 1024).catch((error) => {
    const msg = error instanceof Error ? error.message : String(error);
    if (
      (error instanceof CodedError && error.code === "core.gitOutputTooLarge") ||
      /no such path|does not exist|not a git repository|ambiguous argument|unknown revision|bad revision|no commit/i.test(msg)
    ) {
      return "";
    }
    throw error;
  });
  const rows = parseGitBlameOutput(output);
  if (blameCache.size >= BLAME_CACHE_MAX_ENTRIES) {
    const oldest = blameCache.keys().next().value;
    if (oldest !== undefined) blameCache.delete(oldest);
  }
  blameCache.set(key, { head, mtimeMs: stat.mtimeMs, size: stat.size, rows });
  return { rows, head };
}
