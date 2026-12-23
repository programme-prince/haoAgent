import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

export function usePanelWidth(side: "left" | "right" | "side-chat") {
  const key = `haoagent:panel-width:${side}`;
  const [width, setWidth] = useState<number | null>(() => {
    try {
      const value = Number(localStorage.getItem(key));
      return Number.isFinite(value) && value > 0 ? value : null;
    } catch {
      return null;
    }
  });
  useEffect(() => {
    try {
      if (width === null) localStorage.removeItem(key);
      else localStorage.setItem(key, String(width));
    } catch { /* optional persistence */ }
  }, [key, width]);
  return [width, setWidth] as const;
}

export function PanelResizeHandle({ side, onResize }: {
  side: "left" | "right";
  onResize: (width: number | null) => void;
}) {
  const { t } = useTranslation("misc");
  const drag = useRef<{ x: number; width: number } | null>(null);
  const direction = side === "left" ? 1 : -1;
  const resize = (handle: HTMLDivElement, width: number) => {
    const limits = getComputedStyle(handle.parentElement!);
    const min = parseFloat(limits.minWidth) || 0;
    const max = parseFloat(limits.maxWidth) || window.innerWidth;
    onResize(Math.round(Math.max(min, Math.min(width, max))));
  };
  return (
    <div
      className={`panel-resize-handle ${side}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={side === "left" ? t("panelResize.resizeLeft") : t("panelResize.resizeRight")}
      tabIndex={0}
      onDoubleClick={() => onResize(null)}
      onPointerDown={event => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, width: event.currentTarget.parentElement!.getBoundingClientRect().width };
        event.currentTarget.dataset.dragging = "";
      }}
      onPointerMove={event => {
        if (drag.current) resize(event.currentTarget, drag.current.width + direction * (event.clientX - drag.current.x));
      }}
      onLostPointerCapture={event => {
        drag.current = null;
        delete event.currentTarget.dataset.dragging;
      }}
      onKeyDown={event => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const step = event.key === "ArrowRight" ? 16 : -16;
        resize(event.currentTarget, event.currentTarget.parentElement!.getBoundingClientRect().width + direction * step);
      }}
    />
  );
}
