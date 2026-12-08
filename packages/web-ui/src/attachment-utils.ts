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

export function isLargeImageSize(bytes?: number): boolean {
  return typeof bytes === "number" && Number.isFinite(bytes) && bytes > LARGE_IMAGE_WARN_BYTES;
}

export function isImageAttachment(att: { type?: string; mimeType?: string; name?: string; path?: string }): boolean {
  if (att.type === "image") return true;
  if (att.mimeType?.toLowerCase().startsWith("image/")) return true;
  const target = (att.name || att.path || "").toLowerCase();
  return /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i.test(target);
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

export function extractClipboardImages(clipboard: DataTransfer | null | undefined): File[] {
  if (!clipboard) return [];
  const results: File[] = [];
  const seen = new Set<string>();

  if (clipboard.items && clipboard.items.length > 0) {
    for (let i = 0; i < clipboard.items.length; i++) {
      const item = clipboard.items[i];
      if (item.kind === "file" && item.type.startsWith("image/")) {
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
  }

  if (results.length === 0 && clipboard.files && clipboard.files.length > 0) {
    for (const file of Array.from(clipboard.files)) {
      if (file.type.startsWith("image/")) {
        results.push(file);
      }
    }
  }

  return results;
}

export function readFileAsDataUrl(file: Blob, label = "文件"): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error(`读取「${label}」失败`));
    reader.readAsDataURL(file);
  });
}

async function fetchImageBlob(src: string): Promise<Blob> {
  const response = await fetch(src);
  if (!response.ok) throw new Error(`读取原图失败（HTTP ${response.status}）`);
  const blob = await response.blob();
  if (blob.size === 0) throw new Error("原图文件为空");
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
      el.onerror = () => reject(new Error("图片解码失败"));
      el.src = objectUrl;
    });
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth || img.width || 1;
    canvas.height = img.naturalHeight || img.height || 1;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法创建画布上下文");
    ctx.drawImage(img, 0, 0);
    const pngBlob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((blob) => resolve(blob), "image/png")
    );
    if (!pngBlob) throw new Error("无法导出 PNG 图片");
    return pngBlob;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function copyImageToClipboard(source: Blob | string): Promise<void> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
    throw new Error("当前环境不支持直接复制图片到剪贴板");
  }
  // Start the clipboard write within the click gesture, while the bytes load independently.
  const pngBlob = (typeof source === "string" ? fetchImageBlob(source) : Promise.resolve(source)).then(convertImageToPngBlob);
  void pngBlob.catch(() => {});
  await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
}

export async function downloadImage(src: string, displayName?: string): Promise<void> {
  const blob = await fetchImageBlob(src);
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = displayName?.split(/[/\\]/).pop()?.trim() || `图片.${MIME_EXT_MAP[blob.type.toLowerCase()] ?? "png"}`;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    // Give Chromium time to take ownership of the object URL for the download.
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }
}
