import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  avoidClobber,
  registerDownloadFileIpc,
  sanitizeDefaultFilename,
  type DownloadIpcEvent,
} from "./download-ipc.js";

const MAIN_FRAME = { url: "file:///app/index.html" };
const ENTRY = MAIN_FRAME.url;

function setup(overrides: Partial<Parameters<typeof registerDownloadFileIpc>[1]> = {}) {
  const handlers = new Map<string, (event: DownloadIpcEvent, ...args: unknown[]) => Promise<unknown>>();
  registerDownloadFileIpc(
    { handle: (channel, listener) => handlers.set(channel, listener) },
    {
      isTrustedFrame: (frame) => frame === MAIN_FRAME && frame?.url === ENTRY,
      getLocale: () => "zh-CN",
      saveDialogTitle: "Save Remote File",
      showSaveDialog: vi.fn(async () => null),
      fetch: vi.fn(async () => new Response("payload")),
      getCapability: () => "cap-token",
      daemonBaseUrl: "http://127.0.0.1:18790",
      ...overrides,
    }
  );
  return handlers;
}

const trustedEvent = (): DownloadIpcEvent => ({ senderFrame: MAIN_FRAME });
const untrustedEvent = (): DownloadIpcEvent => ({ senderFrame: { url: "https://evil.example/app.html" } });
const downloadUrl = "http://127.0.0.1:18790/api/v1/channels/ch_1/file/download?path=report.pdf";

function webStreamOf(content: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(content);
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) { controller.close(); return; }
      sent = true;
      controller.enqueue(bytes);
    },
  });
}

describe("sanitizeDefaultFilename", () => {
  it("strips separators, control characters and trailing dots", () => {
    expect(sanitizeDefaultFilename("a/b\\c.txt")).toBe("a_b_c.txt");
    expect(sanitizeDefaultFilename("report\u0000.pdf")).toBe("report.pdf");
    expect(sanitizeDefaultFilename("  name... ")).toBe("name");
    expect(sanitizeDefaultFilename("")).toBe("download");
    expect(sanitizeDefaultFilename(42)).toBe("download");
  });
});

describe("avoidClobber", () => {
  it("keeps a free name and allocates numbered fallbacks", () => {
    const taken = new Set(["a (1).txt"]);
    const exists = (p: string) => taken.has(path.basename(p));
    expect(avoidClobber("/tmp", "a.txt", exists)).toBe("a.txt");
    expect(avoidClobber("/tmp", "a.txt", (p) => ["a.txt", "a (1).txt"].includes(path.basename(p)))).toBe("a (2).txt");
    expect(avoidClobber("/tmp", "a.txt", () => true).startsWith("a-")).toBe(true);
  });
});

describe("haoagent:download-remote-file", () => {
  it("rejects untrusted frames and foreign URLs without touching the dialog", async () => {
    const showSaveDialog = vi.fn(async () => null);
    const handlers = setup({ showSaveDialog });
    const download = handlers.get("haoagent:download-remote-file")!;
    await expect(download(untrustedEvent(), { url: downloadUrl })).rejects.toThrow();
    await expect(download(trustedEvent(), { url: "https://127.0.0.1:18790/api/v1/channels/ch_1/file/download" })).rejects.toThrow();
    await expect(download(trustedEvent(), { url: "http://127.0.0.1:18790/api/v1/channels/ch_1/file/raw?path=x" })).rejects.toThrow();
    await expect(download(trustedEvent(), { url: "http://127.0.0.1:18790/api/v1/channels/ch_1/file/download?path=x&token=leak" })).rejects.toThrow();
    expect(showSaveDialog).not.toHaveBeenCalled();
  });

  it("binds detached-window IPC to its owning channel", async () => {
    const showSaveDialog = vi.fn(async () => null);
    const handlers = setup({ showSaveDialog, allowedChannelId: "ch_owner" });
    const download = handlers.get("haoagent:download-remote-file")!;
    await expect(download(trustedEvent(), {
      url: "http://127.0.0.1:18790/api/v1/channels/ch_other/file/download?path=x",
    })).rejects.toThrow();
    expect(showSaveDialog).not.toHaveBeenCalled();
    await expect(download(trustedEvent(), {
      url: "http://127.0.0.1:18790/api/v1/channels/ch_owner/file/download?path=x",
    })).resolves.toEqual({ saved: false, canceled: true });
  });

  it("returns canceled when the user dismisses the save dialog", async () => {
    const handlers = setup();
    const result = await handlers.get("haoagent:download-remote-file")!(
      trustedEvent(), { url: downloadUrl, defaultName: "report.pdf" }
    );
    expect(result).toEqual({ saved: false, canceled: true });
  });

  it("streams to a temp file and atomically renames onto the chosen path", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-dl-"));
    try {
      let requestedUrl = "";
      let requestedToken = "";
      const dest = path.join(temp, "report.pdf");
      const handlers = setup({
        showSaveDialog: vi.fn(async () => dest),
        fetch: vi.fn(async (url: string, token: string) => {
          requestedUrl = url;
          requestedToken = token;
          return new Response(webStreamOf("chunk-one\nchunk-two"), { status: 200 });
        }),
      });
      const result = await handlers.get("haoagent:download-remote-file")!(
        trustedEvent(), { url: downloadUrl, defaultName: "report.pdf" }
      );
      expect(result).toEqual({ saved: true, path: dest });
      expect(requestedUrl).toBe(downloadUrl);
      expect(requestedToken).toBe("cap-token");
      expect(fs.readFileSync(dest, "utf8")).toBe("chunk-one\nchunk-two");
      expect(fs.readdirSync(temp)).toEqual(["report.pdf"]);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("cleans up the temp file when the upstream stream fails mid-download", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-dl-"));
    try {
      const dest = path.join(temp, "big.bin");
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new TextEncoder().encode("partial"));
          controller.error(new Error("sftp stream broke"));
        },
      });
      const handlers = setup({
        showSaveDialog: vi.fn(async () => dest),
        fetch: vi.fn(async () => new Response(stream, { status: 200 })),
      });
      await expect(handlers.get("haoagent:download-remote-file")!(
        trustedEvent(), { url: downloadUrl }
      )).rejects.toThrow();
      expect(fs.readdirSync(temp)).toEqual([]);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("surfaces the daemon error message on HTTP failure", async () => {
    const handlers = setup({
      showSaveDialog: vi.fn(async () => "/tmp/report.pdf"),
      platform: "linux",
      fetch: vi.fn(async () => new Response(JSON.stringify({ error: "远程路径不存在" }), { status: 400 })),
      stat: vi.fn(async () => ({ isFile: () => true, isDirectory: () => true })),
    });
    await expect(handlers.get("haoagent:download-remote-file")!(
      trustedEvent(), { url: downloadUrl }
    )).rejects.toThrow("远程文件下载失败：远程路径不存在");
  });

  it("requires a desktop capability before showing any dialog", async () => {
    const showSaveDialog = vi.fn(async () => null);
    const handlers = setup({ showSaveDialog, getCapability: () => null });
    await expect(handlers.get("haoagent:download-remote-file")!(
      trustedEvent(), { url: downloadUrl }
    )).rejects.toThrow();
    expect(showSaveDialog).not.toHaveBeenCalled();
  });
});
