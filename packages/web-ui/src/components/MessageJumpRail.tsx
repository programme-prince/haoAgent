import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { MessageRecord } from "@haoagent/shared";

const jumpRailNumberFormatters = new Map<string, Intl.NumberFormat>();

function getJumpRailNumberFormatter(locale?: string): Intl.NumberFormat {
  const key = locale || "default";
  let formatter = jumpRailNumberFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale);
    if (jumpRailNumberFormatters.size >= 16) jumpRailNumberFormatters.clear();
    jumpRailNumberFormatters.set(key, formatter);
  }
  return formatter;
}

function extractPreview(content: string, fallback: string): string {
  const cleaned = content
    .replace(/^>[^\n]*\n+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || content.replace(/\s+/g, " ").trim() || fallback;
}

function revealTick(rail: HTMLDivElement, button: HTMLButtonElement) {
  const viewport = rail.getBoundingClientRect();
  const tick = button.getBoundingClientRect();
  // Scroll only the rail. scrollIntoView can also move the surrounding chat.
  if (tick.top < viewport.top) rail.scrollTop -= Math.ceil(viewport.top - tick.top);
  else if (tick.bottom > viewport.bottom) rail.scrollTop += Math.ceil(tick.bottom - viewport.bottom);
}

export const MessageJumpRail = React.memo(function MessageJumpRail(props: {
  userMessages: MessageRecord[];
  activeMessageId: string;
  onJump: (messageId: string) => void;
}) {
  const { t, i18n } = useTranslation("editor");
  const { userMessages, activeMessageId, onJump } = props;
  const railRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLButtonElement>(null);
  const tooltipId = useId();
  const [hoveredId, setHoveredId] = useState("");
  const [focusedId, setFocusedId] = useState("");
  const [previewY, setPreviewY] = useState<number | null>(null);
  const [windowActive, setWindowActive] = useState(true);

  const items = useMemo(() => {
    const numbers = getJumpRailNumberFormatter(i18n.resolvedLanguage);
    return userMessages.map((message, index) => {
      const number = numbers.format(index + 1);
      return { message, number, label: t("jumpRail.jumpTo", { index: number }) };
    });
  }, [userMessages, i18n.resolvedLanguage, t]);
  const requestedIndex = items.findIndex(({ message }) => message.id === activeMessageId);
  const activeIndex = requestedIndex >= 0 ? requestedIndex : items.length - 1;
  const effectiveActiveId = items[activeIndex]?.message.id;
  const tabStopId = items.find(({ message }) => message.id === focusedId)?.message.id ?? effectiveActiveId;
  const hasItems = items.length > 0;
  const previewItem = items.find(({ message }) => message.id === (hoveredId || focusedId));

  useEffect(() => {
    const rail = railRef.current;
    const tooltip = tooltipRef.current;
    if (!rail || !tooltip) return;

    // Ticks are always visible, so pointer tracking only decides whether the
    // hover preview stays open. Listening on the document keeps the preview
    // alive across the gap between the rail and the tooltip without that gap
    // ever capturing events over chat content.
    const isInside = ({ clientX, clientY }: PointerEvent, bounds: DOMRect) =>
      clientX >= bounds.left && clientX <= bounds.right && clientY >= bounds.top && clientY <= bounds.bottom;
    const trackPointer = (event: PointerEvent) => {
      if (event.pointerType === "touch" || event.buttons !== 0) return;
      const bounds = rail.getBoundingClientRect();
      let keep = isInside(event, bounds);
      if (!keep && tooltip.matches("[data-hovered].visible")) {
        const preview = tooltip.getBoundingClientRect();
        // The tooltip opens to the right of the rail; hovering the gap or the
        // preview body itself keeps it open without capturing events there.
        keep = event.clientX > bounds.right && event.clientX <= preview.right
          && event.clientY >= preview.top && event.clientY <= preview.bottom;
      }
      if (!keep) setHoveredId("");
    };
    const clearPointer = () => setHoveredId("");
    const handleTap = (event: MouseEvent) => {
      if (!(event instanceof PointerEvent) || event.pointerType !== "touch") return;
      clearPointer();
    };
    const handleWindowBlur = () => {
      clearPointer();
      setWindowActive(false);
    };
    const handleWindowFocus = () => setWindowActive(true);

    document.addEventListener("pointermove", trackPointer, { capture: true, passive: true });
    document.addEventListener("pointerleave", clearPointer, { passive: true });
    document.addEventListener("click", handleTap, true);
    window.addEventListener("blur", handleWindowBlur);
    window.addEventListener("focus", handleWindowFocus);
    return () => {
      document.removeEventListener("pointermove", trackPointer, true);
      document.removeEventListener("pointerleave", clearPointer);
      document.removeEventListener("click", handleTap, true);
      window.removeEventListener("blur", handleWindowBlur);
      window.removeEventListener("focus", handleWindowFocus);
    };
  }, [hasItems]);

  const syncPreviewPosition = useCallback(() => {
    const rail = railRef.current;
    const button = previewRef.current;
    if (!rail || !button) {
      setPreviewY(null);
      return;
    }
    const center = button.offsetTop - rail.scrollTop + button.offsetHeight / 2;
    setPreviewY(center > 0 && center < rail.clientHeight ? rail.offsetTop + center : null);
  }, []);

  const syncRailPosition = useCallback(() => {
    const rail = railRef.current;
    const target = rail?.querySelector<HTMLButtonElement>("button:focus-visible")
      ?? rail?.querySelector<HTMLButtonElement>('[aria-current="true"]');
    if (rail && target) revealTick(rail, target);
    syncPreviewPosition();
  }, [syncPreviewPosition]);

  // Prepending moves the active button. Refreshing message content can keep the rail where the user left it.
  useLayoutEffect(syncRailPosition, [effectiveActiveId, activeIndex, syncRailPosition]);
  useLayoutEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    const observer = new ResizeObserver(syncRailPosition);
    observer.observe(rail);
    return () => observer.disconnect();
  }, [hasItems, syncRailPosition]);
  useLayoutEffect(syncPreviewPosition, [previewItem, syncPreviewPosition]);

  if (!hasItems) return null;
  const previewVisible = windowActive && !!previewItem && previewY !== null;

  return (
    <div className="msg-jump-rail-wrap">
      <div
        ref={tooltipRef}
        id={tooltipId}
        className={`msg-jump-tooltip ${previewVisible ? "visible" : ""}`}
        data-hovered={!!hoveredId || undefined}
        style={{ transform: `translate3d(0, ${previewY ?? 0}px, 0) translateY(-50%)` }}
        role="tooltip"
        aria-hidden={!previewVisible}
      >
        {previewItem && (
          <>
            <span className="msg-jump-tooltip-index" aria-hidden="true">#{previewItem.number}</span>
            <span className="msg-jump-tooltip-text">{extractPreview(previewItem.message.content, t("jumpRail.attachmentPreview"))}</span>
          </>
        )}
      </div>

      <div
        ref={railRef}
        className="msg-jump-rail"
        role="toolbar"
        aria-orientation="vertical"
        aria-label={t("jumpRail.ariaLabel")}
        onScroll={syncPreviewPosition}
        onKeyDown={(event) => {
          const rail = event.currentTarget;
          const button = event.target;
          if (!(button instanceof HTMLButtonElement)) return;
          let target: Element | null;
          switch (event.key) {
            case "ArrowUp": target = button.previousElementSibling; break;
            case "ArrowDown": target = button.nextElementSibling; break;
            case "Home": target = rail.firstElementChild; break;
            case "End": target = rail.lastElementChild; break;
            default: return;
          }
          event.preventDefault();
          if (target instanceof HTMLButtonElement) {
            setHoveredId("");
            revealTick(rail, target);
            target.focus({ preventScroll: true });
          }
        }}
      >
        {items.map(({ message, label }) => {
          const isActive = message.id === effectiveActiveId;
          const isPreview = message.id === previewItem?.message.id;
          return (
            <button
              key={message.id}
              ref={isPreview ? previewRef : undefined}
              type="button"
              className="msg-jump-tick"
              aria-current={isActive || undefined}
              aria-label={label}
              aria-describedby={isPreview && previewVisible ? tooltipId : undefined}
              tabIndex={message.id === tabStopId ? 0 : -1}
              onPointerEnter={(event) => {
                if (event.pointerType !== "touch" && event.buttons === 0) setHoveredId(message.id);
              }}
              onFocus={() => setFocusedId(message.id)}
              onBlur={() => setFocusedId("")}
              onClick={() => onJump(message.id)}
            >
              <span className="msg-jump-tick-bar" />
            </button>
          );
        })}
      </div>
    </div>
  );
});
