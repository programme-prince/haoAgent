import fs from "node:fs";
import path from "node:path";
import type { AttachmentRecord } from "@haoagent/shared";
import { dedupeExistingDirs, isWithinRealDir } from "../core/artifact-delivery.js";

export interface AttachmentRootCandidates {
  /** Root directory when `attachment.scope === "workspace"` (matches `previewRoot(channel)`). */
  workspaceRoot?: string;
  /** Primary root when `attachment.scope` is omitted (DM `botDir` or group `groupDir`). */
  baseRoot?: string;
  /** Optional fallback roots when `attachment.scope` is omitted (e.g. custom group workspace). */
  fallbackRoots?: ReadonlyArray<string | undefined | null>;
}

export type AttachmentResolveFailureReason =
  | "invalid_path"
  | "outside_root"
  | "not_found"
  | "not_a_file"
  | "read_error";

export type ResolveAttachmentResult =
  | {
      ok: true;
      filePath: string;
      name: string;
      mimeType?: string;
      size: number;
      kind: "image" | "file";
    }
  | {
      ok: false;
      reason: AttachmentResolveFailureReason;
      detail: string;
    };

function resolveRealPath(targetPath: string): string {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(targetPath) : fs.realpathSync(targetPath);
  } catch {
    return fs.realpathSync(targetPath);
  }
}

function isLexicallyWithinDir(baseDir: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(baseDir), path.resolve(candidate));
  return Boolean(relative) && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

/**
 * Safely resolves an `AttachmentRecord` to a real, readable local file path
 * without allowing path traversal or symlink escapes outside the allowed roots.
 */
export function resolveAttachmentFilePath(
  attachment: AttachmentRecord,
  roots: AttachmentRootCandidates
): ResolveAttachmentResult {
  const rawPath = typeof attachment.path === "string" ? attachment.path.trim() : "";
  if (!rawPath || rawPath.includes("\0") || /^[a-zA-Z]:(?![\\/])/.test(rawPath)) {
    return { ok: false, reason: "invalid_path", detail: "Empty or malformed attachment path" };
  }
  if (path.isAbsolute(rawPath) || /^[a-zA-Z]:[\\/]/.test(rawPath) || rawPath.startsWith("/") || rawPath.startsWith("\\")) {
    return { ok: false, reason: "invalid_path", detail: "Attachment path must be relative" };
  }

  const segments = rawPath.split(/[\\/]+/);
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    return { ok: false, reason: "invalid_path", detail: "Attachment path contains disallowed traversal segments" };
  }
  const normalizedRel = segments.join("/");

  const candidateRoots =
    attachment.scope === "workspace"
      ? dedupeExistingDirs([roots.workspaceRoot])
      : dedupeExistingDirs([roots.baseRoot, ...(roots.fallbackRoots ?? [])]);

  if (candidateRoots.length === 0) {
    return { ok: false, reason: "not_found", detail: "No valid root directory for attachment" };
  }

  let sawOutsideRoot = false;
  for (const root of candidateRoots) {
    const candidate = path.resolve(root, normalizedRel);
    if (!isLexicallyWithinDir(root, candidate)) {
      sawOutsideRoot = true;
      continue;
    }
    const lstat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (!lstat) continue;

    const stat = fs.statSync(candidate, { throwIfNoEntry: false });
    if (!stat) {
      if (lstat.isSymbolicLink()) {
        sawOutsideRoot = true;
        continue;
      }
      continue;
    }
    if (!stat.isFile()) {
      if (lstat.isSymbolicLink()) {
        try {
          const rel = path.relative(resolveRealPath(root), resolveRealPath(candidate));
          if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
            sawOutsideRoot = true;
            continue;
          }
        } catch {
          sawOutsideRoot = true;
          continue;
        }
      }
      return { ok: false, reason: "not_a_file", detail: "Attachment target is not a regular file" };
    }
    if (!isWithinRealDir(root, candidate, stat)) {
      sawOutsideRoot = true;
      continue;
    }

    let realFilePath: string;
    try {
      realFilePath = resolveRealPath(candidate);
      fs.accessSync(realFilePath, fs.constants.R_OK);
    } catch {
      return { ok: false, reason: "read_error", detail: "Attachment file is not readable" };
    }

    return {
      ok: true,
      filePath: realFilePath,
      name: attachment.name?.trim() || path.basename(realFilePath),
      ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
      size: stat.size,
      kind: attachment.type === "image" ? "image" : "file",
    };
  }

  if (sawOutsideRoot) {
    return { ok: false, reason: "outside_root", detail: "Attachment resolves outside allowed directory" };
  }
  return { ok: false, reason: "not_found", detail: "Attachment file does not exist" };
}
