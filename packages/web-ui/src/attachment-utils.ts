import { tr } from "./i18n/tr.js";
import { fetchPreviewFile } from "./file-preview.js";

export const LARGE_IMAGE_WARN_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

const MIME_EXT_MAP: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
  "image/avif": "avif",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
};

const GENERIC_CLIPBOARD_NAMES = new Set([
  "",
  "image",
  "image.png",
  "image.jpg",
  "image.jpeg",
  "image.webp",
  "blob",
  "screenshot.png",
  "clipboard.png",
]);

export function formatFileSize(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1).replace(/\.0$/, "")} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1).replace(/\.0$/, "")} MB`;
}

export function formatAttachmentTypeLabel(nameOrPath?: string): string {
  if (!nameOrPath) return "";
  const cleaned = nameOrPath.trim().replace(/\\/g, "/");
  const base = cleaned.split("/").pop() || "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  const ext = base.slice(dot + 1).trim();
  if (!ext || ext.length > 6 || !/^[a-z0-9]+$/i.test(ext)) return "";
  return ext.toUpperCase();
}

export function isLargeImageSize(bytes?: number): boolean {
  return typeof bytes === "number" && Number.isFinite(bytes) && bytes > LARGE_IMAGE_WARN_BYTES;
}

export function isImageAttachment(att: { type?: string; mimeType?: string; name?: string; path?: string }): boolean {
  if (att.type === "image") return true;
  if (att.mimeType?.toLowerCase().startsWith("image/")) return true;
  return isImagePath(att.name || att.path || "");
}

/** Whether a file path/name points at a previewable image. */
export function isImagePath(pathOrName?: string): boolean {
  if (!pathOrName) return false;
  return /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i.test(pathOrName.trim());
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function buildPastedImageName(
  file: Pick<File, "name" | "type">,
  index = 0,
  now = new Date(),
  prefix = "screenshot"
): string {
  const trimmed = (file.name || "").trim();
  if (trimmed && !GENERIC_CLIPBOARD_NAMES.has(trimmed.toLowerCase())) {
    return trimmed;
  }
  const ext = MIME_EXT_MAP[(file.type || "").toLowerCase()] ?? "png";
  const stamp = [
    now.getFullYear(),
    pad2(now.getMonth() + 1),
    pad2(now.getDate()),
    "-",
    pad2(now.getHours()),
    pad2(now.getMinutes()),
    pad2(now.getSeconds()),
  ].join("");
  const suffix = index > 0 ? `-${index + 1}` : "";
  return `${prefix}-${stamp}${suffix}.${ext}`;
}

export interface ClipboardFileExtraction {
  files: File[];
  skippedDirectoryCount: number;
}

type DataTransferItemWithEntry = DataTransferItem & {
  webkitGetAsEntry?: () => { isDirectory?: boolean } | null;
};

export function extractClipboardFiles(
  clipboard: DataTransfer | null | undefined
): ClipboardFileExtraction {
  if (!clipboard) return { files: [], skippedDirectoryCount: 0 };
  const results: File[] = [];
  const seen = new Set<string>();
  let skippedDirectoryCount = 0;

  if (clipboard.items && clipboard.items.length > 0) {
    for (let i = 0; i < clipboard.items.length; i++) {
      const item = clipboard.items[i] as DataTransferItemWithEntry;
      if (item.kind !== "file") continue;
      let isDirectory = false;
      try {
        isDirectory = Boolean(item.webkitGetAsEntry?.()?.isDirectory);
      } catch {
        isDirectory = false;
      }
      if (isDirectory) {
        skippedDirectoryCount += 1;
        continue;
      }
      const file = item.getAsFile();
      if (file) {
        const key = `${file.name}:${file.size}:${file.type}:${i}`;
        if (!seen.has(key)) {
          seen.add(key);
          results.push(file);
        }
      }
    }
  }

  if (results.length === 0 && skippedDirectoryCount === 0 && clipboard.files && clipboard.files.length > 0) {
    for (const file of Array.from(clipboard.files)) {
      results.push(file);
    }
  }

  return { files: results, skippedDirectoryCount };
}

export function extractClipboardImages(clipboard: DataTransfer | null | undefined): File[] {
  return extractClipboardFiles(clipboard).files.filter(
    (file) => file.type.startsWith("image/")
  );
}

function normalizeClipboardPathBasename(raw: string): string {
  const trimmed = raw.trim().replace(/^["']|["']$/g, "");
  if (!trimmed) return "";
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return (parts[parts.length - 1] || trimmed).toLowerCase();
}

/**
 * Decides whether a clipboard paste containing files should attach them rather than pasting text:
 * - Always attaches when any non-image file is present (unless user explicitly requested plain-text paste with text).
 * - For image-only clipboards, attaches when plain text is empty OR when plain text only lists the copied file names
 *   (e.g. Finder / editor Explorer), avoiding hijacking Word/Excel rich-text copies that also bundle a preview bitmap.
 */
export function shouldAttachPastedFiles(params: {
  files: readonly Pick<File, "name" | "type">[];
  plainText: string;
  html: string;
  isPlainPaste?: boolean;
}): boolean {
  const { files, plainText, html, isPlainPaste = false } = params;
  if (files.length === 0) return false;
  const trimmedText = plainText.trim();
  if (isPlainPaste && trimmedText) return false;

  const hasNonImageFile = files.some(
    (file) => !isImageAttachment({ name: file.name, mimeType: file.type })
  );
  if (hasNonImageFile) return true;

  if (!trimmedText) return true;
  if (html.trim()) return false;

  const pastedNames = new Set(
    files
      .map((file) => normalizeClipboardPathBasename(file.name))
      .filter(Boolean)
  );
  if (pastedNames.size === 0) return false;

  const lines = trimmedText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return (
    lines.length > 0 &&
    lines.every((line) => pastedNames.has(normalizeClipboardPathBasename(line)))
  );
}

export function readFileAsDataUrl(file: Blob, label?: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error(tr("editor:editorLib.readFailed", { label: label ?? tr("activity:trace.toolSteps.defaultFile") })));
    reader.readAsDataURL(file);
  });
}

async function fetchImageBlob(source: string | { url: string; remote?: boolean }): Promise<Blob> {
  const response = typeof source !== "string" && source.remote
    ? await fetchPreviewFile(source.url, { remote: true })
    : await fetch(typeof source === "string" ? source : source.url);
  if (!response.ok) throw new Error(tr("editor:editorLib.readOriginalFailed", { status: response.status }));
  const blob = await response.blob();
  if (blob.size === 0) throw new Error(tr("editor:editorLib.originalEmpty"));
  return blob;
}

async function convertImageToPngBlob(source: Blob): Promise<Blob> {
  if (source.type === "image/png") {
    return source;
  }
  const objectUrl = URL.createObjectURL(source);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(tr("editor:editorLib.decodeFailed")));
      el.src = objectUrl;
    });
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth || img.width || 1;
    canvas.height = img.naturalHeight || img.height || 1;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error(tr("editor:editorLib.noCanvasContext"));
    ctx.drawImage(img, 0, 0);
    const pngBlob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((blob) => resolve(blob), "image/png")
    );
    if (!pngBlob) throw new Error(tr("editor:editorLib.exportPngFailed"));
    return pngBlob;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function copyImageToClipboard(source: Blob | string): Promise<void> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
    throw new Error(tr("editor:editorLib.clipboardUnsupported"));
  }
  // Start the clipboard write within the click gesture, while the bytes load independently.
  const pngBlob = (typeof source === "string" ? fetchImageBlob(source) : Promise.resolve(source)).then(convertImageToPngBlob);
  void pngBlob.catch(() => {});
  await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
}

const RICH_MESSAGE_CLIPBOARD_MARKER = 'data-haoagent-rich-message="1"';

function escapeClipboardHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Builds the text/html representation written alongside a haoAgent message copy.
 * Images are embedded as data URLs because the OS clipboard only carries one bitmap per write;
 * the HTML channel is the only way to carry every image of a multi-image message.
 */
export function buildRichMessageClipboardHtml(
  text: string,
  imageDataUrls: readonly string[] = []
): string {
  const parts: string[] = [];
  if (text) parts.push(escapeClipboardHtml(text).replace(/\r?\n/g, "<br>"));
  for (const url of imageDataUrls) {
    if (!url) continue;
    parts.push(`<img src="${escapeClipboardHtml(url)}" alt="image">`);
  }
  const body = parts.join("<br>");
  return `<meta charset="utf-8"><div ${RICH_MESSAGE_CLIPBOARD_MARKER}>${body}</div>`;
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return `data:${blob.type || "image/png"};base64,${btoa(binary)}`;
}

function dataUrlToImageFile(dataUrl: string, name: string): File | null {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,(.*)$/i.exec(dataUrl.trim());
  if (!match) return null;
  try {
    const binary = atob(match[2]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new File([bytes], name, { type: match[1] });
  } catch {
    return null;
  }
}

/**
 * Extracts images embedded as data URLs in a copied message's HTML, so pasting back into
 * haoAgent restores every image as an attachment rather than only the single bitmap entry.
 */
export function extractHtmlEmbeddedImages(html: string): File[] {
  if (!html) return [];
  const files: File[] = [];
  const pattern = /<img\b[^>]*\bsrc\s*=\s*["'](data:image\/[^"']+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    const file = dataUrlToImageFile(match[1], "image.png");
    if (file) files.push(file);
  }
  return files;
}

/** Detects a clipboard payload produced by copyRichMessageToClipboard (text + images). */
export function isRichMessageClipboardHtml(html: string): boolean {
  return html.includes(RICH_MESSAGE_CLIPBOARD_MARKER);
}

export interface RichMessageClipboardResult {
  copiedText: boolean;
  copiedImages: number;
  skippedImages: number;
  imageError?: boolean;
}

/** Upper bound for images embedded in the clipboard HTML, so a huge screenshot cannot stall the copy. */
export const MAX_CLIPBOARD_EMBED_BYTES = 24 * 1024 * 1024;

type LoadedClipboardImage = { pngBlob: Blob; dataUrl: string };

async function loadClipboardImage(src: string | { url: string; remote?: boolean }): Promise<LoadedClipboardImage> {
  const blob = await fetchImageBlob(src);
  const pngBlob = await convertImageToPngBlob(blob);
  // Keep the original encoding when the server already serves a browser-friendly image type.
  const source = /^image\/(png|jpeg|jpg|webp|gif|bmp)$/i.test(blob.type) ? blob : pngBlob;
  return { pngBlob, dataUrl: await blobToDataUrl(source) };
}

/**
 * Copies a message's text together with all of its images.
 * A clipboard write carries at most one bitmap, so the first image also goes into `image/png`
 * (what chat apps read) while every image is embedded as a data URL in `text/html`
 * (what rich editors and haoAgent itself read). The HTML marker lets RichComposer tell this
 * payload apart from Word/Excel rich copies and restore the text plus all image attachments.
 */
export async function copyRichMessageToClipboard(params: {
  text: string;
  imageSources?: readonly (string | { url: string; remote?: boolean })[];
}): Promise<RichMessageClipboardResult> {
  const text = params.text;
  const imageSources = (params.imageSources ?? []).filter(Boolean);
  const canWriteRich =
    typeof navigator !== "undefined" &&
    !!navigator.clipboard?.write &&
    typeof ClipboardItem !== "undefined";

  if (imageSources.length === 0 || !canWriteRich) {
    if (!text) throw new Error(tr("editor:editorLib.clipboardUnsupported"));
    await navigator.clipboard.writeText(text);
    return { copiedText: true, copiedImages: 0, skippedImages: imageSources.length };
  }

  // Start loading every image within the click gesture so clipboard.write keeps user activation.
  const loads = imageSources.map((src) =>
    loadClipboardImage(src).then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const })
    )
  );
  // One bitmap slot: use the first image that actually loads.
  const firstPng = (async () => {
    for (const load of loads) {
      const result = await load;
      if (result.ok) return result.value.pngBlob;
    }
    throw new Error(tr("editor:editorLib.readOriginalFailedShort"));
  })();
  void firstPng.catch(() => {});
  const htmlBlob = Promise.all(loads).then((results) => {
    const dataUrls: string[] = [];
    let embeddedBytes = 0;
    for (const result of results) {
      if (!result.ok) continue;
      if (embeddedBytes + result.value.dataUrl.length > MAX_CLIPBOARD_EMBED_BYTES) continue;
      embeddedBytes += result.value.dataUrl.length;
      dataUrls.push(result.value.dataUrl);
    }
    return new Blob([buildRichMessageClipboardHtml(text, dataUrls)], { type: "text/html" });
  });
  const entries: Record<string, Blob | Promise<Blob>> = {
    "image/png": firstPng,
    "text/html": htmlBlob,
  };
  if (text) entries["text/plain"] = new Blob([text], { type: "text/plain" });
  try {
    await navigator.clipboard.write([new ClipboardItem(entries)]);
    const results = await Promise.all(loads);
    const copiedImages = results.filter((result) => result.ok).length;
    return {
      copiedText: Boolean(text),
      copiedImages,
      skippedImages: imageSources.length - copiedImages,
      imageError: copiedImages === 0,
    };
  } catch (err) {
    if (!text) throw err;
    // Image fetch/encode failed: keep the text copy working.
    await navigator.clipboard.writeText(text);
    return {
      copiedText: true,
      copiedImages: 0,
      skippedImages: imageSources.length,
      imageError: true,
    };
  }
}

function downloadBlob(blob: Blob, name: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = name;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    // Give Chromium time to take ownership of the object URL for the download.
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }
}

export async function downloadImage(src: string, displayName?: string): Promise<void> {
  const blob = await fetchImageBlob(src);
  const name = displayName?.split(/[/\\]/).pop()?.trim() || `${tr("editor:editorLib.imageDownloadName")}.${MIME_EXT_MAP[blob.type.toLowerCase()] ?? "png"}`;
  downloadBlob(blob, name);
}

export async function downloadAttachment(src: string, name: string, remote?: boolean): Promise<void> {
  const response = remote ? await fetchPreviewFile(src, { remote: true }) : await fetch(src);
  if (!response.ok) throw new Error(tr("chat:message.attachmentDownloadFailed"));
  downloadBlob(await response.blob(), name.split(/[/\\]/).pop() || name);
}
