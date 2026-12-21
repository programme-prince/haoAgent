import type { BotFileNode } from "@haoagent/shared";

export interface FileTreeSelectionState {
  selected: ReadonlySet<string>;
  anchor: string | null;
}

export const EMPTY_FILE_TREE_SELECTION: FileTreeSelectionState = {
  selected: new Set<string>(),
  anchor: null,
};

/** Flattens currently visible tree rows in exact visual render order. */
export function flattenVisiblePaths(
  nodes: readonly BotFileNode[],
  expandedDirs: Readonly<Record<string, boolean>>,
  expandAll = false
): string[] {
  const rows: string[] = [];
  const visit = (items: readonly BotFileNode[]) => {
    for (const node of items) {
      rows.push(node.path);
      if (node.type === "dir" && (expandAll || expandedDirs[node.path]) && node.children && node.children.length > 0) {
        visit(node.children);
      }
    }
  };
  visit(nodes);
  return rows;
}

/**
 * Collects paths of directories that only appear in a filtered tree to show
 * matching descendants. Batch-select-all/range must skip them: selecting such
 * an ancestor and deleting it would recursively remove unmatched siblings.
 */
export function collectFilterAncestorPaths(nodes: readonly BotFileNode[]): Set<string> {
  const ancestors = new Set<string>();
  const visit = (items: readonly BotFileNode[]) => {
    for (const node of items) {
      if (node.type === "dir" && node.filterAncestor) ancestors.add(node.path);
      if (node.type === "dir" && node.children && node.children.length > 0) {
        visit(node.children);
      }
    }
  };
  visit(nodes);
  return ancestors;
}

/** Collects every node path present in the given tree. */
export function collectTreePaths(nodes: readonly BotFileNode[]): Set<string> {
  const paths = new Set<string>();
  const visit = (items: readonly BotFileNode[]) => {
    for (const node of items) {
      paths.add(node.path);
      if (node.type === "dir" && node.children && node.children.length > 0) {
        visit(node.children);
      }
    }
  };
  visit(nodes);
  return paths;
}

/** Plain click: replace selection with one item and move anchor to it. */
export function selectPlain(targetPath: string): FileTreeSelectionState {
  return { selected: new Set([targetPath]), anchor: targetPath };
}

/** Ctrl/Cmd click: toggle target membership and update anchor to target. */
export function toggleSelect(
  state: FileTreeSelectionState,
  targetPath: string,
  excludedPaths?: ReadonlySet<string>
): FileTreeSelectionState {
  if (excludedPaths?.has(targetPath)) return state;
  const next = new Set(state.selected);
  if (next.has(targetPath)) next.delete(targetPath);
  else next.add(targetPath);
  return { selected: next, anchor: targetPath };
}

/**
 * Shift (or Ctrl/Cmd+Shift) click: select closed interval between anchor and
 * target in visible row order. Keeps anchor fixed when already visible.
 */
export function selectRange(
  state: FileTreeSelectionState,
  targetPath: string,
  visibleRows: readonly string[],
  additive: boolean,
  excludedPaths?: ReadonlySet<string>
): FileTreeSelectionState {
  const targetIdx = visibleRows.indexOf(targetPath);
  if (targetIdx === -1) return state;

  const anchorIdx = state.anchor ? visibleRows.indexOf(state.anchor) : -1;
  if (anchorIdx === -1) {
    if (excludedPaths?.has(targetPath)) return state;
    const next = additive ? new Set(state.selected) : new Set<string>();
    next.add(targetPath);
    return { selected: next, anchor: targetPath };
  }

  const start = Math.min(anchorIdx, targetIdx);
  const end = Math.max(anchorIdx, targetIdx);
  const next = additive ? new Set(state.selected) : new Set<string>();
  for (let i = start; i <= end; i++) {
    const path = visibleRows[i];
    if (excludedPaths?.has(path)) continue;
    next.add(path);
  }
  return { selected: next, anchor: state.anchor };
}

/** Ctrl/Cmd+A: select every currently visible row, minus excluded (filter-ancestor) ones. */
export function selectAllVisible(
  visibleRows: readonly string[],
  excludedPaths?: ReadonlySet<string>
): FileTreeSelectionState {
  const selectable = excludedPaths
    ? visibleRows.filter((p) => !excludedPaths.has(p))
    : visibleRows;
  if (selectable.length === 0) return EMPTY_FILE_TREE_SELECTION;
  return {
    selected: new Set(selectable),
    anchor: selectable[0],
  };
}

/**
 * Removes paths that no longer exist in the tree or became excluded
 * (e.g. a previously selected directory turning into a filter-ancestor dir).
 */
export function pruneSelection(
  state: FileTreeSelectionState,
  validPaths: ReadonlySet<string>,
  excludedPaths?: ReadonlySet<string>
): FileTreeSelectionState {
  if (state.selected.size === 0 && state.anchor === null) return state;
  const isAllowed = (item: string) => validPaths.has(item) && !excludedPaths?.has(item);
  let changed = false;
  const next = new Set<string>();
  for (const item of state.selected) {
    if (isAllowed(item)) next.add(item);
    else changed = true;
  }
  const nextAnchor = state.anchor && isAllowed(state.anchor) ? state.anchor : null;
  if (nextAnchor !== state.anchor) changed = true;
  if (!changed) return state;
  if (next.size === 0 && nextAnchor === null) return EMPTY_FILE_TREE_SELECTION;
  return { selected: next, anchor: nextAnchor };
}

/**
 * Context menu selection resolution: right-clicking an already selected row
 * preserves the current selection; right-clicking an unselected row collapses
 * selection to that row.
 */
export function resolveContextSelection(
  state: FileTreeSelectionState,
  clickedPath?: string
): FileTreeSelectionState {
  if (!clickedPath) return state;
  if (state.selected.has(clickedPath)) return state;
  return selectPlain(clickedPath);
}

/**
 * Removes paths that are descendants of another selected directory path,
 * preserving original order so batch delete/copy operates once on outermost folders.
 * O(n): walks each path's parent chain against a set of all candidates instead of
 * comparing every pair (important for select-all on large trees).
 */
export function dedupeNestedPaths(paths: readonly string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    if (!p || seen.has(p)) continue;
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

/** Same nested deduplication for BotFileNode lists, preserving tree order. */
export function dedupeNestedNodes(nodes: readonly BotFileNode[]): BotFileNode[] {
  const kept = new Set(dedupeNestedPaths(nodes.map((node) => node.path)));
  const emitted = new Set<string>();
  return nodes.filter((node) => {
    if (!kept.has(node.path) || emitted.has(node.path)) return false;
    emitted.add(node.path);
    return true;
  });
}

/**
 * Resolves the nodes to delete on a keyboard Delete press.
 * Always follows the active selection set (never a deselected focused row);
 * returns empty when nothing is selected.
 */
export function resolveDeleteKeyTargets(
  nodes: readonly BotFileNode[],
  selection: FileTreeSelectionState
): BotFileNode[] {
  if (selection.selected.size === 0) return [];
  return orderSelectedNodes(nodes, selection.selected);
}

/** Returns selected BotFileNodes in visual tree order. */
export function orderSelectedNodes(
  nodes: readonly BotFileNode[],
  selected: ReadonlySet<string>
): BotFileNode[] {
  if (selected.size === 0) return [];
  const ordered: BotFileNode[] = [];
  const visit = (items: readonly BotFileNode[]) => {
    for (const node of items) {
      if (selected.has(node.path)) ordered.push(node);
      if (node.type === "dir" && node.children && node.children.length > 0) {
        visit(node.children);
      }
    }
  };
  visit(nodes);
  return ordered;
}
