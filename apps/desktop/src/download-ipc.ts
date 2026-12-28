import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { formatMessage, type ResolvedUiLocale } from "@haoagent/shared";
import { isValidAbsoluteLocalPath } from "./workspace-ipc.js";

export interface DownloadIpcFrame {
  url: string;
}

export interface DownloadIpcEvent {
  senderFrame: DownloadIpcFrame | null;
}

export interface DownloadIpcRegistrar {
  handle(channel: string, listener: (event: DownloadIpcEvent, ...args: unknown[]) => Promise<unknown>): void;
}

/** Suggested default name in the save dialog; sanitized by the daemon already but re-checked here. */
export function sanitizeDefaultFilename(name: unknown): string {
  if (typeof name !== "string") return "download";
  const cleaned = name.replace(/[\\/:]/g, "_").replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, "").trim();
  const trimmed = cleaned.replace(/^[.\s]+|[.\s]+$/g, "");
  return trimmed || "download";
}

/**
 * Picks a collision-free name for callers that bypass the save dialog's own
 * overwrite confirmation. Exported for tests; the IPC path itself relies on
 * the native dialog asking before replacing an existing file.
 */
export function avoidClobber(dir: string, name: string, exists: (p: string) => boolean): string {
  if (!exists(path.join(dir, name))) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let i = 1; i < 500; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!exists(path.join(dir, candidate))) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

export interface DownloadIpcDeps {
  /** Only frames passing this check may invoke the download; keeps the capability token out of untrusted contexts. */
  isTrustedFrame: (frame: DownloadIpcFrame | null) => boolean;
  getLocale: () => ResolvedUiLocale;
  /** Opens the native save dialog; returns the chosen absolute path or null on cancel. */
  showSaveDialog: (options: { title: string; defaultPath: string }) => Promise<string | null>;
  saveDialogTitle: string;
  /** Fetches the file bytes; the capability token is attached by the main process and never enters the renderer. */
  fetch: (url: string, token: string) => Promise<Response>;
  /** Returns the daemon SSH desktop capability token, or null when unavailable. */
  getCapability: () => string | null;
  daemonBaseUrl: string;
  /** Detached session windows may only download files from their bound channel. */
  allowedChannelId?: string;
  stat?: (targetPath: string) => Promise<{ isFile(): boolean; isDirectory(): boolean } | null>;
  tmpSuffix?: string;
  platform?: NodeJS.Platform;
}

const RANDOM_TMP_ATTEMPTS = 20;

/**
 * Registers the "download remote file to local disk" IPC. Security model:
 * - only the trusted main document frame may invoke it;
 * - the main process asks the daemon with its own capability token, the
 *   renderer never sees it;
 * - bytes stream to a temp file in the target directory and are atomically
 *   renamed onto the destination; the temp file is always cleaned up.
 */
export function registerDownloadFileIpc(ipc: DownloadIpcRegistrar, deps: DownloadIpcDeps): void {
  const statFn = deps.stat ?? (async (targetPath: string) => {
    try { return await fs.promises.stat(targetPath); } catch { return null; }
  });
  const tmpSuffix = deps.tmpSuffix ?? ".part";

  const assertTrusted = (event: DownloadIpcEvent): void => {
    if (!deps.isTrustedFrame(event.senderFrame)) {
      throw new Error(formatMessage("file.invalidPath", deps.getLocale()));
    }
  };

  ipc.handle("haoagent:download-remote-file", async (event, request: unknown) => {
    assertTrusted(event);
    const input = (request ?? {}) as {
      url?: unknown;
      defaultName?: unknown;
    };
    if (typeof input.url !== "string") {
      throw new Error(formatMessage("file.invalidPath", deps.getLocale()));
    }
    let target: URL;
    try { target = new URL(input.url); } catch {
      throw new Error(formatMessage("file.invalidPath", deps.getLocale()));
    }
    // Only this daemon, only the streaming download route, no credentials in the URL.
    if (target.origin !== deps.daemonBaseUrl || target.username || target.password) {
      throw new Error(formatMessage("file.invalidPath", deps.getLocale()));
    }
    const routeMatch = /^\/api\/v1\/channels\/([^/]+)\/file\/download$/.exec(target.pathname);
    if (!routeMatch) throw new Error(formatMessage("file.invalidPath", deps.getLocale()));
    let requestedChannelId: string;
    try { requestedChannelId = decodeURIComponent(routeMatch[1]); } catch {
      throw new Error(formatMessage("file.invalidPath", deps.getLocale()));
    }
    if (deps.allowedChannelId !== undefined && requestedChannelId !== deps.allowedChannelId) {
      throw new Error(formatMessage("file.invalidPath", deps.getLocale()));
    }
    // A capability token must ride the Authorization header from the main
    // process, never the renderer-supplied URL.
    for (const key of target.searchParams.keys()) {
      if (/^(token|authorization|apikey|api_key|access_token)$/i.test(key)) {
        throw new Error(formatMessage("file.invalidPath", deps.getLocale()));
      }
    }
    const capability = deps.getCapability();
    if (!capability) throw new Error(formatMessage("server.remoteDownloadFailed", deps.getLocale(), { detail: "desktop capability unavailable" }));
    const defaultName = sanitizeDefaultFilename(input.defaultName);
    const savePath = await deps.showSaveDialog({ title: deps.saveDialogTitle, defaultPath: defaultName });
    if (!savePath) return { saved: false as const, canceled: true as const };
    if (!isValidAbsoluteLocalPath(savePath, deps.platform ?? process.platform)) {
      throw new Error(formatMessage("file.invalidPath", deps.getLocale()));
    }
    const destDir = path.dirname(savePath);
    const dirStat = await statFn(destDir);
    if (!dirStat || typeof dirStat.isDirectory !== "function" || !dirStat.isDirectory()) {
      throw new Error(formatMessage("file.notFound", deps.getLocale()));
    }

    let response: Response;
    try {
      response = await deps.fetch(target.href, capability);
    } catch (error) {
      throw new Error(formatMessage("server.remoteDownloadFailed", deps.getLocale(), {
        detail: error instanceof Error ? error.message : "fetch failed",
      }));
    }
    if (!response.ok || !response.body) {
      let detail = `HTTP ${response.status}`;
      try {
        const data = await response.json() as { error?: string };
        if (data.error) detail = data.error;
      } catch { /* body was not JSON */ }
      throw new Error(formatMessage("server.remoteDownloadFailed", deps.getLocale(), { detail }));
    }

    // The native save dialog already asks before replacing an existing file,
    // so reaching this point with an existing target is an explicit user
    // confirmation. Everything below is temp-file + atomic rename.
    const finalPath = savePath;

    // Temp file lives in the destination directory so the final rename stays on
    // one filesystem and is atomic. Random suffix avoids concurrent collisions.
    let tmpPath = "";
    try {
      for (let attempt = 0; attempt < RANDOM_TMP_ATTEMPTS; attempt++) {
        const candidate = `${finalPath}.${process.pid}.${Math.random().toString(36).slice(2, 10)}${tmpSuffix}`;
        if (!fs.existsSync(candidate)) { tmpPath = candidate; break; }
      }
      if (!tmpPath) throw new Error("unable to allocate temp file");
      await pipeline(
        Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
        fs.createWriteStream(tmpPath, { flags: "wx", mode: 0o644 })
      );
      await fs.promises.rename(tmpPath, finalPath);
      tmpPath = "";
      return { saved: true as const, path: finalPath };
    } catch (error) {
      if (tmpPath) {
        await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
      }
      throw error instanceof Error ? error : new Error(String(error));
    }
  });
}
