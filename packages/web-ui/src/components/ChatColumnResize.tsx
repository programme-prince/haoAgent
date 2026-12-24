import { useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  CHAT_READING_PX_MIN,
  CHAT_READING_PX_MAX,
  resolveReadingWidthNumeric,
  useChatAppearance,
} from "../chat-appearance.js";

/**
 * Drag handle anchored to the reading column's (`.chat-stream`) right edge.
 * Dragging adjusts the `readingWidthPx` chat-appearance pref, which
 * `--chat-reading-width` applies to the message column, the floating composer
 * and the jump rail in sync. It sits inside `.canvas-scroll` (position:
 * relative is set by the rule in styles.css), so it stays clear of the
 * sidebars' own resize handles and the composer's send button.
 */
export function ChatColumnResize() {
  const { t } = useTranslation("misc");
  const { prefs, update } = useChatAppearance();
  const drag = useRef<{ x: number; width: number } | null>(null);

  const clampWidth = (handle: HTMLElement, width: number) => {
    // Cap to the stage's inner width so the column can never overflow the pane.
    const stage = handle.closest(".chat-stage");
    const stageWidth = stage ? stage.getBoundingClientRect().width - 40 : Number.MAX_SAFE_INTEGER;
    const cap = Math.min(CHAT_READING_PX_MAX, Math.max(CHAT_READING_PX_MIN, Math.floor(stageWidth)));
    return Math.round(Math.max(CHAT_READING_PX_MIN, Math.min(width, cap)));
  };

  const currentWidth = (handle: HTMLElement) => {
    const stream = handle.closest(".chat-stage")?.querySelector(".chat-stream");
    if (stream) return stream.getBoundingClientRect().width;
    // Fallback only when no `.chat-stream` is mounted yet: resolve from the
    // active preset (or px override) rather than assuming the default width.
    return resolveReadingWidthNumeric(prefs);
  };

  return (
    <button
      type="button"
      className="chat-column-resize"
      role="separator"
      aria-orientation="vertical"
      aria-label={t("panelResize.resizeChatColumn")}
      title={t("panelResize.resizeChatColumnTitle")}
      tabIndex={0}
      onDoubleClick={event => {
        event.stopPropagation();
        // Only clear the custom px width so the column falls back to the
        // `readingWidth` preset; other appearance prefs stay untouched.
        update({ readingWidthPx: null });
      }}
      onPointerDown={event => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, width: currentWidth(event.currentTarget) };
        event.currentTarget.dataset.dragging = "";
      }}
      onPointerMove={event => {
        if (!drag.current) return;
        update({ readingWidthPx: clampWidth(event.currentTarget, drag.current.width + (event.clientX - drag.current.x)) });
      }}
      onLostPointerCapture={event => {
        drag.current = null;
        delete event.currentTarget.dataset.dragging;
      }}
      onKeyDown={event => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        event.stopPropagation();
        const step = event.key === "ArrowRight" ? 16 : -16;
        update({ readingWidthPx: clampWidth(event.currentTarget, currentWidth(event.currentTarget) + step) });
      }}
      onClick={event => event.stopPropagation()}
    />
  );
}
