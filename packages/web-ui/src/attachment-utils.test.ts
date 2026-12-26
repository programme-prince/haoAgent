import { describe, expect, it, vi } from "vitest";
import {
  buildPastedImageName,
  buildRichMessageClipboardHtml,
  copyRichMessageToClipboard,
  downloadAttachment,
  extractClipboardFiles,
  extractHtmlEmbeddedImages,
  isRichMessageClipboardHtml,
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

describe("rich message clipboard (#23)", () => {
  it("marks and detects rich message clipboard HTML", () => {
    const html = buildRichMessageClipboardHtml("第一行\n<img>x");
    expect(isRichMessageClipboardHtml(html)).toBe(true);
    expect(html).not.toContain("<img>");
    expect(html).toContain("第一行<br>&lt;img&gt;x");
    expect(isRichMessageClipboardHtml("<p>hello</p>")).toBe(false);
  });

  it("copies text, marker html and every image, with the first also in the bitmap slot", async () => {
    const writes: Array<{ items: Record<string, unknown> }> = [];
    const writeText = vi.fn(async () => {});
    class FakeClipboardItem {
      constructor(public items: Record<string, unknown>) {}
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    vi.stubGlobal("navigator", {
      clipboard: {
        write: vi.fn(async (items: Array<{ items: Record<string, unknown> }>) => {
          writes.push(...items);
        }),
        writeText,
      },
    });
    const fetchMock = vi.fn(
      async () => new Response(new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }))
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const result = await copyRichMessageToClipboard({
        text: "看图",
        imageSources: ["https://example.test/1.png", "https://example.test/2.png"],
      });
      expect(result).toEqual({ copiedText: true, copiedImages: 2, skippedImages: 0, imageError: false });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(writes).toHaveLength(1);
      const items = writes[0].items;
      expect(await (items["image/png"] as Promise<Blob>)).toBeInstanceOf(Blob);
      expect(await (items["text/plain"] as Blob).text()).toBe("看图");
      const html = await (await (items["text/html"] as Promise<Blob>)).text();
      expect(isRichMessageClipboardHtml(html)).toBe(true);
      // 两张图片都以 data URL 内嵌，粘回输入框时可全部还原。
      expect(extractHtmlEmbeddedImages(html)).toHaveLength(2);
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("embeds images as data URLs that round-trip back into pasteable files", () => {
    const png = "data:image/png;base64,iVBORw0KGgo=";
    const html = buildRichMessageClipboardHtml("说明", [png, png]);
    const files = extractHtmlEmbeddedImages(html);
    expect(files).toHaveLength(2);
    expect(files[0].type).toBe("image/png");
    expect(extractHtmlEmbeddedImages("<p><img src=\"https://example.test/a.png\"></p>")).toHaveLength(0);
  });

  it("falls back to text-only copy when the image write fails", async () => {
    class FakeClipboardItem {
      constructor(public items: Record<string, unknown>) {}
    }
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    vi.stubGlobal("navigator", {
      clipboard: {
        write: vi.fn(async () => {
          throw new Error("denied");
        }),
        writeText,
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Blob([new Uint8Array([1])], { type: "image/png" })))
    );
    try {
      const result = await copyRichMessageToClipboard({
        text: "文字",
        imageSources: ["https://example.test/1.png"],
      });
      expect(result).toEqual({
        copiedText: true,
        copiedImages: 0,
        skippedImages: 1,
        imageError: true,
      });
      expect(writeText).toHaveBeenCalledWith("文字");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("downloadAttachment", () => {
  it("downloads the fetched blob with the basename and revokes the object URL", async () => {
    const click = vi.fn();
    const remove = vi.fn();
    const link = { href: "", download: "", click, remove };
    const appendChild = vi.fn();
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:haoagent-download-test");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const fetchMock = vi.fn(async () => new Response(new Blob(["video-bytes"], { type: "video/mp4" })));
    vi.stubGlobal("document", { createElement: vi.fn(() => link), body: { appendChild } });
    vi.stubGlobal("window", { setTimeout: (callback: () => void) => callback() });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await downloadAttachment("http://127.0.0.1:18790/api/v1/channels/ch_1/file/raw?path=x&download=1", "C:\\Temp\\clip.mp4");
      expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:18790/api/v1/channels/ch_1/file/raw?path=x&download=1");
      expect(appendChild).toHaveBeenCalledWith(link);
      expect(link.href).toBe("blob:haoagent-download-test");
      expect(link.download).toBe("clip.mp4");
      expect(click).toHaveBeenCalledOnce();
      expect(remove).toHaveBeenCalledOnce();
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:haoagent-download-test");
    } finally {
      createObjectURL.mockRestore();
      revokeObjectURL.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("rejects without starting a download when the server returns an error", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("forbidden", { status: 403 })));
    try {
      await expect(downloadAttachment("http://127.0.0.1:18790/x", "clip.mp4")).rejects.toThrow();
      expect(createObjectURL).not.toHaveBeenCalled();
    } finally {
      createObjectURL.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
