import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ImGatewayPreferences } from "@haoagent/shared";
import { IntegrationsSettings } from "./IntegrationsSettings.js";

describe("IntegrationsSettings multi-app Feishu", () => {
  it("renders all saved Feishu apps (legacy + new) with masked secret state", () => {
    const preferences: ImGatewayPreferences = {
      telegram: { enabled: false },
      feishuApps: [
        { id: "feishu_default", name: "Legacy Bot", enabled: true, appId: "cli_legacy", hasAppSecret: true },
        { id: "fapp_new", enabled: false, appId: "cli_new", hasAppSecret: false },
      ],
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
    expect(html).toContain('value="Legacy Bot"');
    expect(html).toContain('value="cli_legacy"');
    expect(html).toContain('value="cli_new"');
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
      })
    );
    expect(html).toContain("status-pill");
    expect(html).not.toContain("cli_");
  });
});
