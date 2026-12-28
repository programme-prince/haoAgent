import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { MessageRecord } from "@haoagent/shared";

const EDGE_REVEAL_WIDTH = 32;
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
  stageRef: React.RefObject<HTMLDivElement | null>;
  userMessages: MessageRecord[];
  activeMessageId: string;
  onJump: (messageId: string) => void;
}) {
  const { t, i18n } = useTranslation("editor");
  const { stageRef, userMessages, activeMessageId, onJump } = props;
  const railRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLButtonElement>(null);
  const tooltipId = useId();
  const [hoveredId, setHoveredId] = useState("");
  const [focusedId, setFocusedId] = useState("");
  const [previewY, setPreviewY] = useState<number | null>(null);
  const [pointerActive, setPointerActive] = useState(false);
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
    const stage = stageRef.current;
    const rail = railRef.current;
    const tooltip = tooltipRef.current;
    if (!stage || !rail || !tooltip) return;

    // Listen on the chat stage so the edge still belongs to the content beneath it.
    const isInEdge = ({ clientX, clientY }: PointerEvent) => {
      const stageRect = stage.getBoundingClientRect();
      return clientX >= stageRect.right - EDGE_REVEAL_WIDTH && clientX <= stageRect.right
        && clientY >= stageRect.top && clientY <= stageRect.bottom;
    };
    const isOverRail = ({ clientX, clientY }: PointerEvent, bounds: DOMRect) =>
      clientX >= bounds.left && clientX <= bounds.right && clientY >= bounds.top && clientY <= bounds.bottom;
    const trackPointer = (event: PointerEvent) => {
      if (event.pointerType === "touch" || event.buttons !== 0) return;
      const bounds = rail.getBoundingClientRect();
      const overRail = isOverRail(event, bounds);
      let overPreview = false;
      if (tooltip.matches("[data-hovered].visible")) {
        const preview = tooltip.getBoundingClientRect();
        // Keep the preview open across its gap without capturing events over chat content.
        overPreview = event.clientX >= preview.left && event.clientX < bounds.left
          && event.clientY >= preview.top && event.clientY <= preview.bottom;
      }
      if (!overRail && !overPreview) setHoveredId("");
      setPointerActive(overRail || overPreview || isInEdge(event));
    };
    const clearPointer = () => {
      setPointerActive(false);
      setHoveredId("");
    };
    const leaveStage = (event: PointerEvent) => {
      if (event.pointerType !== "touch") clearPointer();
    };
    const handleTap = (event: MouseEvent) => {
      if (!(event instanceof PointerEvent) || event.pointerType !== "touch") return;
      setHoveredId("");
      setPointerActive(event.target instanceof Node && stage.contains(event.target)
        && !rail.contains(event.target)
        && (isInEdge(event) || isOverRail(event, rail.getBoundingClientRect())));
    };
    const handleWindowBlur = () => {
      clearPointer();
      setWindowActive(false);
    };
    const handleWindowFocus = () => setWindowActive(true);

    stage.addEventListener("pointerenter", trackPointer, { passive: true });
    stage.addEventListener("pointermove", trackPointer, { capture: true, passive: true });
    stage.addEventListener("pointerleave", leaveStage, { passive: true });
    document.addEventListener("click", handleTap, true);
    window.addEventListener("blur", handleWindowBlur);
    window.addEventListener("focus", handleWindowFocus);
    return () => {
      stage.removeEventListener("pointerenter", trackPointer);
      stage.removeEventListener("pointermove", trackPointer, true);
      stage.removeEventListener("pointerleave", leaveStage);
      document.removeEventListener("click", handleTap, true);
      window.removeEventListener("blur", handleWindowBlur);
      window.removeEventListener("focus", handleWindowFocus);
    };
  }, [hasItems, stageRef]);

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
    <div
      className="msg-jump-rail-wrap"
      data-pointer-active={pointerActive || undefined}
      data-window-inactive={!windowActive || undefined}
    >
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
