import { useId, type Ref } from "react";
import { IconChat, IconChevronUp, IconPaperclip } from "../icons.js";
import { summarizeComposerDraft } from "../composer-collapse.js";

interface ComposerCollapsedBarProps {
  draft: string;
  attachmentCount: number;
  placeholder: string;
  pendingAriaLabel: string;
  expandAriaLabel: string;
  expandTitle: string;
  editorId: string;
  buttonRef: Ref<HTMLButtonElement>;
  onExpand: () => void;
}

export function ComposerCollapsedBar({
  draft,
  attachmentCount,
  placeholder,
  pendingAriaLabel,
  expandAriaLabel,
  expandTitle,
  editorId,
  buttonRef,
  onExpand,
}: ComposerCollapsedBarProps) {
  const descriptionId = useId();
  const summary = summarizeComposerDraft(draft);
  const hasPending = Boolean(summary) || attachmentCount > 0;
  return (
    <button
      ref={buttonRef}
      type="button"
      className="composer-collapsed-bar"
      aria-controls={editorId}
      aria-expanded={false}
      aria-label={expandAriaLabel}
      aria-describedby={hasPending ? descriptionId : undefined}
      title={expandTitle}
      onClick={onExpand}
    >
      <IconChat size={16} />
      <span className="composer-collapsed-copy">
        {summary || placeholder}
      </span>
      {hasPending && (
        <span className="composer-collapsed-pending" aria-hidden="true">
          {attachmentCount > 0 && <IconPaperclip size={12} />}
          <span className="composer-collapsed-dot" />
        </span>
      )}
      {hasPending && <span id={descriptionId} hidden>{pendingAriaLabel}{summary && ` ${summary}`}</span>}
      <IconChevronUp size={16} />
    </button>
  );
}
