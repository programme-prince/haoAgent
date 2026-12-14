import React, { useEffect, useRef, useState } from "react";

export type InlineRenameTarget = {
  kind: "bot" | "channel" | "project";
  id: string;
  initialValue: string;
};

export function resolveInlineRenameCommit(
  initialValue: string,
  draftValue: string
): { action: "commit"; value: string } | { action: "cancel" } {
  const trimmed = draftValue.trim();
  if (!trimmed || trimmed === initialValue.trim()) {
    return { action: "cancel" };
  }
  return { action: "commit", value: trimmed };
}

export function InlineRenameInput(props: {
  initialValue: string;
  ariaLabel: string;
  maxLength?: number;
  disabled?: boolean;
  onCommit: (nextValue: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(props.initialValue);
  const inputRef = useRef<HTMLInputElement>(null);
  const doneRef = useRef(false);
  const mountedRef = useRef(false);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.select();
    const raf = requestAnimationFrame(() => {
      mountedRef.current = true;
      if (inputRef.current && document.activeElement !== inputRef.current) {
        inputRef.current.focus();
        inputRef.current.select();
      }
    });
    return () => cancelAnimationFrame(raf);
  }, []);

  const finishCommit = () => {
    if (doneRef.current || props.disabled) return;
    doneRef.current = true;
    const resolution = resolveInlineRenameCommit(props.initialValue, value);
    if (resolution.action === "commit") {
      props.onCommit(resolution.value);
    } else {
      props.onCancel();
    }
  };

  const finishCancel = () => {
    if (doneRef.current || props.disabled) return;
    doneRef.current = true;
    props.onCancel();
  };

  return (
    <input
      ref={inputRef}
      type="text"
      className="inline-rename-input"
      aria-label={props.ariaLabel}
      maxLength={props.maxLength ?? 80}
      disabled={props.disabled}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Enter") {
          e.preventDefault();
          finishCommit();
        } else if (e.key === "Escape") {
          e.preventDefault();
          finishCancel();
        }
      }}
      onBlur={() => {
        if (!mountedRef.current) return;
        finishCommit();
      }}
    />
  );
}
