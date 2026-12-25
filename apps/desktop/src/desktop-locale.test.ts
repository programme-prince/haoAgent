import { describe, expect, it } from "vitest";
import { dt, getActiveDesktopLocale, setActiveDesktopLocale } from "./desktop-locale.js";

describe("desktop-locale", () => {
  it("switches active locale and interpolates parameters", () => {
    const prev = getActiveDesktopLocale();
    try {
      setActiveDesktopLocale("en-US");
      expect(dt("en-US", "badge.unreadCount", { count: 3 })).toBe("3 unread notification(s)");
      expect(dt("en-US", "dialog.exit.terminalsRunning", { count: 2 })).toBe("2 terminal(s) are still running");
      setActiveDesktopLocale("zh-CN");
      expect(dt("zh-CN", "badge.unreadCount", { count: 3 })).toBe("3 条未读通知");
    } finally {
      setActiveDesktopLocale(prev);
    }
  });
});
