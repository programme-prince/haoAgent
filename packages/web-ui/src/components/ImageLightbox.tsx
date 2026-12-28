import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  IconArrowDown,
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconCopy,
  IconMaximize,
  IconMinimize,
  IconMoreHorizontal,
} from "../icons.js";
import { copyImageToClipboard, downloadImage, formatFileSize } from "../attachment-utils.js";
import { useFilePreviewUrl } from "../use-file-preview-url.js";

export interface LightboxImageItem {
  src: string;
  remote?: boolean;
  name?: string;
  size?: number;
}

/**
 * Whether the picture is larger than the space it is fitted into. Only then do
 * "fit to window" and "actual size" differ, so only then is the toggle shown.
 */
export function isImageOversized(
  naturalWidth: number,
  naturalHeight: number,
  availableWidth: number,
  availableHeight: number
): boolean {
  if (!naturalWidth || !naturalHeight) return false;
  if (availableWidth <= 0 || availableHeight <= 0) return false;
  return naturalWidth > availableWidth + 1 || naturalHeight > availableHeight + 1;
}

export function ImageLightbox(props: {
  images: LightboxImageItem[];
  index: number;
  onIndexChange: (nextIndex: number) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation("inspector");
  const { images, index, onIndexChange, onClose } = props;
  const total = images.length;
  const safeIndex = Math.max(0, Math.min(index, total - 1));
  const current = images[safeIndex];
  const { src, error: readError } = useFilePreviewUrl(current?.src, current?.remote);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [notice, setNotice] = useState<{ src: string; text: string; error: boolean } | null>(null);
  // Fit the picture to the window by default; actual size scrolls the stage.
  const [fit, setFit] = useState(true);
  // Only offer the toggle when actual size actually differs from the fitted one.
  const [oversized, setOversized] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<HTMLButtonElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);

  useLayoutEffect(() => {
    setFit(true);
    setOversized(false);
  }, [src, current?.src]);

  // Measure against the stage rather than the viewport: the fitted picture is
  // bounded by the stage's content box, so anything larger can be zoomed.
  const measureOversize = (img: HTMLImageElement) => {
    const stage = stageRef.current;
    if (!stage || !img.naturalWidth) return;
    const style = getComputedStyle(stage);
    const availableWidth = stage.clientWidth
      - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const availableHeight = stage.clientHeight
      - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    const larger = isImageOversized(
      img.naturalWidth, img.naturalHeight, availableWidth, availableHeight
    );
    setOversized(larger);
    // A window resize can make the picture fit again; drop back to fitted so
    // the mode is never stuck without its toggle.
    if (!larger) setFit(true);
  };

  // Cached pictures may already be decoded before `onLoad` is attached, so
  // measure on mount and whenever the picture changes as well.
  useLayoutEffect(() => {
    const img = imageRef.current;
    if (img?.complete) measureOversize(img);
  }, [src]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onResize = () => {
      const img = stage.querySelector("img");
      if (img) measureOversize(img);
    };
    const observer = new ResizeObserver(onResize);
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  // Switching modes restarts the view: fitted always shows the whole picture,
  // actual size starts at its top-left corner.
  useLayoutEffect(() => {
    stageRef.current?.scrollTo({ top: 0, left: 0 });
  }, [fit, current?.src]);

  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!menu || !element) return;
    const margin = 8;
    element.style.left = `${Math.max(margin, Math.min(menu.x, window.innerWidth - element.offsetWidth - margin))}px`;
    element.style.top = `${Math.max(margin, Math.min(menu.y, window.innerHeight - element.offsetHeight - margin))}px`;
    element.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const dismiss = () => setMenu(null);
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !actionsRef.current?.contains(target)) dismiss();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [menu]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (menu) {
          setMenu(null);
          actionsRef.current?.focus({ preventScroll: true });
        } else {
          onClose();
        }
      } else if (!menu && e.key === "ArrowLeft" && total > 1) {
        e.preventDefault();
        onIndexChange((safeIndex - 1 + total) % total);
      } else if (!menu && e.key === "ArrowRight" && total > 1) {
        e.preventDefault();
        onIndexChange((safeIndex + 1) % total);
      } else if (!menu && oversized && (e.key === "f" || e.key === "F")) {
        e.preventDefault();
        setFit((prev) => !prev);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [safeIndex, total, menu, oversized, onClose, onIndexChange]);

  if (!current) return null;
  const sizeLabel = formatFileSize(current.size);
  const visibleNotice = notice?.src === current.src ? notice : null;

  const runImageAction = async (action: "copy" | "download") => {
    if (!src) return;
    setMenu(null);
    setNotice(null);
    // Keep focus inside the preview after the menu item is removed.
    actionsRef.current?.focus({ preventScroll: true });
    try {
      if (action === "copy") await copyImageToClipboard(src);
      else await downloadImage(src, current.name);
      setNotice({ src: current.src, text: action === "copy" ? t("imageLightbox.copied") : t("imageLightbox.downloadStarted"), error: false });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      setNotice({ src: current.src, text: t(action === "copy" ? "imageLightbox.copyFailed" : "imageLightbox.downloadFailed", { reason }), error: true });
    }
  };

  return (
    <div
      className="image-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={current.name ? t("imageLightbox.viewOriginalNamed", { name: current.name }) : t("imageLightbox.viewOriginal")}
      onClick={onClose}
    >
      <div className="image-lightbox-bar" onClick={(e) => e.stopPropagation()}>
        <div className="image-lightbox-meta">
          <span className="image-lightbox-name" title={current.name || t("imageLightbox.previewTitle")}>
            {current.name || t("imageLightbox.previewTitle")}
          </span>
          {sizeLabel && <span className="image-lightbox-size">{sizeLabel}</span>}
          {total > 1 && (
            <span className="image-lightbox-counter">
              {safeIndex + 1} / {total}
            </span>
          )}
        </div>
        <div className="image-lightbox-actions">
          {oversized && (
            <button
              type="button"
              className="image-lightbox-fit"
              aria-label={fit ? t("imageLightbox.actualSizeAria") : t("imageLightbox.fitWindowAria")}
              title={fit ? t("imageLightbox.actualSizeTitle") : t("imageLightbox.fitWindowTitle")}
              onClick={() => setFit((prev) => !prev)}
            >
              {fit ? <IconMaximize size={13} /> : <IconMinimize size={13} />}
              <span>{fit ? t("imageLightbox.actualSize") : t("imageLightbox.fitWindow")}</span>
            </button>
          )}
          <button
            ref={actionsRef}
            type="button"
            className="icon-btn"
            aria-label={t("imageLightbox.actions")}
            aria-haspopup="menu"
            aria-expanded={Boolean(menu)}
            title={t("imageLightbox.actions")}
            disabled={!src}
            onClick={(event) => {
              const { left, bottom } = event.currentTarget.getBoundingClientRect();
              setMenu(menu ? null : { x: left, y: bottom });
            }}
          >
            <IconMoreHorizontal size={15} />
          </button>
          <button
            type="button"
            className="icon-btn image-lightbox-close"
            aria-label={t("imageLightbox.closeAria")}
            title={t("imageLightbox.closeTitle")}
            onClick={onClose}
          >
            <IconClose size={15} />
          </button>
        </div>
      </div>

      <div ref={stageRef} className={`image-lightbox-stage ${fit ? "fit" : "actual"}`}>
        {total > 1 && (
          <button
            type="button"
            className="image-lightbox-nav prev"
            aria-label={t("imageLightbox.prev")}
            title={t("imageLightbox.prevTitle")}
            onClick={(event) => {
              event.stopPropagation();
              onIndexChange((safeIndex - 1 + total) % total);
            }}
          >
            <IconChevronLeft size={18} />
          </button>
        )}
        {src ? <img
          ref={imageRef}
          src={src}
          alt={current.name || t("imageLightbox.previewAlt")}
          className="image-lightbox-img"
          onLoad={(event) => measureOversize(event.currentTarget)}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setMenu({ x: event.clientX, y: event.clientY });
          }}
        /> : <div className="image-lightbox-notice" role={readError ? "alert" : "status"}>
          {readError || t("documentPreview.loading", { name: current.name || t("imageLightbox.previewTitle") })}
        </div>}
        {total > 1 && (
          <button
            type="button"
            className="image-lightbox-nav next"
            aria-label={t("imageLightbox.next")}
            title={t("imageLightbox.nextTitle")}
            onClick={(event) => {
              event.stopPropagation();
              onIndexChange((safeIndex + 1) % total);
            }}
          >
            <IconChevronRight size={18} />
          </button>
        )}
      </div>
      {visibleNotice && (
        <div className={`image-lightbox-notice${visibleNotice.error ? " error" : ""}`} role="status">
          {visibleNotice.text}
        </div>
      )}
      {menu && (
        <div
          ref={menuRef}
          className="sidebar-context-menu image-lightbox-menu"
          role="menu"
          aria-label={t("imageLightbox.actions")}
          onClick={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.preventDefault()}
          onKeyDown={(event) => {
            if (event.key === "Tab") {
              setMenu(null);
              actionsRef.current?.focus({ preventScroll: true });
              return;
            }
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
            const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button"));
            const index = items.indexOf(document.activeElement as HTMLButtonElement);
            const delta = event.key === "ArrowUp" ? -1 : 1;
            event.preventDefault();
            items[(index + delta + items.length) % items.length]?.focus();
          }}
        >
          <button type="button" role="menuitem" className="sidebar-context-item" onClick={() => void runImageAction("copy")}>
            <IconCopy size={14} /> {t("imageLightbox.copyImage")}
          </button>
          <button type="button" role="menuitem" className="sidebar-context-item" onClick={() => void runImageAction("download")}>
            <IconArrowDown size={14} /> {t("imageLightbox.downloadImage")}
          </button>
        </div>
      )}
    </div>
  );
}
