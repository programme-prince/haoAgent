import type React from "react";
import { IconChat, IconChevronUp, IconPaperclip } from "../icons.js";
import { summarizeComposerDraft } from "../composer-collapse.js";

interface ComposerCollapsedBarProps {
  draft: string;
  attachmentCount: number;
  placeholder: string;
  pendingAriaLabel: string;
  expandAriaLabel: string;
  expandTitle: string;
  onExpand: () => void;
  onDragEnter?: React.DragEventHandler<HTMLElement>;
  onDragOver?: React.DragEventHandler<HTMLElement>;
  onDragLeave?: React.DragEventHandler<HTMLElement>;
  onDrop?: React.DragEventHandler<HTMLElement>;
}

export function ComposerCollapsedBar({
  draft,
  attachmentCount,
  placeholder,
  pendingAriaLabel,
  expandAriaLabel,
  expandTitle,
  onExpand,
  onDragEnter,
  onDragOver,
  onDragLeave,
  onDrop,
}: ComposerCollapsedBarProps) {
  const hasPending = Boolean(draft.trim()) || attachmentCount > 0;
  return (
    <button
      type="button"
      className="composer-collapsed-bar"
      aria-expanded={false}
      aria-label={expandAriaLabel}
      title={expandTitle}
      onClick={onExpand}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onExpand();
        }
      }}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <IconChat size={16} />
      <span className="composer-collapsed-copy">
        {draft.trim() ? summarizeComposerDraft(draft) : placeholder}
      </span>
      {hasPending && (
        <span className="composer-collapsed-pending" aria-label={pendingAriaLabel}>
          {attachmentCount > 0 && <IconPaperclip size={12} />}
          <span className="composer-collapsed-dot" aria-hidden="true" />
        </span>
      )}
      <span className="composer-collapsed-spacer" />
      <IconChevronUp size={16} />
    </button>
  );
}
