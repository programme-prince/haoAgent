import { diffArrays } from "diff";
import type { ToolCallSnapshot } from "@haoagent/shared";

export interface FileChange {
  path: string;
  label: string;
  lines: string[];
  startsAtFileBeginning?: boolean;
  // A historical Write may contain only the new contents, with no previous version.
  contentsOnly?: boolean;
}

function linesOf(text: string): string[] {
  return text ? text.replace(/\r?\n$/, "").split(/\r?\n/) : [];
}

function replacement(before: string, after: string): string[] {
  const oldLines = linesOf(before);
  const newLines = linesOf(after);
  const changes = diffArrays(oldLines, newLines, { maxEditLength: 1500, timeout: 60 });
  if (!changes) return [...oldLines.map(l => "-" + l), ...newLines.map(l => "+" + l)];
  return changes.flatMap(change => change.value.map(line =>
    (change.added ? "+" : change.removed ? "-" : " ") + line));
}

export function fileChanges(tool: ToolCallSnapshot): FileChange[] {
  const { args, filePatch } = tool;
  if (tool.status === "error") return [];
  if (filePatch) return [{
    path: filePatch.path, lines: filePatch.lines,
    label: filePatch.staged ? "待确认变更" : filePatch.kind === "create" ? "写入" : "编辑",
    startsAtFileBeginning: filePatch.kind === "create",
  }];
  if (tool.toolName === "fileChange" && Array.isArray(args.changes)) {
    return args.changes.flatMap(change => {
      if (typeof change?.diff !== "string" || typeof change.path !== "string") return [];
      const kind = change.kind?.type ?? change.kind;
      let lines = linesOf(change.diff);
      const start = lines.findIndex(line => /^@@ -\d+(?:,\d+)? \+\d+/.test(line));
      const hasHeader = start === 0 || (start > 0 && lines.slice(0, start).some(l => l.startsWith("--- ")));
      if (hasHeader) lines = lines.slice(start);
      else if (kind === "add" || kind === "delete") {
        lines = lines.map(line => (kind === "add" ? "+" : "-") + line);
      }
      return [{ path: change.kind?.move_path ?? change.kind?.movePath ?? change.path, lines,
        label: kind === "add" ? "写入" : kind === "delete" ? "删除" : "编辑",
        startsAtFileBeginning: kind === "add" || kind === "delete" }];
    });
  }
  const path = args.file_path ?? args.path ?? args.Path ?? args.target_file ?? args.TargetFile ?? args.AbsolutePath;
  if (typeof path !== "string") return [];
  const name = tool.toolName.toLowerCase();
  const content = typeof args.content === "string" ? args.content : typeof args.Content === "string" ? args.Content : undefined;
  if ((name === "write" || name === "write_file" || name === "write_to_file") && content !== undefined) {
    const created = /file created successfully/i.test(tool.resultPreview ?? "");
    return [{ path, label: "写入", lines: linesOf(content).map(l => "+" + l),
      contentsOnly: !created, startsAtFileBeginning: true }];
  }
  if (name === "edit" || name === "edit_file" || name === "multiedit") {
    const edits = name === "multiedit" && Array.isArray(args.edits) ? args.edits : [args];
    if (!edits.every(e => typeof e?.old_string === "string" && typeof e.new_string === "string")) return [];
    return [{ path, label: edits.some(e => e.replace_all) ? "编辑（单处示例）" : "编辑",
      lines: edits.flatMap(e => replacement(e.old_string, e.new_string)) }];
  }
  return [];
}

export function fileChangeRows(change: FileChange) {
  let before = change.startsAtFileBeginning ? 1 : undefined;
  let after = before;
  return change.lines.map(line => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      before = Number(hunk[1]);
      after = Number(hunk[2]);
      return { kind: "hunk", text: line } as const;
    }
    if (line.startsWith("\\")) return { kind: "note", text: line } as const;
    const marker = line[0];
    const kind = change.contentsOnly ? "context" : marker === "+" ? "add" : marker === "-" ? "remove" : "context";
    const oldNumber = kind !== "add" && !change.contentsOnly && before !== undefined ? before++ : undefined;
    const newNumber = kind !== "remove" && after !== undefined ? after++ : undefined;
    const text = marker === "+" || marker === "-" || marker === " " ? line.slice(1) : line;
    return { kind, text, oldNumber, newNumber } as const;
  });
}
