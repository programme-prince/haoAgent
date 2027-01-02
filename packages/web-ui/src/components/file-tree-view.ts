import type { BotFileNode } from "@haoagent/shared";

export const FILE_TREE_ROW_HEIGHT = 26;
export const VIRTUALIZE_MIN_ROWS = 80;

export interface FlattenedFileTreeRow {
  node: BotFileNode;
  depth: number;
  displayLabel: string;
  /** True when this row represents a compacted chain of single-child directories. */
  compactedPaths?: string[];
  isExpanded: boolean;
  isIgnored: boolean;
}

export interface FlattenTreeOptions {
  expandedDirs: Record<string, boolean>;
  showDotfiles: boolean;
  showGitIgnored: boolean;
  compactFolders: boolean;
  isFiltering: boolean;
  isIgnored?: (relPath: string) => boolean;
}

export function isDotfileName(name: string): boolean {
  return name.startsWith(".") && name !== "." && name !== "..";
}

function compactDirChain(
  start: BotFileNode,
  options: FlattenTreeOptions,
): { endNode: BotFileNode; label: string; paths: string[] } {
  let current = start;
  const labels = [start.name];
  const paths = [start.path];
  if (!options.compactFolders) return { endNode: current, label: current.name, paths };

  while (current.type === "dir" && current.children && current.children.length === 1 && !current.lazy) {
    const onlyChild = current.children[0];
    if (onlyChild.type !== "dir") break;
    if (!options.showDotfiles && isDotfileName(onlyChild.name)) break;
    if (!options.showGitIgnored && options.isIgnored?.(onlyChild.path)) break;
    current = onlyChild;
    labels.push(onlyChild.name);
    paths.push(onlyChild.path);
  }
  return { endNode: current, label: labels.join(" / "), paths };
}

/**
 * Flattens a file tree into fixed-height rows supporting:
 * - Compact folders (single-child directory chains)
 * - Show/hide dotfiles
 * - Show/hide .gitignore-ignored items (dimmed when shown)
 */
export function flattenTreeForVirtualList(
  nodes: readonly BotFileNode[],
  options: FlattenTreeOptions,
): FlattenedFileTreeRow[] {
  const rows: FlattenedFileTreeRow[] = [];

  const visit = (list: readonly BotFileNode[], depth: number) => {
    for (const node of list) {
      if (!options.showDotfiles && isDotfileName(node.name)) continue;
      const ignored = Boolean(options.isIgnored?.(node.path));
      if (!options.showGitIgnored && ignored) continue;

      if (node.type === "dir") {
        const { endNode, label, paths } = compactDirChain(node, options);
        const isExpanded = options.isFiltering || Boolean(options.expandedDirs[endNode.path]);
        rows.push({
          node: endNode,
          depth,
          displayLabel: label,
          compactedPaths: paths.length > 1 ? paths : undefined,
          isExpanded,
          isIgnored: ignored,
        });
        if (isExpanded && endNode.children && endNode.children.length > 0) {
          visit(endNode.children, depth + 1);
        }
      } else {
        rows.push({
          node,
          depth,
          displayLabel: node.name,
          isExpanded: false,
          isIgnored: ignored,
        });
      }
    }
  };

  visit(nodes, 0);
  return rows;
}

export interface VirtualWindow {
  startIndex: number;
  endIndex: number;
  offsetTop: number;
  totalHeight: number;
}

/** Lightweight fixed-height (26px) virtualization window calculation with zero dependencies. */
export function computeVirtualWindow(
  scrollTop: number,
  viewportHeight: number,
  totalCount: number,
  rowHeight = FILE_TREE_ROW_HEIGHT,
  overscan = 8,
): VirtualWindow {
  const totalHeight = totalCount * rowHeight;
  if (totalCount === 0) {
    return { startIndex: 0, endIndex: 0, offsetTop: 0, totalHeight: 0 };
  }
  const safeTop = Math.max(0, scrollTop);
  const safeHeight = Math.max(rowHeight, viewportHeight);
  const startIndex = Math.max(0, Math.floor(safeTop / rowHeight) - overscan);
  const visibleCount = Math.ceil(safeHeight / rowHeight) + overscan * 2;
  const endIndex = Math.min(totalCount, startIndex + visibleCount);
  return {
    startIndex,
    endIndex,
    offsetTop: startIndex * rowHeight,
    totalHeight,
  };
}
