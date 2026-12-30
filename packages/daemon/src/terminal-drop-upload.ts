import path from "node:path";
import { validRemoteCwd } from "@haoagent/shared";
import { SshError } from "./core/ssh/ssh-errors.js";
import type { WorkspaceFs } from "./core/workspace-fs.js";

export type RemoteUploadErrorCode =
  | "server.uploadDirOutsideWorkspace"
  | "server.uploadDirMissing"
  | "server.uploadDirNotDirectory"
  | "server.uploadFilesRequired"
  | "server.uploadFilesTooMany";

export class RemoteUploadError extends Error {
  constructor(
    readonly code: RemoteUploadErrorCode,
    message: string,
    readonly detail?: string,
  ) {
    super(detail ? `${message} (${detail})` : message);
    this.name = "RemoteUploadError";
  }
}

export const TERMINAL_DROP_MAX_FILES = 20;
export const TERMINAL_DROP_MAX_FILE_BYTES = 15 * 1024 * 1024;
/** Above 2 MiB base64 request payload we stream file-by-file via `fileIndex`. */
export const TERMINAL_DROP_BATCH_BYTES = 1024 * 1024;

const FORBIDDEN_NAME_CHARS = /[\\/:*?"<>|\x00-\x1f\x7f]/;

export interface TerminalDropFileInput {
  name: string;
  dataBase64: string;
}

/**
 * Validates and normalizes an upload target directory for an SSH terminal drop.
 * - No input -> remote home (`realpath(".")`), falling back to `/tmp` if unavailable.
 * - Absolute POSIX path -> used as-is when valid.
 * - Relative path -> resolved against remote home (or cwd if provided).
 */
export async function resolveTerminalDropTargetDir(
  fsImpl: Pick<WorkspaceFs, "realpath" | "stat">,
  rawDir: unknown
): Promise<string> {
  let home = "/tmp";
  try {
    const resolved = await fsImpl.realpath(".");
    if (validRemoteCwd(resolved)) home = resolved.replace(/\/+$/, "") || "/";
  } catch {
    // Fall back to /tmp if SFTP server cannot resolve ".".
  }
  let candidate = "";
  if (typeof rawDir === "string" && rawDir.trim()) {
    const trimmed = rawDir.trim();
    if (trimmed === "~") candidate = home;
    else if (trimmed.startsWith("~/")) candidate = `${home === "/" ? "" : home}${trimmed.slice(1)}`;
    else if (trimmed.startsWith("/")) candidate = trimmed;
    else candidate = path.posix.join(home, trimmed);
  }
  if (!candidate) candidate = home;
  if (!validRemoteCwd(candidate)) throw new SshError("config", "非法的目标目录路径");
  const norm = candidate === "/" ? "/" : candidate.replace(/\/+$/, "");
  let st;
  try {
    st = await fsImpl.stat(norm);
  } catch {
    throw new RemoteUploadError("server.uploadDirMissing", "目标目录不存在", norm);
  }
  if (!st.isDirectory || st.isSymbolicLink) throw new RemoteUploadError("server.uploadDirNotDirectory", "目标不是目录", norm);
  return norm;
}

/** Validates a dropped file name and payload size; returns sanitized basename. */
export function validateTerminalDropFile(item: { name?: unknown; dataBase64?: unknown }): { name: string; buf: Buffer } {
  const name = typeof item.name === "string" ? item.name.trim() : "";
  if (!name || name === "." || name === ".." || name.length > 200 || FORBIDDEN_NAME_CHARS.test(name)) {
    throw new SshError("config", `文件名无效：${name || "(empty)"}`);
  }
  const buf = Buffer.from(String(item.dataBase64 ?? ""), "base64");
  if (buf.length === 0 && item.dataBase64 !== "" && String(item.dataBase64).length === 0) {
    throw new SshError("config", `文件内容为空：${name}`);
  }
  if (buf.length > TERMINAL_DROP_MAX_FILE_BYTES) {
    throw new SshError("config", `文件「${name}」超过 15MB 限制`);
  }
  return { name, buf };
}

/**
 * Uploads dropped local files into a remote directory via WorkspaceFs.
 * Never overwrites an existing file: picks a unique sibling name when colliding.
 * Verifies parent realpath containment when a workspace root is supplied.
 */
export async function uploadFilesToRemoteDir(
  fsImpl: WorkspaceFs,
  targetDir: string,
  files: TerminalDropFileInput[],
  options?: { workspaceRoot?: string }
): Promise<{ dir: string; paths: string[] }> {
  if (!validRemoteCwd(targetDir)) throw new SshError("config", "非法的目标目录路径");
  const normDir = targetDir === "/" ? "/" : targetDir.replace(/\/+$/, "");
  let dirStat;
  try {
    dirStat = await fsImpl.stat(normDir);
  } catch {
    throw new RemoteUploadError("server.uploadDirMissing", "目标目录不存在", normDir);
  }
  if (!dirStat.isDirectory || dirStat.isSymbolicLink) throw new RemoteUploadError("server.uploadDirNotDirectory", "目标不是目录", normDir);

  if (options?.workspaceRoot && validRemoteCwd(options.workspaceRoot)) {
    const realRoot = await fsImpl.realpath(options.workspaceRoot);
    const realDir = await fsImpl.realpath(normDir);
    const rel = path.posix.relative(realRoot, realDir);
    if (rel.startsWith("..") || path.posix.isAbsolute(rel)) {
      throw new RemoteUploadError("server.uploadDirOutsideWorkspace", "目标目录不在会话工作区内", normDir);
    }
  }

  const uploaded: string[] = [];
  for (const raw of files) {
    const { name, buf } = validateTerminalDropFile(raw);
    let candidate = path.posix.join(normDir, name);
    let candidateName = name;
    let idx = 1;
    while (await fsImpl.lstat(candidate).then(() => true, () => false)) {
      const dot = name.lastIndexOf(".");
      const suffix = idx === 1 ? " 副本" : ` 副本 ${idx}`;
      candidateName = dot > 0 ? `${name.slice(0, dot)}${suffix}${name.slice(dot)}` : `${name}${suffix}`;
      candidate = path.posix.join(normDir, candidateName);
      idx++;
    }
    await fsImpl.writeFile(candidate, buf);
    uploaded.push(candidate);
  }
  return { dir: normDir, paths: uploaded };
}

/**
 * POSIX shell quoting compatible with bash / zsh / sh.
 * Single quotes everything and escapes embedded single quotes as `'\''`.
 */
export function quoteRemoteShellPath(p: string): string {
  if (!p || /[\x00-\x1f\x7f]/.test(p)) return "";
  return `'${p.replace(/'/g, "'\\''")}'`;
}
