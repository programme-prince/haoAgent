import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { app, shell, webContents, type BrowserWindow, type Rectangle } from "electron";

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
    throw new Error("无效的浏览器视图 ID");
  }
  const guest = webContents.fromId(guestId);
  if (!guest || guest.isDestroyed() || guest.getType() !== "webview") {
    throw new Error("浏览器视图不存在或已关闭");
  }
  if (guest.hostWebContents?.id !== win.webContents.id) {
    throw new Error("无权访问其他窗口的浏览器视图");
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

let webContentsGuardRegistered = false;

export function registerBrowserBridge(win: BrowserWindow, entryUrl: string): void {
  const verifySender = (event: Electron.IpcMainInvokeEvent) => {
    if (event.senderFrame !== win.webContents.mainFrame || event.senderFrame.url !== entryUrl) {
      throw new Error("未授权的浏览器桥接调用");
    }
  };

  // Harden every <webview> attached inside the main window.
  win.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    delete webPreferences.preload;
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
    app.on("web-contents-created", (_event, contents) => {
      if (contents.getType() !== "webview") return;
      contents.setWindowOpenHandler(({ url }) => {
        if (isAllowedBrowserExternalUrl(url)) {
          // Navigate inside the embedded browser instead of popping unmanaged windows.
          void contents.loadURL(url).catch(() => {});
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
      throw new Error("不支持打开该协议的链接");
    }
    const target = resolveExternalTarget(rawUrl);
    if (!target) {
      throw new Error("不支持打开该协议的链接");
    }
    if (target.kind === "file") {
      const stat = await fs.promises.stat(target.filePath).catch(() => null);
      if (!stat || !stat.isFile()) {
        throw new Error(`找不到本地文件：${target.filePath}`);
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
        throw new Error("预览页已关闭或切换");
      }
    };
    checkPage();
    const image = await guest.capturePage();
    checkPage();
    if (image.isEmpty()) throw new Error("预览页暂无可录制的画面");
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
        throw new Error("当前页面尚未渲染完成，无法截取画面");
      }
      return `data:image/png;base64,${png.toString("base64")}`;
    }
  );
}
