import { CodedError } from "@haoagent/shared";
import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import { isUtf8 } from "node:buffer";
import path from "node:path";
import type { DiskChange, DiskSummary } from "@haoagent/shared";
import { DEFAULT_GIT_MAX_STDOUT_BYTES, DEFAULT_GIT_TIMEOUT_MS, runGitCommand } from "./git-exec.js";
import { containsDirectory, localDirectory } from "./git-workspace.js";

export const DEFAULT_CAPTURE_TIMEOUT_MS = 5000;
export const SNAPSHOT_TIMEOUT_REASON = "git.snapshotTimeout";
const FILE_LIMIT = 128 * 1024;
const TEXT_LIMIT = 4 * 1024 * 1024;
const ENTRY_LIMIT = 2500;
const READ_LIMIT = 16 * 1024 * 1024;
const protectedPath = /(^|\/)(\.env[^/]*|\.ssh|\.aws|\.gnupg|\.npmrc|\.pypirc|\.netrc|\.git-credentials|id_(rsa|ed25519|ecdsa|dsa)[^/]*|[^/]*(?:secret|password|credential|token|private[-_]?key|api[-_]?key)[^/]*|[^/]*\.(pem|key|pfx|p12|jks|kdbx|keystore))($|\/)/i;
const secret = /-----BEGIN [^-\n]*PRIVATE KEY-----|(?:api[-_]?key|access[-_]?key|secret|password|passwd|token|authorization)["']?\s*[:=]\s*["']?[^\s"']{4,}|(?:gh[pousr]_|github_pat_|sk-|AKIA|AIza)[\w-]{12,}|Bearer\s+[\w.-]{8,}|:\/\/[^/\s:]+:[^/\s]+@/i;

export function digest(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}

interface Entry {
  path: string;
  stage?: string;
  hash?: string;
  unavailableVersion?: string;
  mode?: number;
  text?: string;
  reason?: string;
}
export interface Snapshot extends Omit<DiskSummary, "excluded"> {
  gitDir?: string;
  root?: string;
  common?: string;
  entries: Entry[];
}

export interface CaptureDiskOptions {
  /** Per-command hard timeout in milliseconds (defaults to 5000). */
  timeoutMs?: number;
  /** Overall deadline across all git phases and file reads in milliseconds (defaults to 5000). */
  totalTimeoutMs?: number;
  /** Override git executable (primarily for tests simulating hanging/failing git). */
  gitCommand?: string;
  /** Optional prefix args override when using a custom `gitCommand` in tests. */
  gitPrefixArgs?: string[];
  /** Optional abort signal to cancel capture and kill any in-flight git process tree. */
  signal?: AbortSignal;
}

class GitCaptureTimeoutError extends Error {
  constructor() {
    super(SNAPSHOT_TIMEOUT_REASON);
  }
}

interface GitRunContext {
  perCallTimeoutMs: number;
  deadlineMs: number;
  command?: string;
  prefixArgs: string[];
  signal: AbortSignal;
}

async function git(cwd: string, args: string[], ctx: GitRunContext) {
  const remainingMs = ctx.deadlineMs - Date.now();
  if (ctx.signal.aborted || remainingMs <= 0) throw new GitCaptureTimeoutError();
  const timeoutMs = Math.max(1, Math.min(ctx.perCallTimeoutMs, remainingMs));
  const result = await runGitCommand({
    cwd,
    command: ctx.command,
    args: [...ctx.prefixArgs, ...args],
    timeoutMs,
    maxStdoutBytes: DEFAULT_GIT_MAX_STDOUT_BYTES,
    signal: ctx.signal,
  });
  if (!result.ok) {
    if (result.reason === "timeout" || result.reason === "aborted") {
      throw new GitCaptureTimeoutError();
    }
    throw new CodedError("core.headUnavailable", undefined, 409);
  }
  if (!isUtf8(result.stdout)) throw new CodedError("core.filenameEncodingInvalid", undefined, 400);
  return result.stdout.toString("utf8");
}

async function metadata(cwd: string, ctx: GitRunContext) {
  const output = await git(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir",
    "--git-common-dir", "HEAD", "--abbrev-ref", "HEAD"], ctx);
  const [repo, dir, base, head, branch] = output.trimEnd().split(/\r?\n/);
  if (!branch || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) throw new CodedError("core.headUnavailable", undefined, 409);
  const root = localDirectory(repo), gitDir = localDirectory(dir), common = localDirectory(base);
  if (!containsDirectory(root, cwd)) throw new CodedError("core.repoScopeInvalid", undefined, 403);
  const indexPath = path.join(gitDir, "index");
  const stat = await fs.lstat(indexPath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > READ_LIMIT) throw new CodedError("core.indexInvalid", undefined, 409);
  const index = digest(await fs.readFile(indexPath));
  const identity = digest(JSON.stringify([cwd, root, gitDir, common, ...(await Promise.all([cwd, gitDir].map(async p => {
    const s = await fs.stat(p, { bigint: true });
    return [String(s.dev), String(s.ino), String(s.birthtimeNs)];
  })))]));
  return { root, gitDir, common, head, branch, index, identity };
}

export function verifySnapshot(snapshot: Snapshot) {
  const { version, count, ...body } = snapshot;
  return count === body.entries.length && version === digest(JSON.stringify(body)) &&
    body.entries.every(file => file.text === undefined || digest(file.text) === file.hash);
}

export function seal(input: Omit<Snapshot, "version" | "count">): Snapshot {
  return { ...input, count: input.entries.length, version: digest(JSON.stringify(input)) };
}

export function missing(cwd: string, reason: string) {
  return seal({ cwd, managed: false, staged: [], entries: [], reasons: [reason] });
}

export function safeRelative(name: string) {
  return !path.isAbsolute(name) && !/[\\:\x00-\x1f\u007f]/.test(name) &&
    name.split("/").every(part => !!part && part !== "." && part !== ".." && !/^\.git$/i.test(part));
}

async function inspect(cwd: string, file: Entry, budget: { read: number }) {
  const name = file.path;
  if (!safeRelative(name)) return "路径不安全";
  if (file.stage && !/^100(644|755) [a-f0-9]+ 0$/.test(file.stage)) return "链接、子模块或冲突索引";
  const full = path.resolve(cwd, name);
  try {
    // Check every component before opening. Never traverse a junction or follow a file link.
    let parent = cwd;
    for (const segment of name.split("/").slice(0, -1)) {
      parent = path.join(parent, segment);
      const info = await fs.lstat(parent);
      if (!info.isDirectory() || info.isSymbolicLink()) return "上级目录不是实际目录";
    }
    const info = await fs.lstat(full);
    file.unavailableVersion = digest(JSON.stringify([info.dev, info.ino, info.ctimeMs, info.mtimeMs, info.size]));
    if (protectedPath.test(name)) return "敏感路径已排除";
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) return "链接或特殊文件";
    if (!containsDirectory(cwd, await fs.realpath(full))) return "路径越界";
    if (info.size > FILE_LIMIT) return "文件超过 128 KiB";
    if ((budget.read += info.size) > READ_LIMIT) return "读取超过 16 MiB";
    const handle = await fs.open(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await handle.stat();
      if (opened.dev !== info.dev || opened.ino !== info.ino || opened.nlink !== 1 || !opened.isFile()) return "读取时文件被替换";
      const data = Buffer.alloc(info.size + 1);
      const { bytesRead } = await handle.read(data, 0, data.length, 0);
      const end = await handle.stat();
      if (bytesRead !== info.size || end.size !== info.size || end.ctimeMs !== info.ctimeMs) return "读取时文件已变化";
      const bytes = data.subarray(0, bytesRead);
      if (!isUtf8(bytes) || bytes.includes(0)) return "二进制或非 UTF-8 文件";
      const text = bytes.toString("utf8");
      if (secret.test(text)) return "疑似密钥已排除";
      delete file.unavailableVersion;
      file.hash = digest(bytes);
      file.mode = info.mode;
      if (!file.stage) return "未跟踪文件，仅记录指纹";
      file.text = text;
    } finally { await handle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && file.stage && !file.unavailableVersion) {
      if (protectedPath.test(name)) return "敏感路径已排除";
      return;
    }
    return "文件不可读或采集时已变化";
  }
}

// Git only enumerates paths and index entries. Never refresh the index, run clean filters or create Git objects.
export async function captureDisk(
  cwd: string,
  projectRoot?: string,
  options?: CaptureDiskOptions
): Promise<Snapshot> {
  const perCallTimeoutMs = Number.isFinite(options?.timeoutMs)
    ? Math.max(1, Math.floor(options!.timeoutMs!))
    : DEFAULT_GIT_TIMEOUT_MS;
  const totalTimeoutMs = Number.isFinite(options?.totalTimeoutMs)
    ? Math.max(1, Math.floor(options!.totalTimeoutMs!))
    : DEFAULT_CAPTURE_TIMEOUT_MS;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (options?.signal) {
    if (options.signal.aborted) return missing(cwd, SNAPSHOT_TIMEOUT_REASON);
    options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), totalTimeoutMs);
  timer.unref?.();
  const ctx: GitRunContext = {
    perCallTimeoutMs,
    deadlineMs: Date.now() + totalTimeoutMs,
    command: options?.gitCommand,
    prefixArgs: options?.gitPrefixArgs ?? ["--no-optional-locks", "-c", "core.fsmonitor=false"],
    signal: controller.signal,
  };
  try {
    if (path.relative(cwd, localDirectory(cwd))) return missing(cwd, "工作目录经过链接");
    const meta = await metadata(cwd, ctx);
    const [tracked, others, ignored, staged] = await Promise.all([
      git(cwd, ["ls-files", "--stage", "-z", "--", "."], ctx),
      git(cwd, ["ls-files", "--others", "--exclude-standard", "-z", "--", "."], ctx),
      git(cwd, ["ls-files", "--cached", "--ignored", "--exclude-standard", "-z", "--", "."], ctx),
      git(cwd, ["diff", "--cached", "--relative", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", "HEAD", "--", "."], ctx),
    ]);
    const excluded = new Set(ignored.split("\0"));
    const files = new Map<string, Entry>();
    for (const item of tracked.split("\0").filter(Boolean)) {
      const sep = item.indexOf("\t");
      if (sep < 0) throw new CodedError("core.indexEntryInvalid", undefined, 409);
      const name = item.slice(sep + 1);
      files.set(name, { path: name, stage: item.slice(0, sep) });
    }
    for (const name of others.split("\0").filter(Boolean)) files.set(name, { path: name });
    const reasons: string[] = [];
    const entries = [...files.values()].sort((a, b) => a.path < b.path ? -1 : 1).slice(0, ENTRY_LIMIT);
    if (files.size > entries.length) reasons.push("文件超过 2500 个，清单不完整");
    const budget = { read: 0 };
    let textSize = 0;
    for (let i = 0; i < entries.length; i += 16) {
      if (controller.signal.aborted || Date.now() >= ctx.deadlineMs) throw new GitCaptureTimeoutError();
      const batch = entries.slice(i, i + 16);
      await Promise.all(batch.map(async file => {
        file.reason = excluded.has(file.path) || /(^|\/)(node_modules|\.haoagent)(\/|$)/i.test(file.path)
          ? "忽略路径已排除" : await inspect(cwd, file, budget);
      }));
      // Reserve text storage in path order, independent of filesystem completion order.
      for (const file of batch) {
        if (file.text !== undefined && (textSize += Buffer.byteLength(file.text)) > TEXT_LIMIT) {
          delete file.text;
          file.reason = "文本超过 4 MiB";
        }
      }
    }
    const skipped = entries.filter(f => f.reason).length;
    if (skipped) reasons.push(skipped + " 个文件不可完整恢复");
    const candidate = projectRoot && !path.relative(path.dirname(meta.root), path.join(projectRoot, ".haoagent", "worktrees")) &&
      meta.gitDir !== meta.common && containsDirectory(path.join(meta.common, "worktrees"), meta.gitDir);
    const [end, registered] = await Promise.all([
      metadata(cwd, ctx),
      candidate ? git(projectRoot, ["worktree", "list", "--porcelain", "-z"], ctx) : "",
    ]);
    if (JSON.stringify(end) !== JSON.stringify(meta)) reasons.push("采集期间仓库、HEAD 或索引已变化");
    const managed = !!candidate && registered.split("\0\0").some(record => {
      const [location, head, branch] = record.split("\0");
      return location.startsWith("worktree ") && !path.relative(location.slice(9), meta.root) &&
        head === "HEAD " + meta.head && branch === "branch refs/heads/" + meta.branch;
    });
    return seal({ cwd, ...meta, managed, staged: staged.split("\0").filter(Boolean), entries, reasons });
  } catch (error) {
    const timedOut = error instanceof GitCaptureTimeoutError || controller.signal.aborted;
    controller.abort();
    if (timedOut) {
      return missing(cwd, SNAPSHOT_TIMEOUT_REASON);
    }
    return missing(cwd, "无法完整读取 Git 仓库、HEAD 或索引（目录失效、超限或无提交）");
  } finally {
    clearTimeout(timer);
    controller.abort();
    if (options?.signal) {
      options.signal.removeEventListener("abort", onExternalAbort);
    }
  }
}

function excerpt(before: string, after: string) {
  const a = before.split("\n"), b = after.split("\n");
  let start = 0, i = a.length, j = b.length;
  while (start < i && start < j && a[start] === b[start]) start++;
  while (i > start && j > start && a[i - 1] === b[j - 1]) { i--; j--; }
  const removed = a.slice(start, i).join("\n"), added = b.slice(start, j).join("\n");
  return { line: start + 1, removed: removed.slice(0, 1500), added: added.slice(0, 1500),
    truncated: removed.length > 1500 || added.length > 1500 };
}

export function compareDisk(before: Snapshot, after: Snapshot): DiskChange[] {
  if (!before.identity || before.identity !== after.identity) return [];
  const a = new Map(before.entries.map(f => [f.path, f]));
  const b = new Map(after.entries.map(f => [f.path, f]));
  const rows: DiskChange[] = [];
  let budget = 64 * 1024;
  for (const name of new Set([...a.keys(), ...b.keys()])) {
    const old = a.get(name), next = b.get(name);
    if (JSON.stringify(old) === JSON.stringify(next)) continue;
    const reason = old?.reason ?? next?.reason;
    const indexChanged = old?.stage !== next?.stage;
    const kind = reason && ((old && !old.hash) || (next && !next.hash)) ? "unknown" : !old?.hash ? "added" : !next?.hash ? "deleted"
      : old.hash !== next.hash || old.mode !== next.mode ? "modified" : "index";
    const row: DiskChange = { path: name, kind, before: old?.hash, after: next?.hash, indexChanged, reason };
    if (!reason && old?.text !== next?.text && budget > 0) {
      row.excerpt = excerpt(old?.text ?? "", next?.text ?? "");
      budget -= row.excerpt.removed.length + row.excerpt.added.length;
    }
    rows.push(row);
  }
  return rows;
}
