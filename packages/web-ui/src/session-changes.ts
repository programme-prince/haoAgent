import type { MessageRecord } from "@haoagent/shared";
import { fileChangeRows, fileChanges, type FileChange } from "./file-changes.js";

export interface SessionFileChange {
  /** Stable identity used for de-duplication (case-insensitive on Windows workspaces). */
  key: string;
  /** Path exactly as reported by the tool call. */
  path: string;
  /** Workspace-relative path when the change is inside the session workspace. */
  relPath: string;
  additions: number;
  deletions: number;
  /** Original tool patches, used to expand the change inline. */
  changes: FileChange[];
}

function countChange(change: FileChange) {
  let additions = 0;
  let deletions = 0;
  for (const row of fileChangeRows(change)) {
    if (row.kind === "add") additions += 1;
    else if (row.kind === "remove") deletions += 1;
  }
  return { additions, deletions };
}

function normalizeSlashes(value: string): string {
  return value.trim().replaceAll("\\", "/").replace(/\/{2,}/g, "/");
}

function describePath(raw: string, workspaceRoot?: string) {
  const path = normalizeSlashes(raw);
  const absolute = /^(?:[a-z]:\/|\/)/i.test(path);
  if (!workspaceRoot) {
    const relPath = path.replace(/^\.\//, "");
    return { relPath, key: relPath };
  }
  const root = normalizeSlashes(workspaceRoot).replace(/\/+$/, "");
  const caseInsensitive = /^[a-z]:\//i.test(root);
  const keyOf = (value: string) => (caseInsensitive ? value.toLowerCase() : value);
  const rootKey = keyOf(root);
  if (absolute) {
    const pathKey = keyOf(path);
    if (pathKey === rootKey || pathKey.startsWith(`${rootKey}/`)) {
      const relPath = path.slice(root.length).replace(/^\/+/, "");
      return { relPath: relPath || path, key: keyOf(relPath || path) };
    }
    return { relPath: path, key: pathKey };
  }
  const relPath = path.replace(/^\.\//, "").replace(/^\/+/, "");
  return { relPath, key: keyOf(relPath) };
}

/**
 * Collects the file changes produced across the loaded conversation.
 *
 * Tool calls that were not applied — failed, still running, or waiting for
 * confirmation — are ignored so the summary only describes files the session
 * actually wrote.
 */
export function collectSessionChanges(
  messages: readonly MessageRecord[],
  workspaceRoot?: string
): SessionFileChange[] {
  const changes = new Map<string, SessionFileChange>();
  for (const message of messages) {
    if (message.senderType !== "bot") continue;
    for (const tool of message.toolCalls ?? []) {
      if (tool.status !== "completed" || tool.filePatch?.staged) continue;
      for (const change of fileChanges(tool)) {
        if (!change.path.trim()) continue;
        const { relPath, key } = describePath(change.path, workspaceRoot);
        const { additions, deletions } = countChange(change);
        const existing = changes.get(key);
        if (existing) {
          existing.additions += additions;
          existing.deletions += deletions;
          existing.changes.push(change);
        } else {
          changes.set(key, { key, path: change.path, relPath, additions, deletions, changes: [change] });
        }
      }
    }
  }

  return [...changes.values()].sort((a, b) => {
    const sizeDelta = b.additions + b.deletions - (a.additions + a.deletions);
    return sizeDelta !== 0 ? sizeDelta : a.relPath.localeCompare(b.relPath);
  });
}
