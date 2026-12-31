import type { FileTreeScope } from "./api.js";

export const FILE_TREE_DRAG_MIME = "application/x-haoagent-tree-nodes";

// Linear-time slash trim: `/^\/+|\/+$/g` suffers polynomial backtracking on
// long interior `/` runs.
function trimSlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "/") start += 1;
  while (end > start && value[end - 1] === "/") end -= 1;
  return value.slice(start, end);
}

export interface DraggedTreeItem {
  relPath: string;
  absPath: string;
  name: string;
  type: "file" | "dir";
}

export interface FileTreeDragPayload {
  scope: FileTreeScope;
  rootDir: string;
  remote?: boolean;
  items: DraggedTreeItem[];
}

let activeFileTreeDrag: FileTreeDragPayload | null = null;

export function setActiveFileTreeDrag(payload: FileTreeDragPayload | null): void {
  activeFileTreeDrag = payload;
}

export function getActiveFileTreeDrag(): FileTreeDragPayload | null {
  return activeFileTreeDrag;
}

export function clearActiveFileTreeDrag(): void {
  activeFileTreeDrag = null;
}

export function parseFileTreeDragPayload(dataTransfer: DataTransfer | null): FileTreeDragPayload | null {
  if (dataTransfer) {
    const raw = dataTransfer.getData(FILE_TREE_DRAG_MIME);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as FileTreeDragPayload;
        if (parsed && parsed.scope && Array.isArray(parsed.items) && parsed.items.length > 0) {
          return parsed;
        }
      } catch {
        // Fall through to in-memory drag reference.
      }
    }
  }
  return activeFileTreeDrag;
}

export function hasFileTreeDragMime(dataTransfer: DataTransfer | null): boolean {
  if (activeFileTreeDrag && activeFileTreeDrag.items.length > 0) return true;
  if (!dataTransfer?.types) return false;
  return Array.from(dataTransfer.types).includes(FILE_TREE_DRAG_MIME);
}

export function parentDirOf(relPath: string): string {
  const normalized = trimSlashes(relPath);
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(0, slash) : "";
}

export function sameFileTreeScope(a: FileTreeScope, b: FileTreeScope): boolean {
  return a.kind === b.kind && a.id === b.id && Boolean(a.workspace) === Boolean(b.workspace);
}

export function canDropTreeItemsOnDir(
  payload: FileTreeDragPayload | null,
  targetScope: FileTreeScope,
  targetDirRel: string,
  filesReadOnly: boolean
): boolean {
  if (filesReadOnly || !payload || payload.items.length === 0) return false;
  if (!sameFileTreeScope(payload.scope, targetScope)) return false;
  const targetNorm = trimSlashes(targetDirRel);
  let hasMovableItem = false;
  for (const item of payload.items) {
    const itemNorm = trimSlashes(item.relPath);
    if (!itemNorm) return false;
    if (item.type === "dir" && (targetNorm === itemNorm || targetNorm.startsWith(itemNorm + "/"))) {
      return false;
    }
    if (parentDirOf(itemNorm) !== targetNorm) {
      hasMovableItem = true;
    }
  }
  return hasMovableItem;
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i;

export function isImageFileName(name: string): boolean {
  return IMAGE_EXT_RE.test(name.trim());
}

export function formatTreeDropReferences(items: readonly DraggedTreeItem[], useAbsolute = false): string {
  return items
    .map((item) => {
      const raw = useAbsolute ? item.absPath : item.relPath;
      const suffix = item.type === "dir" && !raw.endsWith("/") && !raw.endsWith("\\") ? "/" : "";
      const value = `${raw}${suffix}`;
      return /\s/.test(value) ? `@"${value}"` : `@${value}`;
    })
    .join(" ");
}

export function rewriteMovedPath(
  filePath: string,
  oldPrefix: string,
  newPrefix: string,
  caseInsensitive = false
): string | null {
  const norm = (s: string) => (caseInsensitive ? s.toLowerCase() : s);
  const target = norm(filePath);
  const oldNorm = norm(oldPrefix);
  if (target === oldNorm) return newPrefix;
  if (target.startsWith(oldNorm + "/")) {
    return `${newPrefix}${filePath.slice(oldPrefix.length)}`;
  }
  return null;
}
