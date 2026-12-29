import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "i18next";
import { afterEach, describe, expect, it } from "vitest";
import type { ImGatewayPreferences } from "@haoagent/shared";
import zhSettings from "../locales/zh-CN/settings.json";
import enSettings from "../locales/en-US/settings.json";
import { ImPlatformLogo } from "./ImPlatformLogo.js";
import { IntegrationsSettings } from "./IntegrationsSettings.js";
import { FeishuChatDiscovery } from "./FeishuChatDiscovery.js";

const basePreferences: ImGatewayPreferences = {
  telegram: { enabled: true, hasBotToken: true },
  feishuApps: [
    { id: "feishu_default", name: "Legacy Bot", enabled: true, appId: "cli_legacy", hasAppSecret: true },
    { id: "fapp_new", enabled: false, appId: "cli_new", hasAppSecret: false },
  ],
  notifyOnBotReply: true,
  notifyOnDispatch: true,
  notifyOnApproval: false,
};

afterEach(async () => {
  if (i18n.language !== "zh-CN") {
    await i18n.changeLanguage("zh-CN");
  }
});

describe("ImPlatformLogo", () => {
  it("renders offline inline SVGs for telegram and feishu without external images", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        "div",
        null,
        React.createElement(ImPlatformLogo, { platform: "telegram", size: 40 }),
        React.createElement(ImPlatformLogo, { platform: "feishu", size: 40 })
      )
    );
    expect(html).toContain('data-platform="telegram"');
    expect(html).toContain('data-platform="feishu"');
    expect(html.match(/<svg\b/g)?.length).toBe(2);
    expect(html).not.toContain("<img");
    expect(html).not.toMatch(/\b(?:src|xlink:href)\s*=/);
  });

  it("generates unique gradient ids when multiple logos render together", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        "div",
        null,
        React.createElement(ImPlatformLogo, { platform: "telegram", size: 36 }),
        React.createElement(ImPlatformLogo, { platform: "telegram", size: 44 })
      )
    );
    const ids = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids.length).toBeGreaterThanOrEqual(2);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("IntegrationsSettings overview", () => {
  it("renders clickable platform cards with logos, summaries, and global notifications", () => {
    const html = renderToStaticMarkup(
      React.createElement(IntegrationsSettings, {
        preferences: basePreferences,
        bots: [],
        channels: [],
        onSave: async () => {},
        onToast: () => {},
      })
    );
    expect(html).toContain("im-platform-grid");
    expect(html).toContain('<button type="button" class="im-platform-card" data-platform="telegram"');
    expect(html).toContain('<button type="button" class="im-platform-card" data-platform="feishu"');
    expect(html).toContain("im-platform-logo--telegram");
    expect(html).toContain("im-platform-logo--feishu");
    expect(html).toContain(zhSettings.integrations.telegramTokenConfigured);
    expect(html).toContain("已配置 2 个应用 · 0 个运行中");
    expect(html).toContain(zhSettings.integrations.notifyOnBotReply);
    expect(html).toContain(zhSettings.integrations.notifyOnDispatch);
    expect(html).toContain(zhSettings.integrations.notifyOnApproval);
    expect(html).toContain(zhSettings.integrations.saveAndReconnect);
    // Detail form inputs should not clutter the overview.
    expect(html).not.toContain('value="cli_legacy"');
    expect(html).not.toContain('value="Legacy Bot"');
  });

  it("renders English overview labels cleanly when switched to en-US", async () => {
    await i18n.changeLanguage("en-US");
    const html = renderToStaticMarkup(
      React.createElement(IntegrationsSettings, {
        preferences: basePreferences,
        bots: [],
        channels: [],
        onSave: async () => {},
        onToast: () => {},
      })
    );
    expect(html).toContain(enSettings.integrations.telegramTokenConfigured);
    expect(html).toContain("2 configured · 0 running");
    expect(html).toContain(enSettings.integrations.configure);
    const saveLabel = renderToStaticMarkup(React.createElement(React.Fragment, null, enSettings.integrations.saveAndReconnect));
    expect(html).toContain(`>${saveLabel}</button>`);
  });

  it("shows unconfigured summaries when no credentials or Feishu apps exist", () => {
    const preferences: ImGatewayPreferences = {
      telegram: { enabled: false, hasBotToken: false },
      feishuApps: [],
      notifyOnBotReply: true,
      notifyOnDispatch: true,
      notifyOnApproval: true,
    };
    const html = renderToStaticMarkup(
      React.createElement(IntegrationsSettings, {
        preferences,
        bots: [],
        channels: [],
        onSave: async () => {},
        onToast: () => {},
      })
    );
    expect(html).toContain(zhSettings.integrations.telegramTokenNotConfigured);
    expect(html).toContain(zhSettings.integrations.feishuNotConfigured);
    expect(html).not.toContain("cli_");
  });
});

describe("IntegrationsSettings detail views", () => {
  it("renders Telegram detail view with back button, logo, masked token, and scoped mapping form", () => {
    const html = renderToStaticMarkup(
      React.createElement(IntegrationsSettings, {
        preferences: basePreferences,
        bots: [{ id: "b1", name: "Helper" } as never],
        channels: [{ id: "c1", name: "General", archived: false } as never],
        onSave: async () => {},
        onToast: () => {},
        initialPlatform: "telegram",
      })
    );
    expect(html).toContain("bot-detail-back-btn");
    expect(html).toContain("im-platform-logo--telegram");
    expect(html).toContain('type="password"');
    expect(html).toContain('autoComplete="new-password"');
    expect(html).toContain(zhSettings.integrations.tokenConfiguredPlaceholder);
    expect(html).toContain(zhSettings.integrations.clearSecret);
    expect(html).toContain(zhSettings.integrations.telegramMappingsDesc);
    expect(html).toContain(zhSettings.integrations.saveAndReconnect);
    expect(html).not.toContain("botToken");
    // Feishu discovery controls should stay inside Feishu detail only.
    expect(html).not.toContain(zhSettings.integrations.feishuDiscoverTitle);
    expect(html).not.toContain('value="cli_legacy"');
  });

  it("renders all saved Feishu apps (legacy + new) with masked secret state in Feishu detail view", () => {
    const html = renderToStaticMarkup(
      React.createElement(IntegrationsSettings, {
        preferences: basePreferences,
        bots: [],
        channels: [],
        onSave: async () => {},
        onToast: () => {},
        initialPlatform: "feishu",
      })
    );
    expect(html).toContain("bot-detail-back-btn");
    expect(html).toContain("im-platform-logo--feishu");
    expect(html).toContain('value="Legacy Bot"');
    expect(html).toContain('value="cli_legacy"');
    expect(html).toContain('value="cli_new"');
    expect(html).toContain('autoComplete="new-password"');
    expect(html).toContain('autoComplete="off"');
    expect(html).toContain(zhSettings.integrations.feishuMappingsDesc);
    expect(html).toContain(zhSettings.integrations.feishuDiscoverTitle);
    expect(html).toContain(zhSettings.integrations.saveAndReconnect);
    // Masked preferences never carry a plaintext secret into the DOM.
    expect(html).not.toContain("appSecret");
  });

  it("renders the empty state without crashing when no Feishu apps are configured", () => {
    const preferences: ImGatewayPreferences = {
      telegram: { enabled: false },
      feishuApps: [],
      notifyOnBotReply: true,
      notifyOnDispatch: true,
      notifyOnApproval: true,
    };
    const html = renderToStaticMarkup(
      React.createElement(IntegrationsSettings, {
        preferences,
        bots: [],
        channels: [],
        onSave: async () => {},
        onToast: () => {},
        initialPlatform: "feishu",
      })
    );
    expect(html).toContain("status-pill");
    expect(html).toContain(zhSettings.integrations.feishuAppsEmpty);
    expect(html).not.toContain("cli_");
  });
});

describe("Integrations i18n parity", () => {
  it("keeps zh-CN and en-US integrations keys in sync", () => {
    const zhKeys = Object.keys(zhSettings.integrations).sort();
    const enKeys = Object.keys(enSettings.integrations).sort();
    expect(enKeys).toEqual(zhKeys);
  });

  it.each([
    ["zh-CN", zhSettings.integrations],
    ["en-US", enSettings.integrations],
  ] as const)("renders the three discovery steps and prerequisites in %s", async (language, locale) => {
    await i18n.changeLanguage(language);
    const html = renderToStaticMarkup(
      React.createElement(FeishuChatDiscovery, {
        accountId: "fapp_a",
        accountOptions: [{ value: "fapp_a", label: "App A" }],
        running: true,
        saving: false,
        externalId: "",
        onAccountChange: () => {},
        onChatSelect: () => {},
      })
    );
    expect(html.match(/<li>/g)).toHaveLength(3);
    expect(html.replaceAll("&amp;", "&")).toContain(locale.feishuGuideConnect.replace("{{save}}", locale.saveAndReconnect));
    expect(html).toContain(locale.feishuGuideSendMessage);
    expect(html).toContain(locale.feishuGuideAddMapping.replace("{{add}}", locale.addMapping));
    expect(html).toContain(locale.feishuGuidePrerequisites.replace("{{event}}", "im.message.receive_v1"));
    expect(html).toContain(locale.feishuWaiting);
    expect(html).toContain(locale.feishuStopWaiting);
    expect(locale.feishuWaitStopped.trim()).not.toBe("");
    expect(locale.feishuWaitTimedOut.trim()).not.toBe("");
  });
});
