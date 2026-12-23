import React, { useEffect, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import {
  buildPastedImageName,
  copyImageToClipboard,
  extractClipboardImages,
  formatFileSize,
  isLargeImageSize,
} from "../attachment-utils.js";
import { IconCheck, IconClose, IconCopy, IconPaperclip } from "../icons.js";
import { ImageLightbox } from "./ImageLightbox.js";

export const PROJECT_URL = "https://github.com/programme-prince/haoAgent";
export interface FeedbackDraft { title: string; body: string; offerId?: string }

interface LocalFeedbackImage {
  id: string;
  file: File;
  name: string;
  size: number;
  previewUrl: string;
  copied: boolean;
}

const GITHUB_WEB_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

export function FeedbackDialog({ initial, onClose, onOpen }: {
  initial: FeedbackDraft; onClose: () => void; onOpen: () => void;
}) {
  const { t } = useTranslation("projects");
  const dialog = useRef<HTMLDialogElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const imagesRef = useRef<LocalFeedbackImage[]>([]);
  const [title, setTitle] = useState(initial.title);
  const [body, setBody] = useState(initial.body);
  const [notice, setNotice] = useState("");
  const [images, setImages] = useState<LocalFeedbackImage[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);

  imagesRef.current = images;

  useEffect(() => {
    dialog.current?.showModal();
    return () => {
      for (const item of imagesRef.current) {
        URL.revokeObjectURL(item.previewUrl);
      }
    };
  }, []);

  const addImageFiles = (fileList: FileList | File[] | null, fromPaste = false) => {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    const now = new Date();
    const added: LocalFeedbackImage[] = [];
    let skippedNonImage = 0;
    let overGitHubLimit = 0;

    files.forEach((file, idx) => {
      const isImg =
        file.type.startsWith("image/") ||
        /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i.test(file.name || "");
      if (!isImg) {
        skippedNonImage += 1;
        return;
      }
      if (file.size > GITHUB_WEB_IMAGE_MAX_BYTES) {
        overGitHubLimit += 1;
      }
      const name = fromPaste
        ? buildPastedImageName(file, idx, now, "feedback")
        : file.name || buildPastedImageName(file, idx, now, "feedback");
      added.push({
        id: `fb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}_${idx}`,
        file,
        name,
        size: file.size,
        previewUrl: URL.createObjectURL(file),
        copied: false,
      });
    });

    if (added.length > 0) {
      setImages((prev) => [...prev, ...added]);
      if (overGitHubLimit > 0) {
        setNotice(t("feedback.addedOverLimit", { count: added.length, over: overGitHubLimit }));
      } else {
        setNotice(t("feedback.addedOk", { count: added.length }));
      }
    } else if (skippedNonImage > 0) {
      setNotice(t("feedback.onlyImages"));
    }
  };

  const removeImage = (id: string) => {
    setImages((prev) => {
      const target = prev.find((item) => item.id === id);
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((item) => item.id !== id);
    });
    setLightboxIdx(null);
  };

  const handleCopyImage = async (item: LocalFeedbackImage) => {
    try {
      await copyImageToClipboard(item.file);
      setImages((prev) =>
        prev.map((img) => (img.id === item.id ? { ...img, copied: true } : img))
      );
      setNotice(t("feedback.copiedImage", { name: item.name }));
    } catch (err) {
      setNotice(err instanceof Error ? err.message : t("feedback.copyImageFailed"));
    }
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    const pastedImages = extractClipboardImages(e.clipboardData);
    if (pastedImages.length === 0) return;
    const plainText = e.clipboardData?.getData("text/plain") || "";
    if (!plainText.trim()) {
      e.preventDefault();
    }
    addImageFiles(pastedImages, true);
  };

  const handleDragEnter = (e: React.DragEvent) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragOver(true);
  };

  const handleDragOver = (e: React.DragEvent) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!dragOver) setDragOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOver(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragOver(false);
    addImageFiles(e.dataTransfer.files, false);
  };

  const url = new URL(`${PROJECT_URL}/issues/new`);
  url.searchParams.set("title", title.trim());
  url.searchParams.set("body", body.trim());
  const long = url.href.length > 7500;
  if (long) url.searchParams.delete("body");

  return (
    <dialog
      className={`modal feedback-dialog ${dragOver ? "drag-over" : ""}`}
      aria-labelledby="feedback-heading"
      ref={dialog}
      onCancel={(e) => {
        if (lightboxIdx !== null) {
          e.preventDefault();
          setLightboxIdx(null);
          return;
        }
        onClose();
      }}
      onPaste={handlePaste}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="modal-header">
        <h3 id="feedback-heading">{t("feedback.heading")}</h3>
        <button className="icon-btn" aria-label={t("feedback.closeAria")} onClick={onClose}>
          <IconClose size={14} />
        </button>
      </div>
      <div className="modal-body">
        <label className="field">
          {t("feedback.issueTitleLabel")}
          <input autoFocus maxLength={160} value={title} onChange={e => setTitle(e.target.value)} />
        </label>
        <label className="field">
          {t("feedback.bodyLabel")}
          <textarea
            rows={8}
            value={body}
            placeholder={t("feedback.bodyPlaceholder")}
            onChange={e => setBody(e.target.value)}
          />
        </label>

        <div className={`feedback-images-section ${dragOver ? "drag-over" : ""}`}>
          <div className="feedback-images-head">
            <span className="feedback-images-label">
              {images.length > 0 ? t("feedback.imagesCount", { count: images.length }) : t("feedback.imagesLabel")}
            </span>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              style={{ display: "none" }}
              onChange={(e) => {
                addImageFiles(e.target.files, false);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              className="btn xs"
              onClick={() => fileInputRef.current?.click()}
            >
              <IconPaperclip size={12} /> {t("feedback.chooseImage")}
            </button>
          </div>

          {images.length === 0 ? (
            <div className="feedback-images-empty">
              <Trans i18nKey="feedback.imagesEmpty" ns="projects" components={{ strong: <strong /> }} />
            </div>
          ) : (
            <>
              <div className="feedback-images-strip" aria-label={t("feedback.imagesAria")}>
                {images.map((item, idx) => {
                  const sizeLabel = formatFileSize(item.size);
                  const overLimit = item.size > GITHUB_WEB_IMAGE_MAX_BYTES;
                  const large = !overLimit && isLargeImageSize(item.size);
                  return (
                    <div
                      key={item.id}
                      className={`feedback-img-card ${overLimit || large ? "large-warn" : ""}`}
                    >
                      <button
                        type="button"
                        className="feedback-img-thumb-btn"
                        title={t("feedback.thumbTitle", { name: item.name, size: sizeLabel ? ` (${sizeLabel})` : "" })}
                        onClick={() => setLightboxIdx(idx)}
                      >
                        <img
                          src={item.previewUrl}
                          alt={item.name}
                          className="feedback-img-thumb"
                        />
                      </button>
                      <button
                        type="button"
                        className="composer-att-card-remove"
                        aria-label={t("feedback.removeAria", { name: item.name })}
                        title={t("feedback.removeTitle")}
                        onClick={() => removeImage(item.id)}
                      >
                        <IconClose size={11} />
                      </button>
                      <div className="feedback-img-foot">
                        <span className="feedback-img-size" title={item.name}>
                          {sizeLabel}
                          {overLimit ? t("feedback.overLimitTag") : large ? t("feedback.largeTag") : ""}
                        </span>
                        <button
                          type="button"
                          className={`feedback-img-copy-btn ${item.copied ? "copied" : ""}`}
                          title={t("feedback.copyImgTitle")}
                          onClick={() => void handleCopyImage(item)}
                        >
                          {item.copied ? <IconCheck size={11} /> : <IconCopy size={11} />}
                          <span>{item.copied ? t("feedback.copied") : t("feedback.copy")}</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
              <p className="feedback-images-guide">
                <Trans i18nKey="feedback.imagesGuide" ns="projects" components={{ kbd: <kbd /> }} />
              </p>
            </>
          )}
        </div>

        <p>{t("feedback.submitNotice")}</p>
        {long && <p>{t("feedback.longBodyNotice")}</p>}
        <span className="feedback-notice" role="status">{notice}</span>
        <div className="modal-footer">
          <button
            type="button"
            className="btn"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(body);
                setNotice(t("feedback.copiedBody"));
              } catch {
                setNotice(t("feedback.copyBodyManual"));
              }
            }}
          >
            {t("feedback.copyBody")}
          </button>
          {title.trim() && body.trim() ? (
            <a className="btn primary" href={url.href} target="_blank" rel="noreferrer" onClick={onOpen}>
              {t("feedback.openGithub")}
            </a>
          ) : (
            <button type="button" disabled className="btn primary">
              {t("feedback.openGithub")}
            </button>
          )}
        </div>
      </div>

      {lightboxIdx !== null && images.length > 0 && (
        <ImageLightbox
          images={images.map((item) => ({
            src: item.previewUrl,
            name: item.name,
            size: item.size,
          }))}
          index={lightboxIdx}
          onIndexChange={setLightboxIdx}
          onClose={() => setLightboxIdx(null)}
        />
      )}
    </dialog>
  );
}
