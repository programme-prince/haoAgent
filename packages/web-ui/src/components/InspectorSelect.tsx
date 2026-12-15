import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { IconCheck, IconChevronDown, IconChevronRight, IconSearch } from "../icons.js";

export interface InspectorSelectOption {
  value: string;
  label: string;
  sublabel?: string;
  badge?: string;
  icon?: React.ReactNode;
  disabled?: boolean;
  keywords?: string;
}

interface PopoverGeometry {
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  maxHeight: number;
}

function useAnchoredPopover(
  open: boolean,
  anchorRef: React.RefObject<HTMLElement | null>,
  desiredWidth: number,
  onClose: () => void
) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [geom, setGeom] = useState<PopoverGeometry | null>(null);

  useLayoutEffect(() => {
    if (!open || !anchorRef.current) return;
    const update = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const margin = 10;
      const width = Math.min(Math.max(desiredWidth, rect.width), window.innerWidth - margin * 2);
      const rawLeft = rect.right - width;
      const left = Math.max(margin, Math.min(rawLeft, window.innerWidth - width - margin));

      const spaceBelow = window.innerHeight - rect.bottom - margin - 4;
      const spaceAbove = rect.top - margin - 4;
      const preferBelow = spaceBelow >= 210 || spaceBelow >= spaceAbove;
      const maxHeight = Math.max(140, Math.min(340, preferBelow ? spaceBelow : spaceAbove));

      if (preferBelow) {
        setGeom({ top: rect.bottom + 4, left, width, maxHeight });
      } else {
        setGeom({ bottom: window.innerHeight - rect.top + 4, left, width, maxHeight });
      }
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open, anchorRef, desiredWidth]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        menuRef.current &&
        !menuRef.current.contains(target) &&
        anchorRef.current &&
        !anchorRef.current.contains(target)
      ) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        anchorRef.current?.focus();
        onClose();
      } else if (e.key === "Tab") {
        anchorRef.current?.focus();
        onClose();
      } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        const options = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("[role=option]:enabled") ?? []);
        if (!options.length) return;
        e.stopPropagation();
        e.preventDefault();
        const index = options.indexOf(document.activeElement as HTMLButtonElement);
        const next = index < 0 ? (e.key === "ArrowDown" ? 0 : options.length - 1) : (index + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
        options[next].focus();
      }
    };
    document.addEventListener("mousedown", onMouseDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onMouseDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, anchorRef, onClose]);

  return { menuRef, geom };
}

function PopoverMenu(props: {
  id?: string;
  open: boolean;
  anchorRef: React.RefObject<HTMLElement | null>;
  title?: string;
  value: string;
  options: InspectorSelectOption[];
  searchable?: boolean;
  searchPlaceholder?: string;
  width?: number;
  footerAction?: { label: string; onClick: () => void };
  onSelect: (value: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const showSearch = props.searchable ?? props.options.length >= 7;
  const { menuRef, geom } = useAnchoredPopover(
    props.open,
    props.anchorRef,
    props.width ?? 268,
    props.onClose
  );

  useEffect(() => {
    if (!props.open) {
      setQuery("");
      return;
    }
    if (showSearch) {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [props.open, showSearch]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return props.options;
    return props.options.filter((opt) => {
      const hay = `${opt.label} ${opt.sublabel ?? ""} ${opt.badge ?? ""} ${opt.keywords ?? ""} ${opt.value}`.toLowerCase();
      return hay.includes(q);
    });
  }, [props.options, query]);

  if (!props.open || !geom) return null;

  return createPortal(
    <div
      ref={menuRef}
      id={props.id}
      className="ins-pop-menu"
      role="listbox"
      aria-label={props.title || "选择选项"}
      style={{
        left: geom.left,
        width: geom.width,
        maxHeight: geom.maxHeight,
        ...(geom.top !== undefined ? { top: geom.top } : { bottom: geom.bottom }),
      }}
    >
      {showSearch ? (
        <div className="ins-pop-search-wrap">
          <IconSearch size={13} className="ins-pop-search-icon" />
          <input
            ref={searchInputRef}
            type="text"
            className="ins-pop-search"
            placeholder={props.searchPlaceholder || "搜索选项..."}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      ) : props.title ? (
        <div className="ins-pop-header">{props.title}</div>
      ) : null}

      <div className="ins-pop-list">
        {filtered.length === 0 ? (
          <div className="ins-pop-empty">无匹配项</div>
        ) : (
          filtered.map((opt) => {
            const selected = opt.value === props.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={selected}
                disabled={opt.disabled}
                className={`ins-pop-option ${selected ? "selected" : ""}`}
                title={opt.sublabel ? `${opt.label} · ${opt.sublabel}` : opt.label}
                onClick={() => {
                  props.anchorRef.current?.focus();
                  props.onSelect(opt.value);
                  props.onClose();
                }}
              >
                {opt.icon && (
                  <span className="ins-pop-opt-icon" aria-hidden="true">
                    {opt.icon}
                  </span>
                )}
                <span className="ins-pop-opt-body">
                  <span className="ins-pop-opt-head">
                    <span className="ins-pop-opt-label">{opt.label}</span>
                    {opt.badge && <span className="ins-pop-opt-badge">{opt.badge}</span>}
                  </span>
                  {opt.sublabel && <span className="ins-pop-opt-sub">{opt.sublabel}</span>}
                </span>
                <span className="ins-pop-opt-check" aria-hidden="true">
                  {selected && <IconCheck size={13.5} />}
                </span>
              </button>
            );
          })
        )}
      </div>

      {props.footerAction && (
        <div className="ins-pop-footer">
          <button
            type="button"
            className="ins-pop-footer-btn"
            onClick={() => {
              props.onClose();
              props.footerAction!.onClick();
            }}
          >
            {props.footerAction.label}
          </button>
        </div>
      )}
    </div>,
    document.body
  );
}

/** Full grouped settings row with a custom portal popover picker */
export function InspectorSelectRow(props: {
  icon: React.ReactNode;
  label: string;
  description?: string;
  value: string;
  displayValue?: string;
  displayIcon?: React.ReactNode;
  options: InspectorSelectOption[];
  disabled?: boolean;
  popoverTitle?: string;
  popoverWidth?: number;
  searchable?: boolean;
  searchPlaceholder?: string;
  footerAction?: { label: string; onClick: () => void };
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const selected = props.options.find((o) => o.value === props.value);
  const shownText = props.displayValue ?? selected?.label ?? props.value;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={props.disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={`ins-group-row ${open ? "is-open" : ""}`}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="ins-group-row-icon">{props.icon}</span>
        {props.description ? (
          <span className="ins-group-row-body">
            <span className="ins-group-row-title">{props.label}</span>
            <span className="ins-group-row-sub">{props.description}</span>
          </span>
        ) : (
          <span className="ins-group-row-label">{props.label}</span>
        )}
        <span className="ins-row-select-value" title={shownText}>
          {props.displayIcon && (
            <span className="ins-row-select-icon" aria-hidden="true">
              {props.displayIcon}
            </span>
          )}
          <span className="ins-row-select-text">{shownText}</span>
        </span>
        <IconChevronRight size={13} className={`ins-row-chevron ${open ? "open" : ""}`} />
      </button>

      <PopoverMenu
        open={open}
        anchorRef={triggerRef}
        title={props.popoverTitle}
        value={props.value}
        options={props.options}
        searchable={props.searchable}
        searchPlaceholder={props.searchPlaceholder}
        width={props.popoverWidth}
        footerAction={props.footerAction}
        onSelect={props.onChange}
        onClose={() => setOpen(false)}
      />
    </>
  );
}

/** Compact inline select button (for inline forms like Automation creation) */
export function InspectorCompactSelect(props: {
  showIcon?: boolean;
  ariaLabel?: string;
  value: string;
  options: InspectorSelectOption[];
  disabled?: boolean;
  popoverTitle?: string;
  onChange: (value: string) => void;
}) {
  const listboxId = React.useId();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const selected = props.options.find((o) => o.value === props.value);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={props.disabled}
        aria-haspopup="listbox"
        aria-controls={open ? listboxId : undefined}
        aria-expanded={open}
        className={`ins-compact-select ${open ? "is-open" : ""}`}
        aria-label={props.ariaLabel}
        onClick={() => setOpen((v) => !v)}
      >
        {props.showIcon && selected?.icon}
        <span className="ins-compact-select-text">{selected?.label ?? props.value}</span>
        <IconChevronDown size={12} className={`ins-compact-select-chevron ${open ? "open" : ""}`} />
      </button>

      <PopoverMenu
        id={listboxId}
        open={open}
        anchorRef={triggerRef}
        title={props.popoverTitle}
        value={props.value}
        options={props.options}
        width={196}
        onSelect={props.onChange}
        onClose={() => setOpen(false)}
      />
    </>
  );
}
