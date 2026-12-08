import React, { useEffect } from "react";
import { IconChevronLeft, IconChevronRight, IconClose } from "../icons.js";
import { formatFileSize } from "../attachment-utils.js";

export interface LightboxImageItem {
  src: string;
  name?: string;
  size?: number;
}

export function ImageLightbox(props: {
  images: LightboxImageItem[];
  index: number;
  onIndexChange: (nextIndex: number) => void;
  onClose: () => void;
}) {
  const { images, index, onIndexChange, onClose } = props;
  const total = images.length;
  const safeIndex = Math.max(0, Math.min(index, total - 1));
  const current = images[safeIndex];

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowLeft" && total > 1) {
        e.preventDefault();
        onIndexChange((safeIndex - 1 + total) % total);
      } else if (e.key === "ArrowRight" && total > 1) {
        e.preventDefault();
        onIndexChange((safeIndex + 1) % total);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [safeIndex, total, onClose, onIndexChange]);

  if (!current) return null;
  const sizeLabel = formatFileSize(current.size);

  return (
    <div
      className="image-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={current.name ? `查看原图：${current.name}` : "查看原图"}
      onClick={onClose}
    >
      <div className="image-lightbox-shell" onClick={(e) => e.stopPropagation()}>
        <div className="image-lightbox-bar">
          <div className="image-lightbox-meta">
            <span className="image-lightbox-name" title={current.name || "图片预览"}>
              {current.name || "图片预览"}
            </span>
            {sizeLabel && <span className="image-lightbox-size">{sizeLabel}</span>}
            {total > 1 && (
              <span className="image-lightbox-counter">
                {safeIndex + 1} / {total}
              </span>
            )}
          </div>
          <button
            type="button"
            className="icon-btn image-lightbox-close"
            aria-label="关闭图片预览"
            title="关闭 (Esc)"
            onClick={onClose}
          >
            <IconClose size={15} />
          </button>
        </div>

        <div className="image-lightbox-stage">
          {total > 1 && (
            <button
              type="button"
              className="image-lightbox-nav prev"
              aria-label="上一张"
              title="上一张 (←)"
              onClick={() => onIndexChange((safeIndex - 1 + total) % total)}
            >
              <IconChevronLeft size={18} />
            </button>
          )}
          <img
            src={current.src}
            alt={current.name || "预览图片"}
            className="image-lightbox-img"
          />
          {total > 1 && (
            <button
              type="button"
              className="image-lightbox-nav next"
              aria-label="下一张"
              title="下一张 (→)"
              onClick={() => onIndexChange((safeIndex + 1) % total)}
            >
              <IconChevronRight size={18} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
