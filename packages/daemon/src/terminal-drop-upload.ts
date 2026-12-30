import path from "node:path";
import { formatMessage, validRemoteCwd } from "@haoagent/shared";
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
/** Bound the decoded batch as well as each file to keep JSON uploads finite. */
export const TERMINAL_DROP_MAX_BATCH_BYTES = 128 * 1024 * 1024;

const FORBIDDEN_NAME_CHARS = /[\\/:*?"<>|\x00-\x1f\x7f]/;

function isValidBase64(value: string): boolean {
  if (value.length % 4 !== 0) return false;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const contentLength = value.length - padding;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    const valid = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) || code === 43 || code === 47;
    if (index >= contentLength) {
      if (code !== 61) return false;
    } else if (!valid) {
      return false;
    }
  }
  return true;
}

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
  fsImpl: Pick<WorkspaceFs, "realpath" | "stat" | "lstat">,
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
    st = await fsImpl.lstat(norm);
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
  if (typeof item.dataBase64 !== "string") {
    throw new SshError("config", formatMessage("server.bodyInvalidJson", "zh-CN"), "server.bodyInvalidJson");
  }
  const encoded = item.dataBase64;
  if (encoded.length > Math.ceil(TERMINAL_DROP_MAX_FILE_BYTES / 3) * 4 + 4 ||
      !isValidBase64(encoded)) {
    throw new SshError("config", formatMessage("server.bodyInvalidJson", "zh-CN"), "server.bodyInvalidJson");
  }
  const buf = Buffer.from(encoded, "base64");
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
  try {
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
      const write = fsImpl.writeFileExclusive ?? fsImpl.writeFile;
      await write.call(fsImpl, candidate, buf);
      uploaded.push(candidate);
    }
  } catch (error) {
    await Promise.all(uploaded.map((file) => fsImpl.unlink(file).catch(() => undefined)));
    throw error;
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
