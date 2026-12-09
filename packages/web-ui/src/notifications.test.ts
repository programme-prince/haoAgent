import { describe, expect, it } from "vitest";
import { cloneDefaultNotificationPreferences, type NotificationRecord } from "@haoagent/shared";
import {
  applyNotificationEvent,
  pendingActionable,
  shouldShowSystemNotification,
  unreadByChannel,
  unreadCount,
} from "./notifications.js";

function makeNotif(overrides: Partial<NotificationRecord> = {}): NotificationRecord {
  return {
    id: "notif_1",
    kind: "turn_completed",
    priority: "normal",
    channelId: "ch_1",
    botId: "bot_1",
    title: "Bot 已完成",
    body: "Hello",
    refId: "msg_1",
    actionable: false,
    meta: { durationMs: 20_000 },
    createdAt: "2026-01-01T00:00:00.000Z",
    readAt: "",
    resolvedAt: "",
    ...overrides,
  };
}

describe("web-ui notifications helpers", () => {
  it("handles created, updated, read_all, and cleared events", () => {
    const n1 = makeNotif({ id: "n1", channelId: "ch_1" });
    const n2 = makeNotif({ id: "n2", channelId: "ch_2", kind: "approval_requested", actionable: true });

    let list = applyNotificationEvent([], { type: "notification.created", notification: n1 });
    list = applyNotificationEvent(list, { type: "notification.created", notification: n2 });
    expect(list.map((n) => n.id)).toEqual(["n2", "n1"]);
    expect(unreadCount(list)).toBe(2);
    expect(unreadByChannel(list)).toEqual({ ch_1: 1, ch_2: 1 });
    expect(pendingActionable(list).map((n) => n.id)).toEqual(["n2"]);

    list = applyNotificationEvent(list, {
      type: "notification.read_all",
      channelId: "ch_1",
      readAt: "2026-01-01T00:01:00.000Z",
    });
    expect(unreadCount(list)).toBe(1);
    expect(unreadByChannel(list)).toEqual({ ch_2: 1 });

    // Clear removes read non-actionable (n1), keeps unread actionable (n2)
    list = applyNotificationEvent(list, { type: "notification.cleared" });
    expect(list.map((n) => n.id)).toEqual(["n2"]);

    const resolvedN2 = { ...n2, actionable: false, resolvedAt: "2026-01-01T00:02:00.000Z", readAt: "2026-01-01T00:02:00.000Z" };
    list = applyNotificationEvent(list, { type: "notification.updated", notification: resolvedN2 });
    expect(pendingActionable(list)).toEqual([]);
    expect(unreadCount(list)).toBe(0);
  });

  it("gates system notifications based on preferences, focus, mute, and duration", () => {
    const prefs = cloneDefaultNotificationPreferences();

    const longTurn = makeNotif({ kind: "turn_completed", meta: { durationMs: 15_000 } });
    const shortTurn = makeNotif({ kind: "turn_completed", meta: { durationMs: 3_000 } });
    const approval = makeNotif({ kind: "approval_requested", actionable: true, channelId: "ch_muted" });

    // Same active focused channel -> false
    expect(shouldShowSystemNotification(longTurn, prefs, { windowFocused: true, activeChannelId: "ch_1" })).toBe(false);

    // Different channel or unfocused -> true for longTurn, false for shortTurn
    expect(shouldShowSystemNotification(longTurn, prefs, { windowFocused: true, activeChannelId: "ch_other" })).toBe(true);
    expect(shouldShowSystemNotification(longTurn, prefs, { windowFocused: false, activeChannelId: "ch_1" })).toBe(true);
    expect(shouldShowSystemNotification(shortTurn, prefs, { windowFocused: false, activeChannelId: "ch_1" })).toBe(false);

    // Muted channel suppresses non-actionable, allows actionable
    const mutedPrefs = { ...prefs, mutedChannelIds: ["ch_muted"] };
    expect(
      shouldShowSystemNotification(makeNotif({ channelId: "ch_muted" }), mutedPrefs, {
        windowFocused: false,
        activeChannelId: "ch_1",
      })
    ).toBe(false);
    expect(
      shouldShowSystemNotification(approval, mutedPrefs, {
        windowFocused: false,
        activeChannelId: "ch_1",
      })
    ).toBe(true);

    // Master switch off -> false
    expect(
      shouldShowSystemNotification(approval, { ...prefs, systemEnabled: false }, {
        windowFocused: false,
        activeChannelId: "ch_1",
      })
    ).toBe(false);
  });
});
