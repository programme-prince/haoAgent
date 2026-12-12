declare global {
  interface Window {
    __HAOAGENT_NOTIFY__?: (payload: {
      title: string;
      body: string;
      channelId?: string;
      approvalId?: string;
      silent?: boolean;
    }) => Promise<boolean>;
    __HAOAGENT_SET_BADGE__?: (count: number) => Promise<void>;
    __HAOAGENT_ON_NOTIFICATION_CLICK__?: (
      cb: (data: { channelId?: string; approvalId?: string }) => void
    ) => () => void;
  }
}

export function isDesktopNotifyAvailable(): boolean {
  return typeof window !== "undefined" && typeof window.__HAOAGENT_NOTIFY__ === "function";
}

export function getBrowserNotificationPermission(): NotificationPermission | "unsupported" {
  if (typeof window === "undefined" || !("Notification" in window)) return "unsupported";
  return Notification.permission;
}

export async function requestBrowserPermission(): Promise<NotificationPermission | "unsupported"> {
  if (typeof window === "undefined" || !("Notification" in window)) return "unsupported";
  if (Notification.permission === "granted") return "granted";
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

export async function showSystemNotification(
  payload: {
    id?: string;
    title: string;
    body: string;
    channelId?: string;
    approvalId?: string;
    silent?: boolean;
  },
  onClick?: (channelId: string) => void
): Promise<boolean> {
  if (typeof window === "undefined") return false;

  if (typeof window.__HAOAGENT_NOTIFY__ === "function") {
    try {
      return await window.__HAOAGENT_NOTIFY__({
        title: payload.title,
        body: payload.body,
        channelId: payload.channelId,
        approvalId: payload.approvalId,
        silent: payload.silent,
      });
    } catch {
      return false;
    }
  }

  if ("Notification" in window && Notification.permission === "granted") {
    try {
      const notif = new Notification(payload.title, {
        body: payload.body,
        ...(payload.id ? { tag: payload.id } : {}),
        silent: payload.silent,
      });
      notif.onclick = () => {
        try {
          window.focus();
        } catch {
          // ignore
        }
        if (payload.channelId) {
          onClick?.(payload.channelId);
        }
        notif.close();
      };
      return true;
    } catch {
      return false;
    }
  }

  return false;
}

export function setAppBadge(count: number): void {
  if (typeof window !== "undefined" && typeof window.__HAOAGENT_SET_BADGE__ === "function") {
    void window.__HAOAGENT_SET_BADGE__(count);
  }
}

export function onDesktopNotificationClick(cb: (channelId: string, approvalId?: string) => void): () => void {
  if (
    typeof window !== "undefined" &&
    typeof window.__HAOAGENT_ON_NOTIFICATION_CLICK__ === "function"
  ) {
    return window.__HAOAGENT_ON_NOTIFICATION_CLICK__((data) => {
      if (data?.channelId) cb(data.channelId, data.approvalId);
    });
  }
  return () => {};
}
