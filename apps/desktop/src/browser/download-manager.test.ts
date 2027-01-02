import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  approveDownload,
  attachDownloadManager,
  avoidClobberPath,
  clearCompletedDownloads,
  configureDownloadManagerPaths,
  denyDownload,
  evaluateDownloadDanger,
  getGuestDownloadStateCounts,
  listDownloads,
  markGuestAgentActive,
  registerGuestChannelForDownloads,
  releaseGuestDownloadState,
  sanitizeDownloadFilename,
  setDownloadDangerGuardListener,
  type DownloadItemLike,
} from "./download-manager.js";

function createFakeDownloadItem(overrides: Partial<DownloadItemLike> = {}) {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  let savePath = "";
  let paused = false;
  const item: DownloadItemLike = {
    getURL: () => "https://example.com/report.pdf",
    getFilename: () => "report.pdf",
    getMimeType: () => "application/pdf",
    getTotalBytes: () => 1024,
    getReceivedBytes: () => 0,
    getSavePath: () => savePath,
    setSavePath: (p) => {
      savePath = p;
    },
    pause: vi.fn(() => {
      paused = true;
    }),
    resume: vi.fn(() => {
      paused = false;
    }),
    cancel: vi.fn(),
    isPaused: () => paused,
    on: (ev, fn) => {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
    },
    ...overrides,
  };
  return {
    item,
    emit: (ev: string, ...args: unknown[]) => {
      for (const fn of listeners.get(ev) ?? []) fn(...args);
    },
  };
}

describe("download-manager", () => {
  it("sanitizes filenames and avoids clobbering existing files", () => {
    expect(sanitizeDownloadFilename("../evil:name?.pdf")).toBe("evil_name_.pdf");
    expect(sanitizeDownloadFilename("CON.txt")).toBe("_CON.txt");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-dl-"));
    try {
      const first = path.join(tmp, "file.csv");
      fs.writeFileSync(first, "a");
      expect(path.basename(avoidClobberPath(tmp, "file.csv"))).toBe("file (1).csv");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("flags dangerous executable extensions and oversized files", () => {
    expect(evaluateDownloadDanger({ filename: "installer.exe", mimeType: "", totalBytes: 100, maxFileSizeMb: 500 }).dangerous).toBe(true);
    expect(evaluateDownloadDanger({ filename: "script.ps1", mimeType: "", totalBytes: 100, maxFileSizeMb: 500 }).dangerous).toBe(true);
    expect(evaluateDownloadDanger({ filename: "archive.zip", mimeType: "application/zip", totalBytes: 600 * 1024 * 1024, maxFileSizeMb: 500 }).dangerous).toBe(true);
    expect(evaluateDownloadDanger({ filename: "report.pdf", mimeType: "application/pdf", totalBytes: 2048, maxFileSizeMb: 500 }).dangerous).toBe(false);
  });

  it("sets savePath synchronously for Bot-triggered downloads and pauses dangerous ones for approval", () => {
    const tmpApp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-dl-app-"));
    const tmpDl = fs.mkdtempSync(path.join(os.tmpdir(), "hao-dl-usr-"));
    configureDownloadManagerPaths({ appDataDir: tmpApp, userDownloadsDir: tmpDl });
    let willDownloadHandler: ((ev: unknown, item: DownloadItemLike, wc?: { id?: number }) => void) | undefined;
    const ses = {
      on: (_ev: "will-download", fn: (ev: unknown, item: DownloadItemLike, wc?: { id?: number }) => void) => {
        willDownloadHandler = fn;
      },
    };
    attachDownloadManager(ses, "persist:haoagent-browser-default");
    registerGuestChannelForDownloads(42, "ch_test_dl");
    markGuestAgentActive(42);

    const dangerEvents: string[] = [];
    setDownloadDangerGuardListener((rec) => dangerEvents.push(rec.id));

    try {
      const dispatch = willDownloadHandler;
      expect(dispatch).toBeDefined();
      // Safe PDF triggered by Bot
      const safeFake = createFakeDownloadItem();
      dispatch!({}, safeFake.item, { id: 42 });
      expect(safeFake.item.getSavePath()).toContain("ch_test_dl");
      safeFake.emit("done", {}, "completed");

      // Dangerous EXE triggered by Bot
      const dangerFake = createFakeDownloadItem({
        getFilename: () => "setup.exe",
        getMimeType: () => "application/x-msdownload",
      });
      dispatch!({}, dangerFake.item, { id: 42 });
      expect(dangerFake.item.pause).toHaveBeenCalledTimes(1);
      expect(dangerEvents.length).toBe(1);

      const recId = dangerEvents[0];
      expect(approveDownload(recId)).toBe(true);
      expect(dangerFake.item.resume).toHaveBeenCalledTimes(1);
      expect(denyDownload(recId)).toBe(true);
      expect(dangerFake.item.cancel).toHaveBeenCalledTimes(1);

      expect(listDownloads().length).toBeGreaterThanOrEqual(2);
      expect(clearCompletedDownloads()).toBeGreaterThanOrEqual(2);
    } finally {
      setDownloadDangerGuardListener(null);
      fs.rmSync(tmpApp, { recursive: true, force: true });
      fs.rmSync(tmpDl, { recursive: true, force: true });
    }
  });

  it("releases and bounds per-guest download tracking maps", () => {
    const base = getGuestDownloadStateCounts();
    registerGuestChannelForDownloads(9001, "ch_1");
    markGuestAgentActive(9001);
    expect(getGuestDownloadStateCounts().channels).toBe(base.channels + 1);
    expect(getGuestDownloadStateCounts().agentOps).toBe(base.agentOps + 1);
    releaseGuestDownloadState(9001);
    expect(getGuestDownloadStateCounts()).toEqual(base);

    for (let i = 1; i <= 300; i += 1) {
      registerGuestChannelForDownloads(10_000 + i, `ch_${i}`);
      markGuestAgentActive(10_000 + i);
    }
    const counts = getGuestDownloadStateCounts();
    expect(counts.channels).toBe(256);
    expect(counts.agentOps).toBe(256);

    for (let i = 1; i <= 300; i += 1) {
      releaseGuestDownloadState(10_000 + i);
    }
    expect(getGuestDownloadStateCounts()).toEqual({ channels: 0, agentOps: 0 });

    // Invalid guest IDs are ignored.
    registerGuestChannelForDownloads(0, "ch_zero");
    registerGuestChannelForDownloads(-5, "ch_neg");
    registerGuestChannelForDownloads(Number.NaN, "ch_nan");
    markGuestAgentActive(Number.POSITIVE_INFINITY);
    expect(getGuestDownloadStateCounts()).toEqual({ channels: 0, agentOps: 0 });
  });

  it("releasing guest tracking state does not delete an active download", () => {
    const tmpApp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-dl-rel-app-"));
    const tmpDl = fs.mkdtempSync(path.join(os.tmpdir(), "hao-dl-rel-usr-"));
    configureDownloadManagerPaths({ appDataDir: tmpApp, userDownloadsDir: tmpDl });
    let willDownloadHandler: ((ev: unknown, item: DownloadItemLike, wc?: { id?: number }) => void) | undefined;
    const ses = {
      on: (_ev: "will-download", fn: (ev: unknown, item: DownloadItemLike, wc?: { id?: number }) => void) => {
        willDownloadHandler = fn;
      },
    };
    attachDownloadManager(ses, "persist:haoagent-browser-rel");
    registerGuestChannelForDownloads(777, "ch_active_dl");
    markGuestAgentActive(777);

    try {
      const fake = createFakeDownloadItem({ getFilename: () => "big-archive.tar.gz" });
      willDownloadHandler!({}, fake.item, { id: 777 });

      // Guest tab closes while the download is still progressing.
      releaseGuestDownloadState(777);
      expect(getGuestDownloadStateCounts()).toEqual({ channels: 0, agentOps: 0 });

      const active = listDownloads().find((d) => d.guestId === 777 && d.filename === "big-archive.tar.gz");
      expect(active).toBeDefined();
      expect(active?.state).toBe("progressing");

      fake.emit("done", {}, "completed");
      expect(clearCompletedDownloads()).toBeGreaterThanOrEqual(1);
    } finally {
      fs.rmSync(tmpApp, { recursive: true, force: true });
      fs.rmSync(tmpDl, { recursive: true, force: true });
    }
  });
});
