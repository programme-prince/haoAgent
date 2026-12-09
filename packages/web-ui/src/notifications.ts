import type {
  NotificationPreferences,
  NotificationRecord,
  WsServerEvent,
} from "@haoagent/shared";

const MAX_CLIENT_NOTIFICATIONS = 300;

export function applyNotificationEvent(
  list: NotificationRecord[],
  ev: WsServerEvent
): NotificationRecord[] {
  switch (ev.type) {
    case "notification.created": {
      const next = [ev.notification, ...list.filter((item) => item.id !== ev.notification.id)];
      return next.slice(0, MAX_CLIENT_NOTIFICATIONS);
    }
    case "notification.updated": {
      const exists = list.some((item) => item.id === ev.notification.id);
      if (!exists) return list;
      return list.map((item) => (item.id === ev.notification.id ? ev.notification : item));
    }
    case "notification.read_all": {
      return list.map((item) => {
        if (item.readAt) return item;
        if (ev.channelId && item.channelId !== ev.channelId) return item;
        return { ...item, readAt: ev.readAt };
      });
    }
    case "notification.cleared": {
      return list.filter((item) => !item.readAt || item.actionable);
    }
    default:
      return list;
  }
}

export function unreadCount(list: NotificationRecord[]): number {
  let count = 0;
  for (const item of list) {
    if (!item.readAt) count += 1;
  }
  return count;
}

export function unreadByChannel(list: NotificationRecord[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of list) {
    if (!item.readAt && item.channelId) {
      counts[item.channelId] = (counts[item.channelId] ?? 0) + 1;
    }
  }
  return counts;
}

export function pendingActionable(list: NotificationRecord[]): NotificationRecord[] {
  return list.filter((item) => item.actionable && !item.resolvedAt);
}

export function shouldShowSystemNotification(
  n: NotificationRecord,
  prefs: NotificationPreferences,
  ctx: { windowFocused: boolean; activeChannelId: string }
): boolean {
  if (!prefs.systemEnabled) return false;
  if (!prefs.kinds[n.kind]?.system) return false;
  if (!n.actionable && n.channelId && prefs.mutedChannelIds.includes(n.channelId)) {
    return false;
  }

  const viewingSameChannel = ctx.windowFocused && Boolean(n.channelId) && n.channelId === ctx.activeChannelId;
  if (viewingSameChannel) return false;
  if (prefs.onlyWhenUnfocused && viewingSameChannel) return false;

  if (n.kind === "turn_completed") {
    const durationMs = typeof n.meta?.durationMs === "number" ? n.meta.durationMs : 0;
    if (durationMs < prefs.completionMinDurationSec * 1000) {
      return false;
    }
  }

  return true;
}
