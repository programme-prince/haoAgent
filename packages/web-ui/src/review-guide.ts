import { type DiffAnchor, contentVersion, gitBases, isWorkspacePath } from "./code-references.js";
import { tr } from "./i18n/tr.js";
import { parseUnifiedDiff } from "./components/git-utils.js";
import { fileChangeRows } from "./file-changes.js";
import type { SessionFileChange } from "./session-changes.js";

export type GuideFile = { path: string; version: string; anchors: DiffAnchor[] };

export function guideAllowed(path: string) {
  return isWorkspacePath(path) && path.length <= 300 &&
    !/(^|[\\/])(?:\.env(?:\.|$)|\.ssh|\.aws|\.npmrc|\.git(?:[\\/]|$)|id_(?:rsa|ed25519)|credentials|secrets?)|\.(pem|pfx|key|p12)$/i.test(path);
}

export function sessionRows(file: SessionFileChange) {
  return file.changes.flatMap((change, i) => {
    const version = contentVersion(change.lines.join("\n"));
    const base = tr("editor:reviewGuideLib.sessionPatch", { index: i + 1, version });
    return fileChangeRows(change).map((row, j) => {
      const anchor: DiffAnchor | undefined = row.kind === "add" || row.kind === "remove" ? {
        path: file.relPath, side: row.kind, line: row.oldNumber ?? row.newNumber,
        text: row.text, version, base, fragment: j + 1,
      } : undefined;
      return { row, anchor };
    });
  });
}

export function gitGuideFile(path: string, text: string, git: DiffAnchor["git"]): GuideFile {
  const version = contentVersion(text);
  const rows = parseUnifiedDiff(text).slice(0, 3000);
  const bases = gitBases(rows.map(row => row.kind === "meta" ? row.text : undefined), git);
  const anchors: DiffAnchor[] = [];
  rows.forEach((row, i) => {
    if (anchors.length === 40 || (row.kind !== "add" && row.kind !== "del")) return;
    anchors.push({ path, git, line: row.oldLine ?? row.newLine, side: row.kind === "add" ? "add" : "remove",
      text: row.text, base: bases[i], version });
  });
  return { path, version, anchors };
}

// Model output only indexes this local table. It cannot introduce paths, code or line numbers.
export function guideExcerpts(files: GuideFile[]) {
  return files.map(({ path, anchors }) => ({
    path,
    lines: anchors.slice(0, 40).map(a => {
      const text = `${a.side === "add" ? "+" : "-"}${a.line ?? "?"} ${a.text}`;
      return text.length > 300 ? text.slice(0, 299) + "…" : text;
    }),
  }));
}

export function anchorKey(anchor: DiffAnchor) {
  return JSON.stringify([anchor.path, anchor.base, anchor.line, anchor.fragment, anchor.side]);
}
