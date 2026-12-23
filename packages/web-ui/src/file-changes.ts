import { diffArrays } from "diff";
import type { ToolCallSnapshot } from "@haoagent/shared";
import { tr } from "./i18n/tr.js";

export type FileChangeVerb = "write" | "edit" | "delete" | "pending" | "editSingleSample";

export interface FileChange {
  path: string;
  /**
   * Display label. This is localized text, so never compare against it; branch on
   * `verb` instead (see `ActivityTrace.tsx`).
   */
  label: string;
  /** Language-independent kind of change, for logic and styling. */
  verb?: FileChangeVerb;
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
  if (filePatch) {
    const verb: FileChangeVerb = filePatch.staged
      ? "pending"
      : filePatch.kind === "create" ? "write" : "edit";
    return [{
      path: filePatch.path, lines: filePatch.lines, verb,
      label: verb === "pending"
        ? tr("inspector:fileChangesLib.pendingChange")
        : verb === "write"
          ? tr("inspector:fileChangesLib.write")
          : tr("inspector:fileChangesLib.edit"),
      startsAtFileBeginning: filePatch.kind === "create",
    }];
  }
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
      const verb: FileChangeVerb = kind === "add" ? "write" : kind === "delete" ? "delete" : "edit";
      return [{ path: change.kind?.move_path ?? change.kind?.movePath ?? change.path, lines, verb,
        label: verb === "write"
          ? tr("inspector:fileChangesLib.write")
          : verb === "delete"
            ? tr("inspector:fileChangesLib.delete")
            : tr("inspector:fileChangesLib.edit"),
        startsAtFileBeginning: kind === "add" || kind === "delete" }];
    });
  }
  const path = args.file_path ?? args.path ?? args.Path ?? args.target_file ?? args.TargetFile ?? args.AbsolutePath;
  if (typeof path !== "string") return [];
  const name = tool.toolName.toLowerCase();
  const content = typeof args.content === "string" ? args.content : typeof args.Content === "string" ? args.Content : undefined;
  if ((name === "write" || name === "write_file" || name === "write_to_file") && content !== undefined) {
    const created = /file created successfully/i.test(tool.resultPreview ?? "");
    return [{ path, verb: "write", label: tr("inspector:fileChangesLib.write"), lines: linesOf(content).map(l => "+" + l),
      contentsOnly: !created, startsAtFileBeginning: true }];
  }
  if (name === "edit" || name === "edit_file" || name === "multiedit") {
    const edits = name === "multiedit" && Array.isArray(args.edits) ? args.edits : [args];
    if (!edits.every(e => typeof e?.old_string === "string" && typeof e.new_string === "string")) return [];
    const verb: FileChangeVerb = edits.some(e => e.replace_all) ? "editSingleSample" : "edit";
    return [{ path, verb,
      label: verb === "editSingleSample"
        ? tr("inspector:fileChangesLib.editSingleSample")
        : tr("inspector:fileChangesLib.edit"),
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
