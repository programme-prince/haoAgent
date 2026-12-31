import path from "node:path";
import type { Client, ClientChannel } from "ssh2";
import type {
  GitChange,
  GitCommitEntry,
  GitCompareResult,
  GitRefList,
  GitWorkspace,
  RegisteredWorktree,
} from "@haoagent/shared";
import { CodedError, validRemoteCwd } from "@haoagent/shared";
import { parseGiteeRemote } from "../code-hosts/gitee/parser.js";
import { githubRepository } from "../github-read.js";
import type { WorkspaceFs } from "../workspace-fs.js";
import { SshError } from "./ssh-errors.js";

export const ALLOWED_GIT_SUBCOMMANDS = new Set([
  "rev-parse",
  "rev-list",
  "status",
  "diff",
  "log",
  "symbolic-ref",
  "remote",
  "for-each-ref",
  "show",
  "add",
  "reset",
  "rm",
  "checkout",
  "clean",
  "commit",
  "push",
  "pull",
  "fetch",
  "worktree",
  "check-ref-format",
]);

const MAX_GIT_ARG_LENGTH = 8192;
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;

/** Strict POSIX single-quote escaping. Rejects NUL bytes so args cannot truncate at C-string boundaries. */
export function quotePosixArg(value: string): string {
  if (typeof value !== "string") throw new SshError("config", "非法的 Git 参数");
  if (value.includes("\0")) throw new SshError("config", "Git 参数不能包含空字符");
  if (value.length > MAX_GIT_ARG_LENGTH) throw new SshError("config", "Git 参数过长");
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Builds a single POSIX command string strictly constrained to `git` and ALLOWED_GIT_SUBCOMMANDS.
 * Note: SSH `exec` passes a single string to the remote shell (no argv array API), so every
 * argument including `cwd` MUST be single-quoted via `quotePosixArg`.
 */
export function buildRemoteGitCommand(cwd: string, args: readonly string[]): string {
  if (!validRemoteCwd(cwd)) throw new SshError("config", "非法的远程工作目录路径");
  if (args.length === 0 || !ALLOWED_GIT_SUBCOMMANDS.has(args[0])) {
    throw new SshError("config", `不允许的远程 Git 子命令: ${args[0] ?? ""}`);
  }
  const diffOpts = args[0] === "diff" ? ["-c", "diff.autoRefreshIndex=false"] : [];
  const fullArgs = [
    "--no-optional-locks",
    "--literal-pathspecs",
    "-C",
    cwd,
    "-c",
    "core.fsmonitor=false",
    ...diffOpts,
    ...args,
  ];
  return `LC_ALL=C GIT_TERMINAL_PROMPT=0 git ${fullArgs.map(quotePosixArg).join(" ")}`;
}

export function execRemoteGit(
  client: Client,
  signal: AbortSignal,
  cwd: string,
  args: readonly string[],
  options?: { maxBuffer?: number; timeoutMs?: number }
): Promise<string> {
  const command = buildRemoteGitCommand(cwd, args);
  const maxBuffer = options?.maxBuffer ?? DEFAULT_MAX_BUFFER;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return new Promise<string>((resolve, reject) => {
    if (signal.aborted) return reject(new SshError("channel", "远程连接已断开"));
    let settled = false;
    let streamRef: ClientChannel | undefined;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const finish = (err?: Error, stdout?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (err) {
        try { streamRef?.close(); } catch { /* ignore */ }
        reject(err);
      } else {
        resolve(stdout ?? "");
      }
    };

    const onAbort = () => finish(new SshError("channel", "远程连接已断开"));
    const timer = setTimeout(() => finish(new SshError("channel", "远程 Git 操作超时")), timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      client.exec(command, (err, stream) => {
        if (err || !stream) {
          return finish(new SshError("channel", err?.message || "无法启动远程 Git 命令"));
        }
        streamRef = stream;
        let exitCode: number | null = null;

        stream.on("data", (chunk: Buffer) => {
          stdoutBytes += chunk.length;
          if (stdoutBytes > maxBuffer) {
            return finish(new SshError("channel", "Git 输出过大，无法预览"));
          }
          stdoutChunks.push(chunk);
        });
        stream.stderr.on("data", (chunk: Buffer) => {
          stderrBytes += chunk.length;
          if (stderrBytes <= 65_536) stderrChunks.push(chunk);
        });
        stream.once("exit", (code: number | null) => {
          exitCode = code;
        });
        stream.once("error", (streamErr: Error) => {
          finish(new SshError("channel", streamErr.message || "远程 Git 通道异常"));
        });
        stream.once("close", (closeCode?: number | null) => {
          const code = exitCode ?? closeCode ?? -1;
          const out = Buffer.concat(stdoutChunks).toString("utf8");
          const errText = Buffer.concat(stderrChunks).toString("utf8").trim();
          if (code === 0) {
            finish(undefined, out);
          } else if (errText.includes("not a git repository")) {
            finish(new CodedError("remote.notGitRepository"));
          } else {
            finish(new SshError("channel", errText.slice(0, 500) || `远程 Git 命令失败 (exit ${code})`));
          }
        });
      });
    } catch (error) {
      finish(new SshError("channel", error instanceof Error ? error.message : "远程 Git 执行失败"));
    }
  });
}

export type RemoteGitRunner = (
  args: readonly string[],
  options?: { maxBuffer?: number; timeoutMs?: number }
) => Promise<string>;

function normalizeRemoteGitRelPath(raw: string): string {
  const cleaned = raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "").trim();
  if (
    !cleaned ||
    cleaned.includes("\0") ||
    cleaned.startsWith("/") ||
    /^[a-z]:/i.test(cleaned) ||
    cleaned.split("/").some((p) => !p || p === "." || p === ".." || /^\.git$/i.test(p))
  ) {
    throw new SshError("config", `非法的 Git 文件路径: ${raw}`);
  }
  return cleaned;
}

function parsePorcelainStatus(output: string): {
  branch: string;
  ahead: number;
  behind: number;
  changes: GitChange[];
} {
  let branch = "(detached)";
  let ahead = 0;
  let behind = 0;
  const changes: GitChange[] = [];
  const tokens = output.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const line = tokens[i];
    if (!line) continue;
    if (line.startsWith("# branch.head ")) {
      branch = line.slice(14).trim() || "(detached)";
    } else if (line.startsWith("# branch.ab ")) {
      const m = /\+(\d+)\s+-(\d+)/.exec(line.slice(12));
      if (m) {
        ahead = Number(m[1]);
        behind = Number(m[2]);
      }
    } else if (line.startsWith("1 ") || line.startsWith("2 ")) {
      const fields = line.split(" ");
      const xy = fields[1] || "..";
      const filePath = (line.startsWith("2 ") ? fields.slice(9).join(" ") : fields.slice(8).join(" ")).replace(/\/$/, "");
      const originalPath = line.startsWith("2 ") ? tokens[++i] : undefined;
      if (!filePath) continue;
      const staged = xy[0] !== ".";
      const unstaged = xy[1] !== ".";
      const x = xy[0];
      const y = xy[1];
      const status = x === "R" || x === "C" ? x : y === "D" || x === "D" ? "D" : x === "A" ? "A" : "M";
      changes.push({
        path: filePath,
        ...(originalPath ? { originalPath } : {}),
        status,
        staged,
        unstaged,
      });
    } else if (line.startsWith("u ")) {
      const filePath = line.split(" ").slice(10).join(" ").replace(/\/$/, "");
      if (filePath) changes.push({ path: filePath, status: "conflict", staged: false, unstaged: true });
    } else if (line.startsWith("? ")) {
      changes.push({ path: line.slice(2).replace(/\/$/, ""), status: "U", staged: false, unstaged: true });
    }
  }
  return { branch, ahead, behind, changes };
}

function parseRemoteNumstat(output: string): Map<string, { additions: number; deletions: number }> {
  const map = new Map<string, { additions: number; deletions: number }>();
  const tokens = output.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(entry);
    if (!m) continue;
    const additions = m[1] === "-" ? 0 : Number(m[1]);
    const deletions = m[2] === "-" ? 0 : Number(m[2]);
    let filePath = m[3];
    if (!filePath && i + 2 < tokens.length) {
      filePath = tokens[i + 2];
      i += 2;
    }
    if (filePath) map.set(filePath, { additions, deletions });
  }
  return map;
}

export async function remoteListWorktrees(
  run: RemoteGitRunner,
  fsImpl?: WorkspaceFs
): Promise<RegisteredWorktree[]> {
  const output = await run(["worktree", "list", "--porcelain", "-z"]).catch(() => "");
  if (!output) return [];
  const entries = output.split("\x00\x00").filter(Boolean);
  const results: RegisteredWorktree[] = [];
  for (let index = 0; index < entries.length; index++) {
    const fields = entries[index].split("\x00");
    if (!fields[0]?.startsWith("worktree ") || fields.includes("bare")) continue;
    const directory = fields[0].slice(9).replace(/\/+$/, "") || "/";
    const branch = fields.find((line) => line.startsWith("branch refs/heads/"))?.slice(18) || "HEAD";
    let missing = false;
    if (fsImpl) {
      try {
        await fsImpl.lstat(directory);
      } catch {
        missing = true;
      }
    }
    results.push({
      path: directory,
      branch,
      main: index === 0,
      locked: fields.some((line) => line === "locked" || line.startsWith("locked ")),
      missing,
      detached: fields.includes("detached"),
    });
  }
  return results;
}

export async function remoteAddWorktree(
  run: RemoteGitRunner,
  root: string,
  branchInput: string,
  fsImpl?: WorkspaceFs
): Promise<{ path: string; branch: string }> {
  const branch = branchInput.trim();
  if (!branch || branch.startsWith("-") || branch.includes("@{") || branch === "HEAD" || !/^[A-Za-z0-9_./-]+$/.test(branch)) {
    throw new SshError("config", "分支名称无效");
  }
  await run(["check-ref-format", "--branch", branch]);
  await run(["rev-parse", "--verify", "HEAD"]).catch(() => {
    throw new SshError("config", "请先在此仓库创建首次提交");
  });
  const slug = branch.replaceAll("/", "-").replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 80);
  const normRoot = root.replace(/\/+$/, "") || "/";
  const worktreesDir = `${normRoot}/.haoagent/worktrees`;
  const target = `${worktreesDir}/${slug}`;
  if (fsImpl) {
    const existing = await fsImpl.lstat(target).catch(() => null);
    if (existing) throw new SshError("config", "Worktree 目标目录已存在：" + target);
    await ensureRemoteDirectory(fsImpl, `${normRoot}/.haoagent/worktrees`);
    await ensureRemoteGitExclude(run, fsImpl, normRoot, "/.haoagent/worktrees/");
  }
  try {
    await run(["worktree", "add", "-b", branch, "--", target, "HEAD"], { timeoutMs: 120_000 });
  } catch (error) {
    if (fsImpl) await fsImpl.rmdir(target).catch(() => {});
    throw error;
  }
  return { path: target, branch };
}

async function ensureRemoteDirectory(fsImpl: WorkspaceFs, dir: string): Promise<void> {
  const missing: string[] = [];
  let current = dir.replace(/\/+$/, "") || "/";
  while (current && current !== "/") {
    try {
      const st = await fsImpl.lstat(current);
      if (st.isDirectory) break;
      throw new SshError("config", "Worktree 存放位置必须是实际目录");
    } catch (error) {
      if (!(error instanceof SshError) || !error.message.includes("不存在")) throw error;
      missing.unshift(current);
      current = current.slice(0, current.lastIndexOf("/")) || "/";
    }
  }
  for (const part of missing) await fsImpl.mkdir(part);
}

async function ensureRemoteGitExclude(run: RemoteGitRunner, fsImpl: WorkspaceFs, root: string, rule: string): Promise<void> {
  try {
    const raw = (await run(["rev-parse", "--git-path", "info/exclude"])).trim();
    if (!raw || raw.startsWith("--")) return;
    const excludePath = raw.startsWith("/") ? raw : `${root.replace(/\/+$/, "")}/${raw}`;
    let existing = "";
    try {
      existing = (await fsImpl.readFile(excludePath)).toString("utf8");
    } catch {
      const infoDir = excludePath.slice(0, excludePath.lastIndexOf("/"));
      await ensureRemoteDirectory(fsImpl, infoDir);
    }
    if (existing.split(/\r?\n/).includes(rule)) return;
    const separator = existing && !existing.endsWith("\n") ? "\n" : "";
    await fsImpl.writeFile(excludePath, `${existing}${separator}${rule}\n`);
  } catch {
    // Best-effort: failing to write .git/info/exclude must not abort worktree creation.
  }
}

export async function remoteRemoveWorktree(
  run: RemoteGitRunner,
  root: string,
  targetPath: string,
  missing: boolean,
  fsImpl?: WorkspaceFs
): Promise<void> {
  if (!validRemoteCwd(targetPath)) throw new SshError("config", "请选择有效的远程 Worktree 路径");
  const normRoot = root.replace(/\/+$/, "") || "/";
  const normTarget = targetPath.replace(/\/+$/, "") || "/";
  if (normTarget === normRoot) throw new SshError("config", "不能移除主项目目录");
  const registered = await remoteListWorktrees(run, fsImpl);
  const matched = registered.find((tree) => tree.path === normTarget);
  if (!matched) throw new SshError("config", "所选 Worktree 不属于此仓库或已被移除");
  if (matched.main) throw new SshError("config", "不能移除主工作区");
  if (matched.locked) throw new SshError("config", "Worktree 已锁定，请先解除锁定");
  if (matched.detached) throw new SshError("config", "Worktree 处于分离 HEAD 状态，请先在 Git 中保存其提交");
  if (registered.some((tree) => tree !== matched && tree.path.startsWith(`${normTarget}/`))) {
    throw new SshError("config", "该目录下还有其他 Worktree，请先处理它们");
  }
  if (missing || matched.missing) {
    await run(["worktree", "prune"], { timeoutMs: 60_000 });
  } else {
    await run(["worktree", "remove", "--", normTarget], { timeoutMs: 120_000 });
  }
}

async function countRemoteUntrackedLines(fsImpl: WorkspaceFs | undefined, directory: string, relativePath: string): Promise<number> {
  if (!fsImpl) return 0;
  try {
    const full = `${directory.replace(/\/+$/, "")}/${relativePath.replace(/^\/+/, "")}`;
    const st = await fsImpl.lstat(full);
    if (!st.isFile || st.isSymbolicLink || st.size === 0 || st.size > 512 * 1024) return 0;
    const buf = await fsImpl.readFile(full);
    if (buf.includes(0)) return 0;
    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);
    return text.endsWith("\n") ? Math.max(0, lines.length - 1) : lines.length;
  } catch {
    return 0;
  }
}

export async function remoteGitWorkspace(
  run: RemoteGitRunner,
  directory: string,
  options?: { includeRegistered?: boolean; fs?: WorkspaceFs }
): Promise<GitWorkspace> {
  const [statusOut, unstagedRaw, stagedRaw, headOut, remoteOut, registered] = await Promise.all([
    run(["status", "--porcelain=v2", "--branch", "-z"]),
    run(["diff", "--numstat", "-z", "--", "."]).catch(() => ""),
    run(["diff", "--cached", "--numstat", "-z", "--", "."]).catch(() => ""),
    run(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).catch(() => ""),
    run(["remote", "get-url", "origin"]).catch(() => ""),
    options?.includeRegistered ? remoteListWorktrees(run, options.fs) : Promise.resolve([] as RegisteredWorktree[]),
  ]);
  const parsed = parsePorcelainStatus(statusOut);
  const unstaged = parseRemoteNumstat(unstagedRaw);
  const staged = parseRemoteNumstat(stagedRaw);
  let totalAdditions = 0;
  let totalDeletions = 0;
  let untrackedCounted = 0;
  const changes = await Promise.all(parsed.changes.map(async (c) => {
    if (c.status === "!") return c;
    const s = c.staged ? staged.get(c.path) : undefined;
    let uAdd = c.unstaged ? (unstaged.get(c.path)?.additions ?? 0) : 0;
    const uDel = c.unstaged ? (unstaged.get(c.path)?.deletions ?? 0) : 0;
    if (c.status === "U" && untrackedCounted < 200) {
      untrackedCounted++;
      uAdd = await countRemoteUntrackedLines(options?.fs, directory, c.path);
    }
    const sAdd = s?.additions ?? 0;
    const sDel = s?.deletions ?? 0;
    const additions = sAdd + uAdd;
    const deletions = sDel + uDel;
    totalAdditions += additions;
    totalDeletions += deletions;
    return {
      ...c,
      additions,
      deletions,
      ...(c.staged ? { stagedAdditions: sAdd, stagedDeletions: sDel } : {}),
      ...(c.unstaged ? { unstagedAdditions: uAdd, unstagedDeletions: uDel } : {}),
    };
  }));
  const worktrees = registered.filter((t) => !t.missing && t.path !== (directory.replace(/\/+$/, "") || "/")).map((t) => ({ path: t.path, branch: t.branch }));
  const baseBranch = headOut.trim().replace(/^origin\//, "") || worktrees.find((t) => /^(main|master)$/.test(t.branch))?.branch || undefined;
  const repo = githubRepository(remoteOut);
  const giteeRef = repo ? undefined : parseGiteeRemote(remoteOut);
  const compareUrl = repo && baseBranch !== parsed.branch && parsed.branch !== "(detached)"
    ? `https://github.com/${repo}/compare/${baseBranch ? encodeURIComponent(baseBranch) + "..." : ""}${encodeURIComponent(parsed.branch)}?expand=1`
    : undefined;
  const normDir = directory.replace(/\/+$/, "") || "/";
  return {
    hasGit: true,
    directory,
    branch: parsed.branch,
    ahead: parsed.ahead,
    behind: parsed.behind,
    changes,
    totalAdditions,
    totalDeletions,
    worktrees,
    baseBranch,
    ...(compareUrl ? { compareUrl } : {}),
    ...(repo ? { githubRepo: repo } : {}),
    ...(giteeRef ? { codeHostProvider: giteeRef.provider, codeHostRepo: giteeRef.repo } : {}),
    ...(registered.length > 0 ? { mainWorktree: registered[0].main } : {}),
    ...(options?.includeRegistered
      ? { registeredWorktrees: registered.map((tree) => ({ ...tree, current: tree.path === normDir })) }
      : {}),
  };
}

function assertSafeGitRef(raw: string, label: string): string {
  const ref = raw.trim();
  if (!ref || ref.length > 256 || ref.startsWith("-") || ref.includes("..") || /[\s\0]/.test(ref) || !/^[A-Za-z0-9_./@^~{}+:-]+$/.test(ref)) {
    throw new SshError("config", `非法的 Git ${label}: ${raw}`);
  }
  return ref;
}

export async function remoteGitDiff(
  run: RemoteGitRunner,
  filePath: string,
  options?: { section?: "all" | "staged" | "unstaged"; base?: string; commit?: string },
  context?: { root?: string; fs?: WorkspaceFs }
): Promise<string> {
  const safePath = filePath ? normalizeRemoteGitRelPath(filePath) : "";
  if (options?.commit) {
    const args = ["show", "--no-ext-diff", "--no-textconv", "--no-color", assertSafeGitRef(options.commit, "commit")];
    if (safePath) args.push("--", safePath);
    else args.splice(1, 0, "--stat");
    return (await run(args)) || "没有可显示的文本差异";
  }
  if (options?.base) {
    const baseRef = assertSafeGitRef(options.base, "base");
    if (!safePath) throw new SshError("config", "请提供文件路径");
    const out = await run(["diff", "--no-ext-diff", "--no-textconv", "--no-color", baseRef, "--", safePath], { maxBuffer: 512 * 1024 });
    return out || "没有可显示的文本差异";
  }
  const statusOut = await run(["status", "--porcelain=v2", "--branch", "-z"]);
  const change = parsePorcelainStatus(statusOut).changes.find((c) => c.path === safePath && c.status !== "!");
  if (!change) throw new SshError("config", "文件状态已变化，请刷新");
  const section = options?.section ?? "all";
  if (change.status === "U") {
    if (section === "staged") return "没有可显示的文本差异";
    if (!context?.fs || !context.root) throw new SshError("config", "无法读取远程未跟踪文件");
    const full = `${context.root.replace(/\/+$/, "")}/${safePath}`;
    const st = await context.fs.lstat(full);
    if (!st.isFile || st.size > 512 * 1024) throw new SshError("config", "仅预览 512 KB 以内的普通文本文件");
    const content = (await context.fs.readFile(full)).toString("utf8");
    if (content.includes("\0")) return "二进制文件";
    if (!content) return "空文件";
    const lines = content.split(/\r?\n/);
    return lines.map((line) => "+" + line).join("\n");
  }
  const paths = change.originalPath ? [change.originalPath, safePath] : [safePath];
  const diff = async (args: string[]) => {
    try {
      return await run(["diff", "--no-ext-diff", "--no-textconv", "--no-color", ...args, "--", ...paths], { maxBuffer: 512 * 1024 });
    } catch {
      return "";
    }
  };
  if (section === "staged") {
    return (change.staged ? await diff(["--cached"]) : "") || "没有可显示的文本差异";
  }
  if (section === "unstaged") {
    return (change.unstaged ? await diff([]) : "") || "没有可显示的文本差异";
  }
  const stagedOut = change.staged ? await diff(["--cached"]) : "";
  const unstagedOut = change.unstaged ? await diff([]) : "";
  return [stagedOut && "已暂存\n" + stagedOut, unstagedOut && "未暂存\n" + unstagedOut].filter(Boolean).join("\n") || "没有可显示的文本差异";
}

export async function remoteGitRefs(run: RemoteGitRunner): Promise<GitRefList> {
  const [currentRaw, branchesRaw, remotesRaw, tagsRaw] = await Promise.all([
    run(["rev-parse", "--abbrev-ref", "HEAD"]).catch((error: unknown) => {
      if (error instanceof CodedError && error.code === "remote.notGitRepository") throw error;
      return "HEAD";
    }),
    run(["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads"]).catch(() => ""),
    run(["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/remotes"]).catch(() => ""),
    run(["for-each-ref", "--sort=-creatordate", "--format=%(refname:short)", "refs/tags"]).catch(() => ""),
  ]);
  const split = (s: string) => s.split(/\r?\n/).map((v) => v.trim()).filter(Boolean);
  return {
    current: currentRaw.trim() || "HEAD",
    branches: split(branchesRaw),
    remoteBranches: split(remotesRaw).filter((r) => !r.endsWith("/HEAD")),
    tags: split(tagsRaw).slice(0, 60),
  };
}

export async function remoteGitLog(run: RemoteGitRunner, limit = 50): Promise<GitCommitEntry[]> {
  const capped = Math.max(1, Math.min(200, Math.floor(limit) || 50));
  const out = await run([
    "log",
    "--all",
    "--decorate=short",
    "--parents",
    "--date=iso-strict",
    `--max-count=${capped}`,
    "--format=%H%x1f%h%x1f%P%x1f%an%x1f%aI%x1f%s%x1f%D%x1e",
  ]).catch(() => "");
  return out
    .split("\x1e")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [hash, shortHash, parentsRaw = "", author = "", date = "", subject = "", refsRaw = ""] = entry.split("\x1f");
      return {
        hash,
        shortHash,
        parents: parentsRaw.trim() ? parentsRaw.trim().split(/\s+/) : [],
        author,
        date,
        subject,
        refs: refsRaw.trim() ? refsRaw.split(",").map((r) => r.trim()).filter(Boolean) : [],
      };
    });
}

export async function remoteGitCompare(run: RemoteGitRunner, baseRefInput: string): Promise<GitCompareResult> {
  const baseRef = assertSafeGitRef(baseRefInput, "基础参考");
  await run(["rev-parse", "--verify", `${baseRef}^{commit}`]).catch(() => {
    throw new SshError("config", `找不到基础参考：${baseRef}`);
  });
  const [headRefRaw, countsRaw, nameStatusRaw, numstatRaw] = await Promise.all([
    run(["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "HEAD"),
    run(["rev-list", "--left-right", "--count", `${baseRef}...HEAD`]).catch(() => "0\t0"),
    run(["diff", "--name-status", "-z", baseRef, "--", "."]),
    run(["diff", "--numstat", "-z", baseRef, "--", "."]),
  ]);
  const [behindStr = "0", aheadStr = "0"] = countsRaw.trim().split(/\s+/);
  const stats = parseRemoteNumstat(numstatRaw);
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
      originalPath = tokens[++i] || "";
      filePath = tokens[++i] || "";
    } else {
      filePath = tokens[++i] || "";
    }
    if (!filePath) continue;
    const statusMap: Record<string, GitChange["status"]> = {
      A: "A", M: "M", D: "D", R: "R", C: "C", U: "conflict",
    };
    const fileStat = stats.get(filePath);
    const additions = fileStat?.additions ?? 0;
    const deletions = fileStat?.deletions ?? 0;
    totalAdditions += additions;
    totalDeletions += deletions;
    changes.push({
      path: filePath,
      ...(originalPath ? { originalPath } : {}),
      status: statusMap[letter] || "M",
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

export async function remoteGitSuggestCommitMessage(run: RemoteGitRunner): Promise<string> {
  const statusOut = await run(["status", "--porcelain=v2", "--branch", "-z"]);
  const active = parsePorcelainStatus(statusOut).changes.filter((c) => c.status !== "!");
  if (!active.length) throw new SshError("config", "当前没有可提交的更改");
  const staged = active.filter((c) => c.staged);
  const scopeFiles = staged.length > 0 ? staged : active;
  const statuses = new Set(scopeFiles.map((c) => c.status));
  const onlyAdded = [...statuses].every((s) => s === "A" || s === "U");
  const onlyDeleted = [...statuses].every((s) => s === "D");
  const verb = onlyAdded ? "feat" : onlyDeleted ? "chore" : scopeFiles.every((c) => /\.(test|spec)\./i.test(c.path)) ? "test" : scopeFiles.every((c) => /\.md$/i.test(c.path)) ? "docs" : "feat";
  const topSegments = scopeFiles.map((c) => {
    const parts = c.path.split("/");
    if (parts[0] === "packages" && parts[1]) return parts[1];
    if (parts[0] === "apps" && parts[1]) return parts[1];
    return parts.length > 1 ? parts[0] : "";
  }).filter(Boolean);
  const uniqueScopes = [...new Set(topSegments)];
  const scope = uniqueScopes.length === 1 ? `(${uniqueScopes[0]})` : "";
  const names = scopeFiles.map((c) => path.posix.basename(c.path));
  const actionWord = onlyAdded ? "add" : onlyDeleted ? "remove" : "update";
  const summary = names.length <= 2
    ? `${actionWord} ${names.join(" and ")}`
    : `${actionWord} ${names.slice(0, 2).join(", ")} and ${names.length - 2} more files`;
  return `${verb}${scope}: ${summary}`;
}

export async function remoteGitStage(run: RemoteGitRunner, paths?: string[]) {
  if (!paths || paths.length === 0) return run(["add", "-A", "--", "."]);
  return run(["add", "-A", "--", ...paths.map(normalizeRemoteGitRelPath)]);
}

export async function remoteGitUnstage(run: RemoteGitRunner, paths?: string[]) {
  const safe = paths && paths.length > 0 ? paths.map(normalizeRemoteGitRelPath) : ["."];
  const hasHead = await run(["rev-parse", "--verify", "HEAD"]).then(() => true, () => false);
  if (hasHead) await run(["reset", "HEAD", "--", ...safe]);
  else await run(["rm", "--cached", "-r", "-f", "--", ...safe]);
}

export async function remoteGitDiscard(run: RemoteGitRunner, paths?: string[]) {
  const statusOut = await run(["status", "--porcelain=v2", "-z"]);
  const parsed = parsePorcelainStatus(statusOut);
  const filter = paths && paths.length > 0 ? new Set(paths.map(normalizeRemoteGitRelPath)) : null;
  const targets = parsed.changes.filter((c) => c.status !== "!" && c.unstaged && (!filter || filter.has(c.path)));
  const tracked = targets.filter((c) => c.status !== "U").map((c) => c.path);
  const untracked = targets.filter((c) => c.status === "U").map((c) => c.path);
  if (tracked.length > 0) await run(["checkout", "--", ...tracked]);
  if (untracked.length > 0) await run(["clean", "-fd", "--", ...untracked]);
}

export async function remoteGitCommit(
  run: RemoteGitRunner,
  options: { message: string; stageAll?: boolean; amend?: boolean; push?: boolean }
): Promise<{ hash: string; pushed: boolean; pushError?: string }> {
  const message = options.message.trim();
  if (!message) throw new SshError("config", "请输入提交信息");
  if (options.stageAll) await run(["add", "-A", "--", "."]);
  const args = ["commit"];
  if (options.amend) args.push("--amend");
  args.push("-m", message);
  await run(args, { timeoutMs: 30_000 });
  const hash = (await run(["rev-parse", "--short", "HEAD"])).trim();
  let pushed = false;
  let pushError: string | undefined;
  if (options.push) {
    try {
      await run(["push"], { timeoutMs: 60_000 });
      pushed = true;
    } catch (error) {
      pushError = error instanceof Error ? error.message : "推送失败";
    }
  }
  return { hash, pushed, ...(pushError ? { pushError } : {}) };
}

export async function remoteGitSync(run: RemoteGitRunner, action: "push" | "pull" | "fetch"): Promise<{ output: string }> {
  const args = action === "push" ? ["push"] : action === "pull" ? ["pull"] : ["fetch", "--prune"];
  const output = await run(args, { timeoutMs: 60_000 });
  return { output: output.trim() };
}

export function validateRemoteGitUrl(rawUrl: string): string {
  const url = rawUrl.trim();
  if (!url || url.length > 2048) throw new SshError("config", "Git 仓库地址无效");
  if (url.startsWith("-") || /[\s\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(url)) {
    throw new SshError("config", "Git 仓库地址包含非法字符");
  }
  const allowed =
    /^https?:\/\/[^/\s]+\/.+$/i.test(url) ||
    /^ssh:\/\/[^/\s]+\/.+$/i.test(url) ||
    /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^\s]+$/.test(url);
  if (!allowed) {
    throw new SshError("config", "仅支持 https://、http://、ssh:// 或 git@host:repo 格式的仓库地址");
  }
  return url;
}

export function deriveRepoFolderName(url: string, override?: string): string {
  const candidate = override?.trim() || (() => {
    const cleaned = url.replace(/\/+$/, "");
    const tail = cleaned.split(/[/:]/).pop() ?? "";
    return tail.replace(/\.git$/i, "");
  })();
  if (
    !candidate ||
    candidate.length > 160 ||
    candidate.startsWith("-") ||
    candidate === "." ||
    candidate === ".." ||
    candidate.includes("/") ||
    candidate.includes("\\") ||
    /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(candidate)
  ) {
    throw new SshError("config", "无法推导有效的项目目录名，请手动指定目录名称");
  }
  return candidate;
}

export function buildRemoteGitCloneCommand(
  parentDir: string,
  rawUrl: string,
  folderNameOverride?: string
): { command: string; path: string; name: string } {
  if (!validRemoteCwd(parentDir)) throw new SshError("config", "非法的目标父目录路径");
  const url = validateRemoteGitUrl(rawUrl);
  const name = deriveRepoFolderName(url, folderNameOverride);
  const normParent = parentDir === "/" ? "/" : parentDir.replace(/\/+$/, "");
  const targetPath = normParent === "/" ? `/${name}` : `${normParent}/${name}`;
  const fullArgs = ["-C", normParent, "clone", "--", url, targetPath];
  return {
    command: `GIT_TERMINAL_PROMPT=0 git ${fullArgs.map(quotePosixArg).join(" ")}`,
    path: targetPath,
    name,
  };
}

export function execRemoteGitClone(
  client: Client,
  signal: AbortSignal,
  parentDir: string,
  rawUrl: string,
  folderNameOverride?: string,
  timeoutMs = 120_000
): Promise<{ path: string; name: string }> {
  const { command, path: targetPath, name } = buildRemoteGitCloneCommand(parentDir, rawUrl, folderNameOverride);
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new SshError("channel", "远程连接已断开"));
    let settled = false;
    let streamRef: ClientChannel | undefined;
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;

    const finish = (err?: SshError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (err) {
        try { streamRef?.close(); } catch { /* ignore */ }
        reject(err);
      } else {
        resolve({ path: targetPath, name });
      }
    };

    const onAbort = () => finish(new SshError("channel", "远程连接已断开"));
    const timer = setTimeout(() => finish(new SshError("channel", "远程 Git 克隆超时")), timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      client.exec(command, (err, stream) => {
        if (err || !stream) {
          return finish(new SshError("channel", err?.message || "无法启动远程 Git 克隆"));
        }
        streamRef = stream;
        let exitCode: number | null = null;
        stream.resume();
        stream.stderr.on("data", (chunk: Buffer) => {
          stderrBytes += chunk.length;
          if (stderrBytes <= 65_536) stderrChunks.push(chunk);
        });
        stream.once("exit", (code: number | null) => { exitCode = code; });
        stream.once("error", () => finish(new SshError("channel", "远程 Git 克隆通道异常")));
        stream.once("close", (code?: number | null) => {
          const finalCode = exitCode ?? code ?? 0;
          if (finalCode !== 0) {
            const detail = Buffer.concat(stderrChunks).toString("utf8").trim();
            return finish(new SshError("channel", detail || `Git 克隆失败 (退出码 ${finalCode})`));
          }
          finish();
        });
      });
    } catch (error) {
      finish(new SshError("channel", error instanceof Error ? error.message : "无法启动远程 Git 克隆"));
    }
  });
}

export async function remoteGitClone(
  run: RemoteGitRunner,
  parentDir: string,
  rawUrl: string,
  folderNameOverride?: string
): Promise<{ path: string; name: string }> {
  const { path: targetPath, name } = buildRemoteGitCloneCommand(parentDir, rawUrl, folderNameOverride);
  await run(["clone", "--", validateRemoteGitUrl(rawUrl), targetPath], { timeoutMs: 120_000 });
  return { path: targetPath, name };
}
