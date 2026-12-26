import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { i18n } from "../i18n/index.js";
import { resolveSyncToGroupToast, SyncToGroupButton } from "./SyncToGroupButton.js";

describe("SyncToGroupButton", () => {
  it("disables sync and shows busy tooltip while session is running", async () => {
    await i18n.changeLanguage("zh-CN");
    const htmlZh = renderToStaticMarkup(
      <SyncToGroupButton sessionBusy syncing={false} onSync={vi.fn()} />
    );
    expect(htmlZh).toContain('disabled=""');
    expect(htmlZh).toContain('title="任务进行中，完成后可同步"');
    expect(htmlZh).toContain("将最新结果同步回群聊");

    await i18n.changeLanguage("en-US");
    const htmlEn = renderToStaticMarkup(
      <SyncToGroupButton sessionBusy syncing={false} onSync={vi.fn()} />
    );
    expect(htmlEn).toContain('disabled=""');
    expect(htmlEn).toContain('title="Task in progress; sync is available after it completes"');
    expect(htmlEn).toContain("Sync latest result back to group");
    await i18n.changeLanguage("zh-CN");
  });

  it("enables button once session is idle and disables while syncing", async () => {
    await i18n.changeLanguage("zh-CN");
    const idleHtml = renderToStaticMarkup(
      <SyncToGroupButton sessionBusy={false} syncing={false} onSync={vi.fn()} />
    );
    expect(idleHtml).not.toContain("disabled=");
    expect(idleHtml).not.toContain("title=");
    expect(idleHtml).toContain("将最新结果同步回群聊");

    const syncingHtml = renderToStaticMarkup(
      <SyncToGroupButton sessionBusy={false} syncing onSync={vi.fn()} />
    );
    expect(syncingHtml).toContain('disabled=""');
    expect(syncingHtml).toContain("同步中…");
  });

  it("formats toast copy for fresh sync, alreadySynced, and masterBusy", async () => {
    await i18n.changeLanguage("zh-CN");
    const tcZh = i18n.getFixedT("zh-CN", "chat");
    expect(resolveSyncToGroupToast({ alreadySynced: false }, "核心群", tcZh)).toBe(
      "已将最新结果同步回群聊「核心群」"
    );
    expect(resolveSyncToGroupToast({ alreadySynced: true }, "核心群", tcZh)).toBe(
      "该结果已同步回群聊「核心群」"
    );
    expect(resolveSyncToGroupToast({ alreadySynced: false, masterBusy: true }, "核心群", tcZh)).toBe(
      "已将最新结果同步回群聊「核心群」（主控 Bot 正忙，未重复唤醒）"
    );

    await i18n.changeLanguage("en-US");
    const tcEn = i18n.getFixedT("en-US", "chat");
    expect(resolveSyncToGroupToast({ alreadySynced: true }, "Core", tcEn)).toBe(
      'This result was already synced back to group "Core"'
    );
    expect(resolveSyncToGroupToast({ alreadySynced: false, masterBusy: true }, "Core", tcEn)).toBe(
      'Synced latest result back to group "Core" (master Bot is busy and was not woken)'
    );
    await i18n.changeLanguage("zh-CN");
  });
});
