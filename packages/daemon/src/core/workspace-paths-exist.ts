import path from "node:path";
import { hasProtectedWorkspaceSegment, isStrictlyInsideDirectory } from "../workspace-readonly.js";
import type { WorkspaceFs } from "./workspace-fs.js";

const DEFAULT_BATCH_CONCURRENCY = 12;

/** Normalize a candidate relative path to POSIX form, rejecting absolute paths, null bytes, and traversals. */
export function normalizeCandidateRelPath(raw: string): string | null {
  if (!raw || raw.includes("\0")) return null;
  const replaced = raw.replace(/\\/g, "/").trim();
  if (!replaced) return null;
  if (replaced.startsWith("/") || /^[a-zA-Z]:/.test(replaced)) return null;
  const normalized = path.posix.normalize(replaced);
  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../")
  ) {
    return null;
  }
  const clean = normalized.startsWith("./") ? normalized.slice(2) : normalized;
  if (!clean || clean === "." || hasProtectedWorkspaceSegment(clean.split("/"))) return null;
  return clean;
}

function isRemotePathInsideRoot(candidateReal: string, rootReal: string): boolean {
  const normCandidate = candidateReal.replace(/\\/g, "/");
  let normRoot = rootReal.replace(/\\/g, "/");
  while (normRoot.length > 1 && normRoot.endsWith("/")) {
    normRoot = normRoot.slice(0, -1);
  }
  if (normRoot === "/") return normCandidate.startsWith("/");
  return normCandidate.startsWith(`${normRoot}/`);
}

/**
 * Checks which candidate relative paths exist as regular files strictly inside `rootDir`.
 * Uses realpath containment checks to block symlink escapes and path traversal on both
 * local and remote (SFTP) workspaces.
 */
export async function checkWorkspacePathsExist(
  fsImpl: WorkspaceFs,
  rootDir: string,
  candidates: readonly string[],
  concurrency = DEFAULT_BATCH_CONCURRENCY,
): Promise<string[]> {
  if (!rootDir || candidates.length === 0) return [];

  let realRoot: string;
  try {
    realRoot = await fsImpl.realpath(rootDir);
  } catch {
    return [];
  }

  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of candidates) {
    const rel = normalizeCandidateRelPath(raw);
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    normalized.push(rel);
  }
  if (normalized.length === 0) return [];

  const pathApi = fsImpl.kind === "remote" ? path.posix : path;
  const existing = new Set<string>();
  const limit = Math.max(1, Math.min(concurrency, normalized.length));

  let cursor = 0;
  async function worker() {
    while (cursor < normalized.length) {
      const idx = cursor++;
      const rel = normalized[idx];
      const joined = pathApi.join(realRoot, ...rel.split("/"));
      try {
        const stat = await fsImpl.stat(joined);
        if (!stat.isFile) continue;
        const resolved = await fsImpl.realpath(joined);
        const inside = fsImpl.kind === "remote"
          ? isRemotePathInsideRoot(resolved, realRoot)
          : isStrictlyInsideDirectory(realRoot, resolved);
        if (inside) {
          existing.add(rel);
        }
      } catch {
        // Missing or unreadable candidates are simply omitted.
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  // Preserve caller's candidate order for deterministic resolution priority.
  return normalized.filter((rel) => existing.has(rel));
}
