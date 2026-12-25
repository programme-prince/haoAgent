import { describe, expect, it } from "vitest";
import { i18n } from "./index.js";
import { localizeNotification } from "./localize-notification.js";

describe("localizeNotification", () => {
  it("renders structured notification codes in both zh-CN and en-US", async () => {
    const record = {
      title: "浩总管 请求审批",
      body: "run command",
      titleCode: "notifications.events.approvalRequested.title",
      params: { botName: "maomao" },
      meta: {},
    };
    const prev = i18n.language;
    try {
      await i18n.changeLanguage("en-US");
      expect(localizeNotification(record).title).toBe("maomao requested approval");
      await i18n.changeLanguage("zh-CN");
      expect(localizeNotification(record).title).toBe("maomao 请求审批");
    } finally {
      await i18n.changeLanguage(prev);
    }
  });

  it("falls back to persisted strings for legacy notifications without codes", () => {
    expect(
      localizeNotification({
        title: "Legacy title",
        body: "Legacy body",
        meta: {},
      })
    ).toEqual({ title: "Legacy title", body: "Legacy body" });
  });
});
