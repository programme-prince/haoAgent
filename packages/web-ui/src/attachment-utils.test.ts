import { describe, expect, it } from "vitest";
import {
  buildPastedImageName,
  formatFileSize,
  isImageAttachment,
  isLargeImageSize,
  LARGE_IMAGE_WARN_BYTES,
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
});
