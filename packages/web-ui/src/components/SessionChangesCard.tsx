import { type Annotate, type DiffAnchor, contentVersion, diffLabel, isWorkspacePath } from "../code-references.js";
import React, { useState } from "react";
import {
  IconChevronDown,
  IconChevronRight,
  IconExternalLink,
  IconFile,
  IconGitFork,
} from "../icons.js";
import { fileChangeRows } from "../file-changes.js";
import type { SessionFileChange } from "../session-changes.js";
import { formatDiffCount, splitFilePath } from "./git-utils.js";

const MAX_DIFF_ROWS = 200;

function SessionChangeDiff({ file, onAnnotate }: { file: SessionFileChange; onAnnotate?: Annotate }) {
  const rows = file.changes.flatMap((change, i) => {
    const version = contentVersion(change.lines.join("\n"));
    const base = `会话补丁 ${i + 1} · ${version}`;
    return fileChangeRows(change).map((row, j) => ({ row, version, base, fragment: j + 1 }));
  });
  const visible = rows.slice(0, MAX_DIFF_ROWS);

  return (
    <div className="session-change-diff">
      <div className="file-change-lines">
        {visible.map(({ row, version, base, fragment }, index) => {
          if (row.kind === "hunk" || row.kind === "note") {
            return (
              <div key={index} className="file-change-range">
                {row.text}
              </div>
            );
          }
          const anchor: DiffAnchor | undefined = row.kind === "context" ? undefined : {
            path: file.relPath, side: row.kind, line: row.oldNumber ?? row.newNumber,
            text: row.text, version, base, fragment,
          };
          return (
            <div key={index} className={`file-change-line ${row.kind}`}>
              {anchor && onAnnotate && isWorkspacePath(file.relPath) && (
                <button type="button" className="diff-annotate" title="添加行批注" aria-label={`批注 ${diffLabel(anchor)}`}
                  onClick={() => onAnnotate(anchor)}>{anchor.line ?? "+"}</button>
              )}
              <span className="file-change-marker" aria-hidden="true">
                {row.kind === "add" ? "+" : row.kind === "remove" ? "−" : ""}
              </span>
              <code className="file-change-code">{row.text || " "}</code>
            </div>
          );
        })}
        {rows.length > MAX_DIFF_ROWS && (
          <div className="file-change-range">
            仅显示前 {MAX_DIFF_ROWS} 行，共 {rows.length} 行
          </div>
        )}
      </div>
    </div>
  );
}

export function SessionChangesCard({
  changes,
  onAnnotate,
  onOpenChange,
}: {
  changes: SessionFileChange[];
  onAnnotate?: Annotate;
  onOpenChange: (change: SessionFileChange) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());

  if (changes.length === 0) return null;
  const additions = changes.reduce((sum, change) => sum + change.additions, 0);
  const deletions = changes.reduce((sum, change) => sum + change.deletions, 0);
  const toggleFile = (key: string) =>
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <section className="session-changes-card" aria-label="本次会话文件改动">
      <button
        type="button"
        className="session-changes-head"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((value) => !value)}
      >
        <IconGitFork size={13} />
        <span className="session-changes-count">{changes.length} 个已更改的文件</span>
        <span className="session-changes-scope">本次会话</span>
        {(additions > 0 || deletions > 0) && (
          <span className="git-stat-pair session-changes-total">
            {additions > 0 && <span className="git-stat-add">+{formatDiffCount(additions)}</span>}
            {deletions > 0 && <span className="git-stat-del">-{formatDiffCount(deletions)}</span>}
          </span>
        )}
        <span className="session-changes-spacer" />
        <span className="session-changes-toggle">
          {collapsed ? "展开" : "收起"}
          <IconChevronDown size={12} className={collapsed ? undefined : "open"} />
        </span>
      </button>
      {!collapsed && (
        <div className="session-changes-list">
          {changes.map((change) => {
            const isOpen = expanded.has(change.key);
            const { name, dir } = splitFilePath(change.relPath);
            return (
              <div key={change.key} className={`session-change-item ${isOpen ? "open" : ""}`}>
                <div className="session-change-row">
                  <button
                    type="button"
                    className="session-change-main"
                    aria-expanded={isOpen}
                    title={`${change.relPath} · ${isOpen ? "收起改动" : "展开改动"}`}
                    onClick={() => toggleFile(change.key)}
                  >
                    <IconFile size={13} />
                    <span className="session-change-name">{name}</span>
                    {dir && <span className="session-change-dir">{dir}</span>}
                    <span className="session-change-stats">
                      {change.additions > 0 && (
                        <span className="git-stat-add">+{formatDiffCount(change.additions)}</span>
                      )}
                      {change.deletions > 0 && (
                        <span className="git-stat-del">-{formatDiffCount(change.deletions)}</span>
                      )}
                    </span>
                    <IconChevronRight size={12} className="session-change-chevron" />
                  </button>
                  <button
                    type="button"
                    className="session-change-open"
                    title="在编辑器中打开"
                    aria-label={`在编辑器中打开 ${change.relPath}`}
                    onClick={() => onOpenChange(change)}
                  >
                    <IconExternalLink size={12} />
                  </button>
                </div>
                {isOpen && <SessionChangeDiff file={change} onAnnotate={onAnnotate} />}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
