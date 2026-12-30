import fs from "node:fs/promises";
import path from "node:path";
import type { Stats } from "node:fs";
import type { SFTPWrapper } from "ssh2";
import type { BotFileNode } from "@haoagent/shared";
import { validRemoteCwd } from "@haoagent/shared";
import { SshError } from "./ssh/ssh-errors.js";

export interface WorkspaceDirent {
  name: string;
  isDirectory: boolean;
  isSymbolicLink: boolean;
}

export interface WorkspaceStat {
  isDirectory: boolean;
  isFile: boolean;
  isSymbolicLink: boolean;
  size: number;
  mtimeMs: number;
}

export interface WorkspaceFs {
  readonly kind: "local" | "remote";
  readdir(dir: string): Promise<WorkspaceDirent[]>;
  stat(target: string): Promise<WorkspaceStat>;
  lstat(target: string): Promise<WorkspaceStat>;
  realpath(target: string): Promise<string>;
  readFile(target: string): Promise<Buffer>;
  writeFile(target: string, data: Buffer | string): Promise<void>;
  /** Create a file only when the target does not already exist. */
  writeFileExclusive?(target: string, data: Buffer | string): Promise<void>;
  mkdir(target: string): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  unlink(target: string): Promise<void>;
  rmdir(target: string): Promise<void>;
}

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;

function statsFromLocal(s: Stats): WorkspaceStat {
  return {
    isDirectory: s.isDirectory(),
    isFile: s.isFile(),
    isSymbolicLink: s.isSymbolicLink(),
    size: s.size,
    mtimeMs: s.mtimeMs,
  };
}

function statsFromRemote(mode: number, size: number, mtimeSec: number): WorkspaceStat {
  const kind = mode & S_IFMT;
  return {
    isDirectory: kind === S_IFDIR,
    isFile: kind === S_IFREG,
    isSymbolicLink: kind === S_IFLNK,
    size,
    mtimeMs: mtimeSec * 1000,
  };
}

export function createLocalWorkspaceFs(): WorkspaceFs {
  return {
    kind: "local",
    async readdir(dir: string) {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      return entries.map((e) => ({
        name: e.name,
        isDirectory: e.isDirectory(),
        isSymbolicLink: e.isSymbolicLink(),
      }));
    },
    async stat(target: string) {
      return statsFromLocal(await fs.stat(target));
    },
    async lstat(target: string) {
      return statsFromLocal(await fs.lstat(target));
    },
    async realpath(target: string) {
      return fs.realpath(target);
    },
    async readFile(target: string) {
      return fs.readFile(target);
    },
    async writeFile(target: string, data: Buffer | string) {
      await fs.writeFile(target, data);
    },
    async writeFileExclusive(target: string, data: Buffer | string) {
      await fs.writeFile(target, data, { flag: "wx" });
    },
    async mkdir(target: string) {
      await fs.mkdir(target);
    },
    async rename(oldPath: string, newPath: string) {
      await fs.rename(oldPath, newPath);
    },
    async unlink(target: string) {
      await fs.unlink(target);
    },
    async rmdir(target: string) {
      await fs.rmdir(target);
    },
  };
}

const SFTP_OP_TIMEOUT_MS = 15_000;

function sftpCall<T>(label: string, invoke: (cb: (err: Error | null | undefined, result: T) => void) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new SshError("channel", `远程文件操作超时: ${label}`));
    }, SFTP_OP_TIMEOUT_MS);
    try {
      invoke((err, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          const code = (err as { code?: number }).code;
          if (code === 2) reject(new SshError("channel", `远程路径不存在: ${label}`));
          else if (code === 3) reject(new SshError("channel", `远程权限不足: ${label}`));
          else reject(new SshError("channel", err.message || `远程文件操作失败: ${label}`));
        } else {
          resolve(result);
        }
      });
    } catch (error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error instanceof SshError ? error : new SshError("channel", `远程文件操作失败: ${label}`));
    }
  });
}

export function createRemoteWorkspaceFs(sftp: SFTPWrapper): WorkspaceFs {
  return {
    kind: "remote",
    async readdir(dir: string) {
      const list = await sftpCall<Array<{ filename: string; attrs: { mode: number } }>>("readdir", (cb) =>
        sftp.readdir(dir, cb as Parameters<SFTPWrapper["readdir"]>[1])
      );
      return list
        .filter((item) => item.filename !== "." && item.filename !== "..")
        .map((item) => {
          const kind = (item.attrs?.mode ?? 0) & S_IFMT;
          return {
            name: item.filename,
            isDirectory: kind === S_IFDIR,
            isSymbolicLink: kind === S_IFLNK,
          };
        });
    },
    async stat(target: string) {
      const attrs = await sftpCall<{ mode: number; size: number; mtime: number }>("stat", (cb) =>
        sftp.stat(target, cb as Parameters<SFTPWrapper["stat"]>[1])
      );
      return statsFromRemote(attrs.mode, attrs.size, attrs.mtime);
    },
    async lstat(target: string) {
      const attrs = await sftpCall<{ mode: number; size: number; mtime: number }>("lstat", (cb) =>
        sftp.lstat(target, cb as Parameters<SFTPWrapper["lstat"]>[1])
      );
      return statsFromRemote(attrs.mode, attrs.size, attrs.mtime);
    },
    async realpath(target: string) {
      return sftpCall<string>("realpath", (cb) =>
        sftp.realpath(target, cb as Parameters<SFTPWrapper["realpath"]>[1])
      );
    },
    async readFile(target: string) {
      return sftpCall<Buffer>("readFile", (cb) =>
        sftp.readFile(target, cb as Parameters<SFTPWrapper["readFile"]>[1])
      );
    },
    async writeFile(target: string, data: Buffer | string) {
      const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
      await sftpCall<void>("writeFile", (cb) =>
        sftp.writeFile(target, buf, cb as Parameters<SFTPWrapper["writeFile"]>[2])
      );
    },
    async writeFileExclusive(target: string, data: Buffer | string) {
      const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
      await sftpCall<void>("writeFileExclusive", (cb) =>
        sftp.writeFile(target, buf, { flag: "wx" } as never, cb as never)
      );
    },
    async mkdir(target: string) {
      await sftpCall<void>("mkdir", (cb) =>
        sftp.mkdir(target, cb as Parameters<SFTPWrapper["mkdir"]>[1])
      );
    },
    async rename(oldPath: string, newPath: string) {
      await sftpCall<void>("rename", (cb) =>
        sftp.rename(oldPath, newPath, cb as Parameters<SFTPWrapper["rename"]>[2])
      );
    },
    async unlink(target: string) {
      await sftpCall<void>("unlink", (cb) =>
        sftp.unlink(target, cb as Parameters<SFTPWrapper["unlink"]>[1])
      );
    },
    async rmdir(target: string) {
      await sftpCall<void>("rmdir", (cb) =>
        sftp.rmdir(target, cb as Parameters<SFTPWrapper["rmdir"]>[1])
      );
    },
  };
}

/**
 * Strips leading and trailing slashes without regex. Kept regex-free so
 * adversarial inputs made of repeated '/' cannot trigger polynomial
 * backtracking (CodeQL js/polynomial-redos).
 */
export function stripEdgeSlashes(value: string): string {
  let out = value;
  while (out.startsWith("/")) out = out.slice(1);
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

/** Validates and joins a relative path strictly inside a POSIX remote project root. */
export function resolveSafeRemotePath(rootDir: string, relPath: string): string | null {
  if (!validRemoteCwd(rootDir)) return null;
  if (typeof relPath !== "string" || /[\\\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(relPath)) return null;
  const cleaned = stripEdgeSlashes(relPath);
  if (!cleaned) return null;
  const parts = cleaned.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return null;
  let normRoot = rootDir;
  while (normRoot.endsWith("/")) normRoot = normRoot.slice(0, -1);
  normRoot = normRoot || "/";
  const joined = path.posix.join(normRoot, cleaned);
  if (joined === normRoot || !joined.startsWith(normRoot === "/" ? "/" : `${normRoot}/`)) return null;
  return joined;
}

/** Lists a single remote directory level with subdirectories marked lazy to avoid multi-RTT walks. */
export async function buildRemoteFileTree(
  fsImpl: WorkspaceFs,
  rootDir: string,
  relDir = ""
): Promise<BotFileNode[]> {
  const normRoot = rootDir.replace(/\/+$/, "") || "/";
  const targetDir = relDir ? resolveSafeRemotePath(normRoot, relDir) : normRoot;
  if (!targetDir) throw new SshError("config", "非法的远程目录路径");
  const entries = await fsImpl.readdir(targetDir);
  const nodes: BotFileNode[] = [];
  for (const entry of entries) {
    if (entry.name === ".git" && entry.isDirectory) continue;
    const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
    let isDir = entry.isDirectory;
    if (!isDir && entry.isSymbolicLink) {
      try {
        const target = resolveSafeRemotePath(normRoot, relPath);
        if (target) isDir = (await fsImpl.stat(target)).isDirectory;
      } catch {
        isDir = false;
      }
    }
    if (isDir) {
      nodes.push({ name: entry.name, path: relPath, type: "dir", lazy: true });
    } else {
      nodes.push({ name: entry.name, path: relPath, type: "file" });
    }
  }
  nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
  return nodes;
}

export async function browseRemoteDirectory(fsImpl: WorkspaceFs, targetDir = ""): Promise<{
  path: string;
  home?: string;
  entries: Array<{ name: string; path: string; isDirectory: boolean }>;
}> {
  let home: string | undefined;
  try {
    const resolvedHome = await fsImpl.realpath(".");
    if (validRemoteCwd(resolvedHome)) {
      home = resolvedHome === "/" ? "/" : resolvedHome.replace(/\/+$/, "");
    }
  } catch {
    // Best-effort: fallback to "/" when SFTP server does not expose "." realpath.
  }
  const trimmed = targetDir.trim();
  const effectiveDir = !trimmed || trimmed === "~"
    ? (home || "/")
    : trimmed.startsWith("~/") && home
      ? `${home === "/" ? "" : home}${trimmed.slice(1)}`
      : trimmed;
  if (!validRemoteCwd(effectiveDir)) throw new SshError("config", "非法的远程目录路径");
  const norm = effectiveDir === "/" ? "/" : effectiveDir.replace(/\/+$/, "");
  const st = await fsImpl.stat(norm);
  if (!st.isDirectory) throw new SshError("config", "指定路径不是目录");
  const entries = await fsImpl.readdir(norm);
  const result = entries
    .filter((e) => e.isDirectory)
    .map((e) => ({
      name: e.name,
      path: norm === "/" ? `/${e.name}` : `${norm}/${e.name}`,
      isDirectory: true,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  return { path: norm, ...(home ? { home } : {}), entries: result };
}

export async function createRemoteDirectory(
  fsImpl: WorkspaceFs,
  parentDir: string,
  name: string
): Promise<{ path: string }> {
  if (!validRemoteCwd(parentDir)) throw new SshError("config", "非法的父目录路径");
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed.length > 160 ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(trimmed)
  ) {
    throw new SshError("config", "目录名称无效");
  }
  const normParent = parentDir === "/" ? "/" : parentDir.replace(/\/+$/, "");
  const parentStat = await fsImpl.stat(normParent);
  if (!parentStat.isDirectory) throw new SshError("config", "父路径不是目录");
  const fullPath = normParent === "/" ? `/${trimmed}` : `${normParent}/${trimmed}`;
  const existing = await remoteEntryExists(fsImpl, fullPath);
  if (existing) throw new SshError("config", existing.isDirectory ? "目标目录已存在" : "存在同名文件");
  await fsImpl.mkdir(fullPath);
  return { path: fullPath };
}

function assertValidRemoteTreeRel(relative: unknown): string {
  if (typeof relative !== "string") throw new SshError("config", "缺少文件路径");
  const parts = relative.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || /[\\\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(part))) {
    throw new SshError("config", "文件路径无效");
  }
  return relative;
}

async function remoteEntryExists(fsImpl: WorkspaceFs, target: string): Promise<WorkspaceStat | null> {
  try {
    return await fsImpl.lstat(target);
  } catch (err) {
    if (err instanceof SshError && err.message.includes("不存在")) return null;
    throw err;
  }
}

function isInsideRemoteRoot(rootDir: string, target: string): boolean {
  const normRoot = rootDir === "/" ? "/" : rootDir.replace(/\/+$/, "");
  if (normRoot === "/") return target.startsWith("/");
  return target === normRoot || target.startsWith(`${normRoot}/`);
}

/** Rejects existing paths that resolve outside the remote project root via symlinks. */
export async function assertRemotePathWithinRoot(fsImpl: WorkspaceFs, rootDir: string, target: string): Promise<void> {
  const [realRoot, realTarget] = await Promise.all([fsImpl.realpath(rootDir), fsImpl.realpath(target)]);
  if (!isInsideRemoteRoot(realRoot, realTarget) || realTarget === (realRoot === "/" ? "/" : realRoot.replace(/\/+$/, ""))) {
    throw new SshError("config", "文件位于当前工作区外");
  }
}

/** Rejects new/renamed paths whose parent directory resolves outside the remote project root. */
export async function assertRemoteParentWithinRoot(fsImpl: WorkspaceFs, rootDir: string, target: string): Promise<void> {
  const [realRoot, realParent] = await Promise.all([
    fsImpl.realpath(rootDir),
    fsImpl.realpath(path.posix.dirname(target)),
  ]);
  if (!isInsideRemoteRoot(realRoot, realParent)) throw new SshError("config", "文件位于当前工作区外");
}

async function removeRemoteRecursive(fsImpl: WorkspaceFs, target: string): Promise<void> {
  const st = await fsImpl.lstat(target);
  if (st.isSymbolicLink || !st.isDirectory) {
    await fsImpl.unlink(target);
    return;
  }
  const entries = await fsImpl.readdir(target);
  for (const entry of entries) {
    await removeRemoteRecursive(fsImpl, path.posix.join(target, entry.name));
  }
  await fsImpl.rmdir(target);
}

export async function applyRemoteFileTreeAction(
  fsImpl: WorkspaceFs,
  rootDir: string,
  input: unknown,
  claimedRels?: ReadonlySet<string>
): Promise<{ path: string; skipped?: boolean }> {
  const {
    action,
    path: rawPath,
    destination: rawDest,
    destinationDir: rawDestDir,
    conflictStrategy: rawStrategy,
    claimedRels: rawClaimedRels,
  } = (input ?? {}) as Record<string, unknown>;
  const rel = assertValidRemoteTreeRel(rawPath);
  const target = resolveSafeRemotePath(rootDir, rel);
  if (!target) throw new SshError("config", "文件路径无效");
  const existingTarget = await remoteEntryExists(fsImpl, target);
  if (existingTarget?.isSymbolicLink) throw new SshError("config", "无法直接修改符号链接");
  await assertRemoteParentWithinRoot(fsImpl, rootDir, target);

  switch (action) {
    case "create-file": {
      if (existingTarget) throw new SshError("config", "目标名称已存在");
      await fsImpl.writeFile(target, Buffer.alloc(0));
      break;
    }
    case "create-folder": {
      if (existingTarget) throw new SshError("config", "目标名称已存在");
      await fsImpl.mkdir(target);
      break;
    }
    case "move": {
      if (!existingTarget) throw new SshError("config", "文件或目录不存在，请刷新文件树");
      const conflictStrategy =
        rawStrategy === "rename" || rawStrategy === "overwrite" ? rawStrategy : "error";
      const claimedRels =
        rawClaimedRels instanceof Set ? (rawClaimedRels as Set<string>) : undefined;
      let destDirRel = "";
      let baseName = rel.slice(rel.lastIndexOf("/") + 1);
      if (typeof rawDest === "string" && rawDest.length > 0) {
        const destRel = assertValidRemoteTreeRel(rawDest);
        const slash = destRel.lastIndexOf("/");
        destDirRel = slash >= 0 ? destRel.slice(0, slash) : "";
        baseName = slash >= 0 ? destRel.slice(slash + 1) : destRel;
      } else if (typeof rawDestDir === "string" && rawDestDir.length > 0) {
        destDirRel = assertValidRemoteTreeRel(rawDestDir);
      }
      if (destDirRel === rel || destDirRel.startsWith(rel + "/")) {
        throw new SshError("config", "不能移动到自身或其子目录中");
      }
      if (destDirRel) {
        const destDirAbs = resolveSafeRemotePath(rootDir, destDirRel);
        if (!destDirAbs) throw new SshError("config", "目标路径无效");
        const destDirStat = await remoteEntryExists(fsImpl, destDirAbs);
        if (!destDirStat || !destDirStat.isDirectory || destDirStat.isSymbolicLink) {
          throw new SshError("config", "目标目录不存在或不是文件夹");
        }
      }
      let finalRel = destDirRel ? `${destDirRel}/${baseName}` : baseName;
      if (finalRel === rel) return { path: rel, skipped: true };
      let next = resolveSafeRemotePath(rootDir, finalRel);
      if (!next) throw new SshError("config", "目标路径无效");
      await assertRemoteParentWithinRoot(fsImpl, rootDir, next);
      const existingDest = await remoteEntryExists(fsImpl, next);
      // A name claimed earlier in the same batch must never be overwritten: the
      // previous item's content is still on disk until its own move completes.
      const claimedByBatch = claimedRels?.has(finalRel) ?? false;
      if (existingDest || claimedByBatch) {
        if (conflictStrategy === "error") {
          throw new SshError("config", "目标名称已存在");
        }
        if (conflictStrategy === "overwrite" && existingDest && !claimedByBatch) {
          if (existingDest.isDirectory !== existingTarget.isDirectory) {
            throw new SshError("config", "无法用文件覆盖目录或用目录覆盖文件");
          }
          await removeRemoteRecursive(fsImpl, next);
        } else {
          const dot = baseName.lastIndexOf(".");
          let allocated = "";
          for (let idx = 1; idx <= 200; idx++) {
            const suffix = idx === 1 ? " 副本" : ` 副本 ${idx}`;
            const candidateName =
              dot > 0 && dot < baseName.length - 1
                ? `${baseName.slice(0, dot)}${suffix}${baseName.slice(dot)}`
                : `${baseName}${suffix}`;
            const candidateRel = destDirRel ? `${destDirRel}/${candidateName}` : candidateName;
            if (claimedRels?.has(candidateRel)) continue;
            const candidateAbs = resolveSafeRemotePath(rootDir, candidateRel);
            if (candidateAbs && !(await remoteEntryExists(fsImpl, candidateAbs))) {
              allocated = candidateRel;
              next = candidateAbs;
              break;
            }
          }
          if (!allocated) throw new SshError("config", "无法分配移动后的文件名");
          finalRel = allocated;
        }
      }
      await fsImpl.rename(target, next);
      return { path: finalRel };
    }
    case "rename":
    case "duplicate": {
      const destRel = assertValidRemoteTreeRel(rawDest);
      const next = resolveSafeRemotePath(rootDir, destRel);
      if (!next) throw new SshError("config", "目标路径无效");
      if (path.posix.dirname(target) !== path.posix.dirname(next)) {
        throw new SshError("config", "请选择同一目录下的名称");
      }
      await assertRemoteParentWithinRoot(fsImpl, rootDir, next);
      if (!existingTarget) throw new SshError("config", "文件或目录不存在，请刷新文件树");
      if (await remoteEntryExists(fsImpl, next)) {
        if (action === "rename" && target === next) break;
        throw new SshError("config", "目标名称已存在");
      }
      if (action === "duplicate") {
        if (!existingTarget.isFile) throw new SshError("config", "只能复制文件");
        const content = await fsImpl.readFile(target);
        await fsImpl.writeFile(next, content);
      } else {
        await fsImpl.rename(target, next);
      }
      return { path: destRel };
    }
    case "delete": {
      if (!existingTarget) throw new SshError("config", "文件或目录不存在，请刷新文件树");
      await removeRemoteRecursive(fsImpl, target);
      break;
    }
    default:
      throw new SshError("config", "未知的文件操作");
  }
  return { path: rel };
}

const MAX_BATCH_FILE_ACTIONS = 500;

function dedupeNestedRemotePaths(paths: readonly string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    if (seen.has(p)) continue;
    seen.add(p);
    unique.push(p);
  }
  const candidates = new Set(unique);
  return unique.filter((p) => {
    let parent = p.slice(0, Math.max(p.lastIndexOf("/"), 0));
    while (parent) {
      if (candidates.has(parent)) return false;
      parent = parent.slice(0, Math.max(parent.lastIndexOf("/"), 0));
    }
    return true;
  });
}

export async function applyRemoteFileTreeBatchAction(
  fsImpl: WorkspaceFs,
  rootDir: string,
  input: unknown
): Promise<{ results: Array<{ path: string; destination?: string; ok: boolean; error?: string }>; succeeded: number; failed: number }> {
  const { action, paths, destinationDir, conflictStrategy } = (input ?? {}) as Record<string, unknown>;
  if (action !== "delete" && action !== "duplicate" && action !== "move") {
    throw new SshError("config", "批量操作仅支持删除、移动或创建副本");
  }
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new SshError("config", "请至少选择一个文件或目录");
  }
  if (paths.length > MAX_BATCH_FILE_ACTIONS) {
    throw new SshError("config", `单次批量操作不能超过 ${MAX_BATCH_FILE_ACTIONS} 项`);
  }
  const normalizedPaths = paths.map((entry) => (typeof entry === "string" ? entry : ""));
  const targets =
    action === "delete" || action === "move"
      ? dedupeNestedRemotePaths(normalizedPaths)
      : Array.from(new Set(normalizedPaths));
  const results: Array<{ path: string; destination?: string; ok: boolean; error?: string }> = [];
  let succeeded = 0;
  let failed = 0;
  // Destinations allocated earlier in this batch (rename fallbacks and claimed
  // names) so a later item cannot overwrite the previous item's content.
  const batchClaimedDests = new Set<string>();
  for (const rel of targets) {
    try {
      if (action === "delete") {
        await applyRemoteFileTreeAction(fsImpl, rootDir, { action: "delete", path: rel });
        results.push({ path: rel, ok: true });
      } else if (action === "move") {
        const moved = await applyRemoteFileTreeAction(fsImpl, rootDir, {
          action: "move",
          path: rel,
          destinationDir: typeof destinationDir === "string" ? destinationDir : "",
          conflictStrategy,
        }, batchClaimedDests);
        if (!moved.skipped) batchClaimedDests.add(moved.path);
        results.push({ path: rel, destination: moved.path, ok: true });
      } else {
        const slash = rel.lastIndexOf("/");
        const parentRel = slash >= 0 ? rel.slice(0, slash + 1) : "";
        const baseName = slash >= 0 ? rel.slice(slash + 1) : rel;
        const dot = baseName.lastIndexOf(".");
        let dest = "";
        for (let idx = 1; idx <= 200; idx++) {
          const suffix = idx === 1 ? " 副本" : ` 副本 ${idx}`;
          const candidateName = dot > 0 && dot < baseName.length - 1
            ? `${baseName.slice(0, dot)}${suffix}${baseName.slice(dot)}`
            : `${baseName}${suffix}`;
          const candidateRel = `${parentRel}${candidateName}`;
          const candidateAbs = resolveSafeRemotePath(rootDir, candidateRel);
          if (!candidateAbs) continue;
          if (!(await remoteEntryExists(fsImpl, candidateAbs))) {
            dest = candidateRel;
            break;
          }
        }
        if (!dest) throw new SshError("config", "无法分配副本文件名");
        await applyRemoteFileTreeAction(fsImpl, rootDir, { action: "duplicate", path: rel, destination: dest });
        results.push({ path: rel, destination: dest, ok: true });
      }
      succeeded++;
    } catch (error) {
      failed++;
      results.push({ path: rel, ok: false, error: error instanceof Error ? error.message : "文件操作失败" });
    }
  }
  return { results, succeeded, failed };
}
