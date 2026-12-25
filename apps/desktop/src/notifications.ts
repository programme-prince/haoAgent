import { dt } from "./desktop-locale.js";
import { getDesktopLocale } from "./application-menu.js";
import fs from "node:fs";
import { app, nativeImage, Notification, type BrowserWindow } from "electron";

interface NotifyPayload {
  title?: unknown;
  body?: unknown;
  channelId?: unknown;
  approvalId?: unknown;
  silent?: unknown;
}

const activeNotifications = new Set<Notification>();
const badgeIconCache = new Map<string, Electron.NativeImage>();

const GLYPHS: Record<string, string[]> = {
  "1": [
    "..1..",
    ".11..",
    "..1..",
    "..1..",
    "..1..",
    "..1..",
    ".111.",
  ],
  "2": [
    ".111.",
    "1...1",
    "....1",
    "..11.",
    ".1...",
    "1....",
    "11111",
  ],
  "3": [
    ".111.",
    "1...1",
    "....1",
    "..11.",
    "....1",
    "1...1",
    ".111.",
  ],
  "4": [
    "...1.",
    "..11.",
    ".1.1.",
    "1..1.",
    "11111",
    "...1.",
    "...1.",
  ],
  "5": [
    "11111",
    "1....",
    "1111.",
    "....1",
    "....1",
    "1...1",
    ".111.",
  ],
  "6": [
    ".111.",
    "1....",
    "1111.",
    "1...1",
    "1...1",
    "1...1",
    ".111.",
  ],
  "7": [
    "11111",
    "....1",
    "...1.",
    "..1..",
    ".1...",
    ".1...",
    ".1...",
  ],
  "8": [
    ".111.",
    "1...1",
    "1...1",
    ".111.",
    "1...1",
    "1...1",
    ".111.",
  ],
  "9": [
    ".111.",
    "1...1",
    "1...1",
    ".1111",
    "....1",
    "...1.",
    ".11..",
  ],
  "+": [
    ".....",
    "..1..",
    "..1..",
    "11111",
    "..1..",
    "..1..",
    ".....",
  ],
};

function getBadgeIcon(count: number): Electron.NativeImage {
  const label = count > 9 ? "9+" : String(Math.max(1, count));
  const cached = badgeIconCache.get(label);
  if (cached) return cached;

  const size = 32;
  const buf = Buffer.alloc(size * size * 4);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const rBorder = 14.5;
  const rFill = 12.2;
  const samples = 4;

  // 4x4 supersampled crisp circle with white outer ring + crimson fill
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let rAcc = 0;
      let gAcc = 0;
      let bAcc = 0;
      let aAcc = 0;

      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const px = x + (sx + 0.5) / samples - 0.5;
          const py = y + (sy + 0.5) / samples - 0.5;
          const dist = Math.hypot(px - cx, py - cy);
          if (dist <= rFill) {
            rAcc += 225;
            gAcc += 29;
            bAcc += 72;
            aAcc += 255;
          } else if (dist <= rBorder) {
            rAcc += 255;
            gAcc += 255;
            bAcc += 255;
            aAcc += 255;
          }
        }
      }

      const total = samples * samples;
      const alpha = Math.round(aAcc / total);
      const offset = (y * size + x) * 4;
      if (alpha > 0) {
        // Premultiplied BGRA for nativeImage.createFromBitmap on Windows
        const premul = aAcc > 0 ? alpha / (aAcc / total) : 0;
        buf[offset] = Math.min(255, Math.round((bAcc / total) * premul));
        buf[offset + 1] = Math.min(255, Math.round((gAcc / total) * premul));
        buf[offset + 2] = Math.min(255, Math.round((rAcc / total) * premul));
        buf[offset + 3] = alpha;
      }
    }
  }

  // Draw crisp centered white digit(s)
  const chars = label.split("");
  const drawScaleX = chars.length === 1 ? 2 : 1;
  const drawScaleY = 2;
  const charW = 5 * drawScaleX;
  const gap = chars.length === 1 ? 0 : 2;
  const totalW = chars.length * charW + (chars.length - 1) * gap;
  const startX = Math.round((size - totalW) / 2);
  const actualStartY = Math.round((size - 7 * drawScaleY) / 2);

  chars.forEach((ch, idx) => {
    const glyph = GLYPHS[ch];
    if (!glyph) return;
    const gx0 = startX + idx * (charW + gap);
    for (let row = 0; row < glyph.length; row++) {
      for (let col = 0; col < glyph[row].length; col++) {
        if (glyph[row][col] !== "1") continue;
        for (let dy = 0; dy < drawScaleY; dy++) {
          for (let dx = 0; dx < drawScaleX; dx++) {
            const px = gx0 + col * drawScaleX + dx;
            const py = actualStartY + row * drawScaleY + dy;
            if (px >= 0 && px < size && py >= 0 && py < size) {
              const offset = (py * size + px) * 4;
              buf[offset] = 255;
              buf[offset + 1] = 255;
              buf[offset + 2] = 255;
              buf[offset + 3] = 255;
            }
          }
        }
      }
    }
  });

  const img = nativeImage.createFromBitmap(buf, { width: size, height: size });
  badgeIconCache.set(label, img);
  return img;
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
    const approvalId = typeof payload.approvalId === "string" ? payload.approvalId : undefined;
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
      window.webContents.send("haoagent:notification-click", { channelId, approvalId });
    });
    notification.once("close", cleanup);
    notification.once("failed", cleanup);

    notification.show();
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
          count > 0 ? getBadgeIcon(count) : null,
          count > 0 ? dt(getDesktopLocale(), "badge.unreadCount", { count }) : ""
        );
      }
    } else {
      app.setBadgeCount(count);
    }
  });
}
