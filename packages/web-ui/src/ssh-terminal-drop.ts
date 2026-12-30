import { validRemoteCwd } from "@haoagent/shared";
import { quotedPath } from "./terminal-files.js";

export const SSH_DROP_MAX_FILES = 20;
export const SSH_DROP_MAX_BYTES = 15 * 1024 * 1024;

export interface SshRemoteUploadResult {
  dir: string;
  paths: string[];
}

export type UploadToRemoteFn = (dir: string | undefined, files: Array<{ name: string; dataBase64: string }>) => Promise<SshRemoteUploadResult>;

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read local file"));
    reader.readAsDataURL(file);
  });
}

/**
 * Uploads dropped local files to the remote SSH host via SFTP (with fallback to /tmp
 * when the session's starting cwd is unavailable) and returns shell-quoted absolute
 * paths safe for bash/zsh/sh. Never appends Enter/newlines — callers only paste text.
 */
export async function uploadSshDroppedFiles(
  fileList: ArrayLike<File>,
  cwd: string | undefined,
  upload: UploadToRemoteFn
): Promise<{ paths: string[]; quotedText: string }> {
  const all = Array.from(fileList).slice(0, SSH_DROP_MAX_FILES);
  if (all.length === 0) return { paths: [], quotedText: "" };
  const payload: Array<{ name: string; dataBase64: string }> = [];
  for (const file of all) {
    if (!file.name) continue;
    if (file.size > SSH_DROP_MAX_BYTES) {
      throw new Error(`File exceeds 15MB limit: ${file.name}`);
    }
    const dataBase64 = await readFileAsBase64(file);
    payload.push({ name: file.name, dataBase64 });
  }
  if (payload.length === 0) return { paths: [], quotedText: "" };

  const preferredDir = cwd && validRemoteCwd(cwd) && cwd !== "/" ? cwd : undefined;
  let result: SshRemoteUploadResult;
  if (preferredDir) {
    try {
      result = await upload(preferredDir, payload);
    } catch {
      result = await upload("/tmp", payload);
    }
  } else {
    result = await upload("/tmp", payload);
  }

  const quoted = result.paths.map((p) => quotedPath(p, "shell"));
  if (quoted.some((q) => !q)) throw new Error("Unsafe remote path");
  return { paths: result.paths, quotedText: quoted.join(" ") };
}
