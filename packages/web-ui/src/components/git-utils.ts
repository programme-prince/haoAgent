import { GIT_STAGED_MARKER, GIT_UNSTAGED_MARKER, type GitChange } from "@haoagent/shared";

export interface GitFileTreeFolder {
  kind: "folder";
  name: string;
  path: string;
  children: GitFileTreeNode[];
  fileCount: number;
}

export interface GitFileTreeFile {
  kind: "file";
  name: string;
  path: string;
  change: GitChange;
}

export type GitFileTreeNode = GitFileTreeFolder | GitFileTreeFile;

export function splitFilePath(relPath: string): { name: string; dir: string } {
  const idx = relPath.lastIndexOf("/");
  if (idx === -1) return { name: relPath, dir: "" };
  return { name: relPath.slice(idx + 1), dir: relPath.slice(0, idx) };
}

import { i18n } from "../i18n/index.js";

export function formatDiffCount(value: number): string {
  return value.toLocaleString(i18n.language);
}

function compactFolder(folder: GitFileTreeFolder): GitFileTreeFolder {
  let current = folder;
  while (current.children.length === 1 && current.children[0].kind === "folder") {
    const child = current.children[0];
    current = {
      kind: "folder",
      name: `${current.name}/${child.name}`,
      path: child.path,
      children: child.children,
      fileCount: child.fileCount,
    };
  }
  return {
    ...current,
    children: current.children.map((node) => (node.kind === "folder" ? compactFolder(node) : node)),
  };
}

function sortTreeNodes(nodes: GitFileTreeNode[]): GitFileTreeNode[] {
  return [...nodes]
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
      return a.name.localeCompare(b.name);
    })
    .map((node) =>
      node.kind === "folder"
        ? { ...node, children: sortTreeNodes(node.children) }
        : node
    );
}

export function buildGitFileTree(changes: GitChange[]): GitFileTreeNode[] {
  const root: GitFileTreeFolder = {
    kind: "folder",
    name: "",
    path: "",
    children: [],
    fileCount: 0,
  };
  const folderMap = new Map<string, GitFileTreeFolder>([["", root]]);

  for (const change of changes) {
    const parts = change.path.split("/");
    let currentPath = "";
    let parent = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const segment = parts[i];
      currentPath = currentPath ? `${currentPath}/${segment}` : segment;
      let folder = folderMap.get(currentPath);
      if (!folder) {
        folder = {
          kind: "folder",
          name: segment,
          path: currentPath,
          children: [],
          fileCount: 0,
        };
        folderMap.set(currentPath, folder);
        parent.children.push(folder);
      }
      folder.fileCount += 1;
      parent = folder;
    }
    root.fileCount += 1;
    parent.children.push({
      kind: "file",
      name: parts[parts.length - 1] || change.path,
      path: change.path,
      change,
    });
  }

  return sortTreeNodes(
    root.children.map((node) => (node.kind === "folder" ? compactFolder(node) : node))
  );
}

export interface ParsedDiffLine {
  kind: "meta" | "hunk" | "context" | "add" | "del";
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface SideBySideDiffRow {
  kind: "meta" | "hunk" | "pair";
  metaText?: string;
  left?: { line?: number; text: string; kind: "context" | "del" | "empty" };
  right?: { line?: number; text: string; kind: "context" | "add" | "empty" };
}

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

export function parseUnifiedDiff(diffText: string): ParsedDiffLine[] {
  if (!diffText) return [];
  const rawLines = diffText.split("\n");
  // Drop single trailing empty line produced by trailing newline in git diff
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  const result: ParsedDiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  let pureUntracked = true;

  for (const line of rawLines) {
    if (line.startsWith("diff --git ") || line.startsWith("@@ ")) {
      pureUntracked = false;
      break;
    }
  }

  if (pureUntracked && rawLines.length > 0 && rawLines.every((l) => l.startsWith("+"))) {
    return rawLines.map((line, idx) => ({
      kind: "add",
      text: line.slice(1),
      newLine: idx + 1,
    }));
  }

  for (const line of rawLines) {
    if (
      line.startsWith("diff --git ") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("new file mode") ||
      line.startsWith("deleted file mode") ||
      line.startsWith("old mode") ||
      line.startsWith("new mode") ||
      line.startsWith("similarity index") ||
      line.startsWith("rename from") ||
      line.startsWith("rename to") ||
      line === GIT_STAGED_MARKER ||
      line === GIT_UNSTAGED_MARKER
    ) {
      inHunk = false;
      result.push({ kind: "meta", text: line });
      continue;
    }
    const hunkMatch = HUNK_RE.exec(line);
    if (hunkMatch) {
      inHunk = true;
      oldLine = Number(hunkMatch[1]);
      newLine = Number(hunkMatch[2]);
      result.push({ kind: "hunk", text: line });
      continue;
    }
    if (!inHunk) {
      result.push({ kind: "meta", text: line });
      continue;
    }
    if (line.startsWith("+")) {
      result.push({ kind: "add", text: line.slice(1), newLine: newLine++ });
    } else if (line.startsWith("-")) {
      result.push({ kind: "del", text: line.slice(1), oldLine: oldLine++ });
    } else if (line.startsWith("\\")) {
      result.push({ kind: "meta", text: line });
    } else {
      const content = line.startsWith(" ") ? line.slice(1) : line;
      result.push({ kind: "context", text: content, oldLine: oldLine++, newLine: newLine++ });
    }
  }
  return result;
}

export function buildSideBySideRows(lines: ParsedDiffLine[]): SideBySideDiffRow[] {
  const rows: SideBySideDiffRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const current = lines[i];
    if (current.kind === "meta" || current.kind === "hunk") {
      rows.push({ kind: current.kind, metaText: current.text });
      i++;
      continue;
    }
    if (current.kind === "context") {
      rows.push({
        kind: "pair",
        left: { line: current.oldLine, text: current.text, kind: "context" },
        right: { line: current.newLine, text: current.text, kind: "context" },
      });
      i++;
      continue;
    }
    const dels: ParsedDiffLine[] = [];
    const adds: ParsedDiffLine[] = [];
    while (i < lines.length && lines[i].kind === "del") {
      dels.push(lines[i++]);
    }
    while (i < lines.length && lines[i].kind === "add") {
      adds.push(lines[i++]);
    }
    const maxLen = Math.max(dels.length, adds.length);
    for (let k = 0; k < maxLen; k++) {
      const d = dels[k];
      const a = adds[k];
      rows.push({
        kind: "pair",
        left: d ? { line: d.oldLine, text: d.text, kind: "del" } : { text: "", kind: "empty" },
        right: a ? { line: a.newLine, text: a.text, kind: "add" } : { text: "", kind: "empty" },
      });
    }
  }
  return rows;
}

export function renderVisibleWhitespace(text: string): string {
  return text.replace(/ /g, "·").replace(/\t/g, "→   ");
}
