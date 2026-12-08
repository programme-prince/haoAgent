import React, { useEffect, useRef, useState } from "react";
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
        setNotice(`已添加 ${added.length} 张截图（其中 ${overGitHubLimit} 张超过 10MB，GitHub 网页端可能拒收，建议先压缩）`);
      } else {
        setNotice(`已添加 ${added.length} 张截图，打开 GitHub 后可点击缩略图「复制」再粘贴进正文`);
      }
    } else if (skippedNonImage > 0) {
      setNotice("反馈附件仅支持图片格式（PNG / JPG / WebP / GIF）");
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
      setNotice(`已复制「${item.name}」，请切换到 GitHub Issue 编辑框按 Ctrl+V 粘贴`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "复制图片失败，请尝试手动拖拽文件到 GitHub");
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
        <h3 id="feedback-heading">反馈 haoAgent 问题</h3>
        <button className="icon-btn" aria-label="关闭" onClick={onClose}>
          <IconClose size={14} />
        </button>
      </div>
      <div className="modal-body">
        <label className="field">
          Issue 标题
          <input autoFocus maxLength={160} value={title} onChange={e => setTitle(e.target.value)} />
        </label>
        <label className="field">
          反馈正文
          <textarea
            rows={8}
            value={body}
            placeholder="描述复现步骤、现象或建议；可直接 Ctrl+V 粘贴或拖拽截图到此窗口"
            onChange={e => setBody(e.target.value)}
          />
        </label>

        <div className={`feedback-images-section ${dragOver ? "drag-over" : ""}`}>
          <div className="feedback-images-head">
            <span className="feedback-images-label">
              附图预览{images.length > 0 ? `（${images.length} 张）` : ""}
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
              <IconPaperclip size={12} /> 选择图片
            </button>
          </div>

          {images.length === 0 ? (
            <div className="feedback-images-empty">
              支持 <strong>Ctrl+V 粘贴截图</strong>、<strong>拖拽图片到此处</strong> 或点击「选择图片」。
            </div>
          ) : (
            <>
              <div className="feedback-images-strip" aria-label="反馈截图预览列表">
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
                        title={`点击查看大图：${item.name}${sizeLabel ? ` (${sizeLabel})` : ""}`}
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
                        aria-label={`移除 ${item.name}`}
                        title="移除截图"
                        onClick={() => removeImage(item.id)}
                      >
                        <IconClose size={11} />
                      </button>
                      <div className="feedback-img-foot">
                        <span className="feedback-img-size" title={item.name}>
                          {sizeLabel}
                          {overLimit ? " · 超10MB" : large ? " · 较大" : ""}
                        </span>
                        <button
                          type="button"
                          className={`feedback-img-copy-btn ${item.copied ? "copied" : ""}`}
                          title="复制此图到剪贴板，在 GitHub 正文按 Ctrl+V 粘贴"
                          onClick={() => void handleCopyImage(item)}
                        >
                          {item.copied ? <IconCheck size={11} /> : <IconCopy size={11} />}
                          <span>{item.copied ? "已复制" : "复制"}</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
              <p className="feedback-images-guide">
                提示：客户端通过浏览器链接打开 GitHub 新建 Issue（不存储 GitHub 凭据，保护隐私）。打开页面后，点击上方缩略图的「复制」并在 GitHub 正文框按 <kbd>Ctrl+V</kbd> 即可上传图片。
              </p>
            </>
          )}
        </div>

        <p>提交到 programme-prince/haoAgent。请检查公开内容，打开 GitHub 后确认提交。</p>
        {long && <p>正文较长，请先复制正文，再到 GitHub 粘贴。</p>}
        <span className="feedback-notice" role="status">{notice}</span>
        <div className="modal-footer">
          <button
            type="button"
            className="btn"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(body);
                setNotice("已复制正文");
              } catch {
                setNotice("请选中正文并手动复制");
              }
            }}
          >
            复制正文
          </button>
          {title.trim() && body.trim() ? (
            <a className="btn primary" href={url.href} target="_blank" rel="noreferrer" onClick={onOpen}>
              打开 GitHub
            </a>
          ) : (
            <button type="button" disabled className="btn primary">
              打开 GitHub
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
