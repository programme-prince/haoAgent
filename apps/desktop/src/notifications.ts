import fs from "node:fs";
import { app, nativeImage, Notification, type BrowserWindow } from "electron";

interface NotifyPayload {
  title?: unknown;
  body?: unknown;
  channelId?: unknown;
  silent?: unknown;
}

const activeNotifications = new Set<Notification>();
let cachedBadgeIcon: Electron.NativeImage | null = null;

function getBadgeIcon(): Electron.NativeImage {
  if (cachedBadgeIcon) return cachedBadgeIcon;
  const size = 16;
  const buf = Buffer.alloc(size * size * 4);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const rOuter = 7.0;
  const rInner = 6.0;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);
      const offset = (y * size + x) * 4;
      if (dist <= rOuter) {
        const alpha = dist <= rInner ? 255 : Math.round(255 * Math.max(0, (rOuter - dist) / (rOuter - rInner)));
        // BGRA byte order for nativeImage.createFromBitmap
        buf[offset] = 38;     // B
        buf[offset + 1] = 38; // G
        buf[offset + 2] = 220; // R
        buf[offset + 3] = alpha;
      }
    }
  }
  cachedBadgeIcon = nativeImage.createFromBitmap(buf, { width: size, height: size });
  return cachedBadgeIcon;
}

function isAllowedSender(
  event: Electron.IpcMainInvokeEvent,
  window: BrowserWindow,
  entryUrl: string
): boolean {
  return (
    event.senderFrame === window.webContents.mainFrame &&
    event.senderFrame.url === entryUrl
  );
}

export function registerNotificationBridge(
  window: BrowserWindow,
  entryUrl: string,
  iconPath?: string
): void {
  const validIcon = iconPath && fs.existsSync(iconPath) ? iconPath : undefined;

  window.on("focus", () => {
    if (!window.isDestroyed()) window.flashFrame(false);
  });

  window.webContents.ipc.handle("haoagent:notify", (event, raw: unknown) => {
    if (!isAllowedSender(event, window, entryUrl)) return false;
    if (!raw || typeof raw !== "object") return false;
    const payload = raw as NotifyPayload;
    if (typeof payload.title !== "string" || typeof payload.body !== "string") return false;
    if (!Notification.isSupported()) return false;

    const title = payload.title.slice(0, 120);
    const body = payload.body.slice(0, 300);
    const channelId = typeof payload.channelId === "string" ? payload.channelId : "";
    const silent = typeof payload.silent === "boolean" ? payload.silent : false;

    const notification = new Notification({
      title,
      body,
      silent,
      ...(validIcon ? { icon: validIcon } : {}),
    });

    activeNotifications.add(notification);
    const cleanup = () => {
      activeNotifications.delete(notification);
    };

    notification.once("click", () => {
      cleanup();
      if (window.isDestroyed()) return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      window.webContents.send("haoagent:notification-click", { channelId });
    });
    notification.once("close", cleanup);
    notification.once("failed", cleanup);

    notification.show();
    if (!window.isDestroyed() && !window.isFocused()) {
      window.flashFrame(true);
    }
    return true;
  });

  window.webContents.ipc.handle("haoagent:set-badge", (event, rawCount: unknown) => {
    if (!isAllowedSender(event, window, entryUrl)) return;
    const count =
      typeof rawCount === "number" && Number.isFinite(rawCount)
        ? Math.max(0, Math.min(999, Math.floor(rawCount)))
        : 0;

    if (process.platform === "win32") {
      if (!window.isDestroyed()) {
        window.setOverlayIcon(
          count > 0 ? getBadgeIcon() : null,
          count > 0 ? `${count} 条未读通知` : ""
        );
      }
    } else {
      app.setBadgeCount(count);
    }
  });
}
