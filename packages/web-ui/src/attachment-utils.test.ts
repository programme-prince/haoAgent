import { describe, expect, it } from "vitest";
import {
  buildPastedImageName,
  extractClipboardFiles,
  extractClipboardImages,
  formatAttachmentTypeLabel,
  formatFileSize,
  isImageAttachment,
  isLargeImageSize,
  LARGE_IMAGE_WARN_BYTES,
  shouldAttachPastedFiles,
} from "./attachment-utils.js";

describe("attachment-utils (#6 & #7)", () => {
  it("formats file sizes cleanly", () => {
    expect(formatFileSize(0)).toBe("0 B");
    expect(formatFileSize(512)).toBe("512 B");
    expect(formatFileSize(1536)).toBe("1.5 KB");
    expect(formatFileSize(256 * 1024)).toBe("256 KB");
    expect(formatFileSize(6.5 * 1024 * 1024)).toBe("6.5 MB");
    expect(formatFileSize(undefined)).toBe("");
  });

  it("extracts uppercase attachment type labels cleanly", () => {
    expect(formatAttachmentTypeLabel("! 刘垚 开题答辩PPT.pptx")).toBe("PPTX");
    expect(formatAttachmentTypeLabel("C:\\docs\\report.pdf")).toBe("PDF");
    expect(formatAttachmentTypeLabel("notes.md")).toBe("MD");
    expect(formatAttachmentTypeLabel(".gitignore")).toBe("");
    expect(formatAttachmentTypeLabel("README")).toBe("");
    expect(formatAttachmentTypeLabel("archive.verylongext")).toBe("");
  });

  it("flags large images above 5MB", () => {
    expect(isLargeImageSize(LARGE_IMAGE_WARN_BYTES)).toBe(false);
    expect(isLargeImageSize(LARGE_IMAGE_WARN_BYTES + 1)).toBe(true);
  });

  it("auto-names generic clipboard screenshots while preserving custom names", () => {
    const fixedDate = new Date(2026, 11, 8, 20, 5, 9);
    expect(buildPastedImageName({ name: "image.png", type: "image/png" }, 0, fixedDate)).toBe(
      "screenshot-20261208-200509.png"
    );
    expect(buildPastedImageName({ name: "", type: "image/webp" }, 1, fixedDate, "feedback")).toBe(
      "feedback-20261208-200509-2.webp"
    );
    expect(buildPastedImageName({ name: "diagram-v2.png", type: "image/png" }, 0, fixedDate)).toBe(
      "diagram-v2.png"
    );
  });

  it("detects image attachments by type, mime, or extension", () => {
    expect(isImageAttachment({ type: "image", path: "a" })).toBe(true);
    expect(isImageAttachment({ type: "file", mimeType: "image/jpeg", path: "a" })).toBe(true);
    expect(isImageAttachment({ type: "file", name: "photo.webp", path: "a" })).toBe(true);
    expect(isImageAttachment({ type: "file", name: "report.pdf", path: "a" })).toBe(false);
  });

  it("extracts both image and non-image files from clipboard while skipping directories", () => {
    const pdf = { name: "report.pdf", size: 1200, type: "application/pdf" } as File;
    const ts = { name: "App.tsx", size: 800, type: "" } as File;
    const png = { name: "shot.png", size: 4096, type: "image/png" } as File;
    const dirFile = { name: "docs", size: 0, type: "" } as File;

    const clipboard = {
      items: [
        { kind: "string", type: "text/plain", getAsFile: () => null },
        { kind: "file", type: "application/pdf", getAsFile: () => pdf, webkitGetAsEntry: () => ({ isDirectory: false }) },
        { kind: "file", type: "", getAsFile: () => ts, webkitGetAsEntry: () => ({ isDirectory: false }) },
        { kind: "file", type: "image/png", getAsFile: () => png, webkitGetAsEntry: () => null },
        { kind: "file", type: "", getAsFile: () => dirFile, webkitGetAsEntry: () => ({ isDirectory: true }) },
      ],
      files: [pdf, ts, png, dirFile],
    } as unknown as DataTransfer;

    const extracted = extractClipboardFiles(clipboard);
    expect(extracted.files).toEqual([pdf, ts, png]);
    expect(extracted.skippedDirectoryCount).toBe(1);
    expect(extractClipboardImages(clipboard)).toEqual([png]);

    const onlyDirClipboard = {
      items: [{ kind: "file", type: "", getAsFile: () => dirFile, webkitGetAsEntry: () => ({ isDirectory: true }) }],
      files: [dirFile],
    } as unknown as DataTransfer;
    expect(extractClipboardFiles(onlyDirClipboard)).toEqual({ files: [], skippedDirectoryCount: 1 });

    const filesOnlyFallback = {
      items: [],
      files: [pdf, ts],
    } as unknown as DataTransfer;
    expect(extractClipboardFiles(filesOnlyFallback)).toEqual({ files: [pdf, ts], skippedDirectoryCount: 0 });
  });

  it("decides when pasted clipboard files should attach vs fall back to text paste", () => {
    const pdf = { name: "report.pdf", type: "application/pdf" };
    const png = { name: "diagram.png", type: "image/png" };
    const snapshot = { name: "image.png", type: "image/png" };

    // Non-image files copied from Explorer/Finder attach even when filename text is present
    expect(shouldAttachPastedFiles({ files: [pdf], plainText: "", html: "" })).toBe(true);
    expect(shouldAttachPastedFiles({ files: [pdf], plainText: "report.pdf", html: "" })).toBe(true);
    expect(shouldAttachPastedFiles({ files: [pdf, png], plainText: "report.pdf\ndiagram.png", html: "" })).toBe(true);

    // Screenshots and Finder/Explorer copied images attach
    expect(shouldAttachPastedFiles({ files: [snapshot], plainText: "", html: "" })).toBe(true);
    expect(shouldAttachPastedFiles({ files: [png], plainText: "diagram.png", html: "" })).toBe(true);
    expect(shouldAttachPastedFiles({ files: [png], plainText: "D:\\work\\diagram.png", html: "" })).toBe(true);

    // Excel/Word rich copy with bundled preview bitmap stays text/HTML paste
    expect(
      shouldAttachPastedFiles({
        files: [snapshot],
        plainText: "A\tB\n1\t2",
        html: "<table><tr><td>A</td><td>B</td></tr></table>",
      })
    ).toBe(false);

    // Explicit plain-text paste (Ctrl+Shift+V) respects plain text when available
    expect(
      shouldAttachPastedFiles({
        files: [pdf],
        plainText: "report.pdf",
        html: "",
        isPlainPaste: true,
      })
    ).toBe(false);
  });
});
