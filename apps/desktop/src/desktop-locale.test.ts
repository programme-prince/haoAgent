import { describe, expect, it } from "vitest";
import { DESKTOP_STRINGS, dt, dtCurrent, getActiveDesktopLocale, setActiveDesktopLocale } from "./desktop-locale.js";

describe("desktop-locale", () => {
  it("switches active locale and interpolates parameters", () => {
    const prev = getActiveDesktopLocale();
    try {
      setActiveDesktopLocale("en-US");
      expect(dt("en-US", "badge.unreadCount", { count: 3 })).toBe("3 unread notification(s)");
      expect(dt("en-US", "dialog.exit.terminalsRunning", { count: 2 })).toBe("2 terminal(s) are still running");
      expect(dtCurrent("browser.pickExtensionDirTitle")).toBe("Select unpacked extension directory");
      expect(dtCurrent("browser.loadExtensionFailed")).toBe("Failed to load extension");
      expect(dtCurrent("browser.relaunchAdminWindowsOnly")).toBe("Relaunching as administrator is only supported on Windows");
      expect(dtCurrent("browser.passwordVaultInvalidOrigin")).toBe("Enter a valid http:// or https:// site address");
      expect(dtCurrent("browser.passwordVaultEmptyPassword")).toBe("Password cannot be empty");
      expect(dtCurrent("browser.passwordVaultSaveFailed")).toBe("Failed to save password");
      setActiveDesktopLocale("zh-CN");
      expect(dt("zh-CN", "badge.unreadCount", { count: 3 })).toBe("3 条未读通知");
      expect(dtCurrent("browser.relaunchAdminWindowsOnly")).toBe("仅 Windows 支持以管理员身份重启");
    } finally {
      setActiveDesktopLocale(prev);
    }
  });

  it("keeps zh-CN and en-US keys in parity with no Han leakage in en-US", () => {
    const zhKeys = Object.keys(DESKTOP_STRINGS["zh-CN"]).sort();
    const enKeys = Object.keys(DESKTOP_STRINGS["en-US"]).sort();
    expect(enKeys).toEqual(zhKeys);
    for (const [k, v] of Object.entries(DESKTOP_STRINGS["en-US"])) {
      expect(v.trim().length, `empty en-US key: ${k}`).toBeGreaterThan(0);
      expect(v, `Han leaked in en-US key: ${k}`).not.toMatch(/[\u4e00-\u9fff]/);
    }
  });
});
