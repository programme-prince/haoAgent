import { dtCurrent } from "./desktop-locale.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, ipcMain, shell, webContents, type BrowserWindow, type Rectangle } from "electron";
import type { BrowserAgentOpPayload } from "@haoagent/shared";
import { executeBrowserAgentOp, fillCredentialsViaCdp } from "./browser/action-executor.js";
import { disposeCdpSession } from "./browser/cdp-session.js";
import { registerBrowserImportIpc } from "./browser-import/ipc.js";
import { matchPasswordsForOrigin, unsealPasswordEntry } from "./browser-import/password-vault.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GUEST_AUTOFILL_PRELOAD = path.join(__dirname, "browser", "guest-autofill-preload.cjs");

const ALLOWED_PARTITION_RE = /^(?:persist:)?haoagent-browser-[a-z0-9_-]{1,32}$/;
const DEFAULT_BROWSER_PARTITION = "persist:haoagent-browser-default";

export function isAllowedBrowserExternalUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "file:";
  } catch {
    return false;
  }
}

export function sanitizeWebviewPartition(raw: unknown): string {
  if (typeof raw === "string" && ALLOWED_PARTITION_RE.test(raw)) {
    return raw;
  }
  return DEFAULT_BROWSER_PARTITION;
}

export function isAllowedWebviewAttachUrl(raw: unknown): boolean {
  if (typeof raw !== "string" || !raw.trim()) return true;
  const trimmed = raw.trim();
  if (trimmed === "about:blank") return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "file:";
  } catch {
    return false;
  }
}

function getOwnedGuestWebContents(win: BrowserWindow, guestId: unknown) {
  if (typeof guestId !== "number" || !Number.isInteger(guestId) || guestId <= 0) {
    throw new Error(dtCurrent("browser.invalidViewId"));
  }
  const guest = webContents.fromId(guestId);
  if (!guest || guest.isDestroyed() || guest.getType() !== "webview") {
    throw new Error(dtCurrent("browser.viewClosed"));
  }
  if (guest.hostWebContents?.id !== win.webContents.id) {
    throw new Error(dtCurrent("browser.viewForbidden"));
  }
  return guest;
}

function sanitizeCaptureRect(raw: unknown): Rectangle | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const candidate = raw as Record<string, unknown>;
  const x = Number(candidate.x);
  const y = Number(candidate.y);
  const width = Number(candidate.width);
  const height = Number(candidate.height);
  if (![x, y, width, height].every((n) => Number.isFinite(n))) return undefined;
  if (width < 2 || height < 2) return undefined;
  return {
    x: Math.max(0, Math.floor(x)),
    y: Math.max(0, Math.floor(y)),
    width: Math.max(2, Math.ceil(width)),
    height: Math.max(2, Math.ceil(height)),
  };
}

export type WebviewShortcutAction =
  | "find"
  | "hard-reload"
  | "toggle-grab"
  | "zoom-in"
  | "zoom-out"
  | "zoom-reset";

export function matchWebviewShortcut(input: {
  type?: string;
  key?: string;
  control?: boolean;
  meta?: boolean;
  shift?: boolean;
  alt?: boolean;
}): WebviewShortcutAction | null {
  if (input.type !== "keyDown") return null;
  const key = (input.key || "").toLowerCase();
  const primary = Boolean(input.control || input.meta);
  const shift = Boolean(input.shift);
  const alt = Boolean(input.alt);

  if (primary && !alt && !shift && key === "f") return "find";
  if (primary && !alt && shift && key === "r") return "hard-reload";
  if (alt && !primary && !shift && key === "c") return "toggle-grab";
  if (primary && !alt && !shift && (key === "=" || key === "+")) return "zoom-in";
  if (primary && !alt && !shift && key === "-") return "zoom-out";
  if (primary && !alt && !shift && key === "0") return "zoom-reset";
  return null;
}

export function resolveExternalTarget(raw: string):
  | { kind: "url"; url: string }
  | { kind: "file"; filePath: string }
  | null {
  if (!isAllowedBrowserExternalUrl(raw)) return null;
  const parsed = new URL(raw.trim());
  if (parsed.protocol === "file:") {
    try {
      return { kind: "file", filePath: fileURLToPath(parsed) };
    } catch {
      return null;
    }
  }
  return { kind: "url", url: parsed.href };
}

export function buildStandardBrowserUserAgent(rawUa: string): string {
  return rawUa
    .replace(/\s+haoAgent\/\S+/gi, "")
    .replace(/\s+Electron\/\S+/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

let webContentsGuardRegistered = false;
const configuredUaSessions = new WeakSet<Electron.Session>();

export function registerBrowserBridge(win: BrowserWindow, entryUrl: string): void {
  const verifySender = (event: Electron.IpcMainInvokeEvent) => {
    if (event.senderFrame !== win.webContents.mainFrame || event.senderFrame.url !== entryUrl) {
      throw new Error(dtCurrent("browser.unauthorizedBridge"));
    }
  };

  // Harden every <webview> attached inside the main window.
  win.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    delete webPreferences.preload;
    // Phase 4: attach strictly readonly autofill detector preload if compiled
    if (fs.existsSync(GUEST_AUTOFILL_PRELOAD)) {
      webPreferences.preload = GUEST_AUTOFILL_PRELOAD;
    }
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    webPreferences.allowRunningInsecureContent = false;
    webPreferences.partition = sanitizeWebviewPartition(params.partition);
    params.partition = webPreferences.partition;

    if (!isAllowedWebviewAttachUrl(params.src)) {
      event.preventDefault();
    }
  });

  if (!webContentsGuardRegistered) {
    webContentsGuardRegistered = true;
    // Phase 4: listen for guest login-field focus, strictly verifying mainFrame origin in main process.
    ipcMain.on("haoagent:browser-autofill-focus", (event) => {
      const sender = event.sender;
      if (!sender || sender.isDestroyed() || sender.getType() !== "webview") return;
      if (event.senderFrame !== sender.mainFrame) return;
      const origin = event.senderFrame.origin || sender.getURL();
      const entries = matchPasswordsForOrigin(origin);
      if (entries.length === 0) return;
      const host = sender.hostWebContents;
      if (!host || host.isDestroyed()) return;
      host.send("haoagent:browser-autofill-prompt", { guestId: sender.id, origin, entries });
    });

    app.on("web-contents-created", (_event, contents) => {
      if (contents.getType() !== "webview") return;
      // Strip Electron/app tokens so embedded browser tabs report the real Chromium version cleanly.
      const guestSession = contents.session;
      if (!configuredUaSessions.has(guestSession)) {
        configuredUaSessions.add(guestSession);
        const cleanUa = buildStandardBrowserUserAgent(guestSession.getUserAgent());
        if (cleanUa) guestSession.setUserAgent(cleanUa);
      }
      const cleanWebContentsUa = buildStandardBrowserUserAgent(contents.getUserAgent());
      if (cleanWebContentsUa) contents.setUserAgent(cleanWebContentsUa);
      contents.once("destroyed", () => disposeCdpSession(contents.id));
      contents.setWindowOpenHandler(({ url }) => {
        if (isAllowedBrowserExternalUrl(url)) {
          const host = contents.hostWebContents;
          if (host && !host.isDestroyed()) {
            host.send("haoagent:browser-new-tab", { guestId: contents.id, url });
          } else {
            void contents.loadURL(url).catch(() => {});
          }
        }
        return { action: "deny" };
      });
      // Forward browser-chrome shortcuts while focus is inside the embedded guest <webview>.
      contents.on("before-input-event", (event, input) => {
        const action = matchWebviewShortcut(input);
        if (!action) return;
        const host = contents.hostWebContents;
        if (!host || host.isDestroyed()) return;
        event.preventDefault();
        host.send("haoagent:browser-shortcut", { guestId: contents.id, action });
      });
    });
  }

  win.webContents.ipc.handle("haoagent:browser-open-external", async (event, rawUrl: unknown) => {
    verifySender(event);
    if (typeof rawUrl !== "string") {
      throw new Error(dtCurrent("browser.unsupportedProtocol"));
    }
    const target = resolveExternalTarget(rawUrl);
    if (!target) {
      throw new Error(dtCurrent("browser.unsupportedProtocol"));
    }
    if (target.kind === "file") {
      const stat = await fs.promises.stat(target.filePath).catch(() => null);
      if (!stat || !stat.isFile()) {
        throw new Error(dtCurrent("browser.localFileMissing", { path: target.filePath }));
      }
      const openErr = await shell.openPath(target.filePath);
      if (openErr) {
        throw new Error(openErr);
      }
      return;
    }
    await shell.openExternal(target.url);
  });

  win.webContents.ipc.handle("haoagent:browser-open-devtools", async (event, guestId: unknown) => {
    verifySender(event);
    const guest = getOwnedGuestWebContents(win, guestId);
    if (guest.isDevToolsOpened()) {
      guest.closeDevTools();
    } else {
      guest.openDevTools({ mode: "detach" });
    }
  });

  // Pull one bounded frame at a time. No desktop source, audio or background subscription.
  win.webContents.ipc.handle("haoagent:browser-recording-frame", async (event, guestId: unknown, url: unknown) => {
    verifySender(event);
    const guest = getOwnedGuestWebContents(win, guestId);
    const checkPage = () => {
      if (guest.isDestroyed() || guest.isLoadingMainFrame() || !url || guest.getURL() !== url) {
        throw new Error(dtCurrent("browser.previewClosed"));
      }
    };
    checkPage();
    const image = await guest.capturePage();
    checkPage();
    if (image.isEmpty()) throw new Error(dtCurrent("browser.previewEmpty"));
    const { width, height } = image.getSize();
    const frame = Math.max(width, height) <= 1280 ? image : image.resize(
      width >= height ? { width: 1280, quality: "good" } : { height: 1280, quality: "good" }
    );
    return frame.toJPEG(85);
  });

  win.webContents.ipc.handle(
    "haoagent:browser-capture-page",
    async (event, payload: { guestId?: unknown; rect?: unknown } | undefined) => {
      verifySender(event);
      const guest = getOwnedGuestWebContents(win, payload?.guestId);
      const rect = sanitizeCaptureRect(payload?.rect);
      const image = rect ? await guest.capturePage(rect) : await guest.capturePage();
      const png = image.toPNG();
      if (!png || png.length === 0) {
        throw new Error(dtCurrent("browser.pageNotReady"));
      }
      return `data:image/png;base64,${png.toString("base64")}`;
    }
  );

  // Phase 2: Agent CDP control operations
  win.webContents.ipc.handle(
    "haoagent:browser-agent-op",
    async (event, payload: { guestId?: unknown; op?: BrowserAgentOpPayload } | undefined) => {
      verifySender(event);
      const guest = getOwnedGuestWebContents(win, payload?.guestId);
      if (!payload?.op || typeof payload.op.action !== "string") {
        return { ok: false, error: dtCurrent("browser.invalidOpParams") };
      }
      return executeBrowserAgentOp(guest, payload.op);
    }
  );

  // Phase 4: Unseal saved password strictly in main process and fill via CDP Input.insertText
  win.webContents.ipc.handle(
    "haoagent:browser-passwords-fill",
    async (event, payload: { guestId?: unknown; entryId?: unknown } | undefined) => {
      verifySender(event);
      const guest = getOwnedGuestWebContents(win, payload?.guestId);
      if (typeof payload?.entryId !== "string" || !payload.entryId) {
        return { ok: false, error: dtCurrent("browser.invalidCredId") };
      }
      const entry = unsealPasswordEntry(payload.entryId);
      if (!entry) return { ok: false, error: dtCurrent("browser.credNotFound") };
      try {
        const guestOrigin = new URL(guest.getURL()).origin;
        if (guestOrigin !== entry.origin) {
          return { ok: false, error: dtCurrent("browser.originMismatch") };
        }
      } catch {
        return { ok: false, error: dtCurrent("browser.originUnverified") };
      }
      return fillCredentialsViaCdp(guest, entry.username, entry.password);
    }
  );

  // Phase 3: Local browser data import IPC handlers
  registerBrowserImportIpc(win, verifySender);
}
