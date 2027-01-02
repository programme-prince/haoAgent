import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import i18n from "i18next";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import "../test-setup.js";
import { requiresSshControl } from "../api.js";
import { HubMcpToolsModal } from "./HubMcpToolsModal.js";

describe("HubMcpToolsModal & SettingsPage entry", () => {
  it("renders accessible modal shell with localized title and loading state", async () => {
    await i18n.changeLanguage("zh-CN");
    const zhHtml = renderToStaticMarkup(
      React.createElement(HubMcpToolsModal, { onClose: () => {} })
    );
    expect(zhHtml).toContain('role="dialog"');
    expect(zhHtml).toContain('aria-modal="true"');
    expect(zhHtml).toContain("haoagent-hub 内置工具");
    expect(zhHtml).toContain("正在加载工具清单...");

    await i18n.changeLanguage("en-US");
    const enHtml = renderToStaticMarkup(
      React.createElement(HubMcpToolsModal, { onClose: () => {} })
    );
    expect(enHtml).toContain("haoagent-hub Built-in Tools");
    expect(enHtml).toContain("Loading tool list...");
    await i18n.changeLanguage("zh-CN");
  });

  it("exposes viewTools entry only on the built-in haoagent-hub card in SettingsPage", () => {
    const src = readFileSync(
      resolve(process.cwd(), "src/components/SettingsPage.tsx"),
      "utf8"
    ).replace(/\r\n/g, "\n");
    const matches = src.match(/setShowHubMcpTools\(true\)/g) ?? [];
    expect(matches).toHaveLength(1);
    const builtinBlockStart = src.indexOf('<div className="mcp-row-card builtin">');
    const customBlockStart = src.indexOf("{props.mcpServers.map((srv) => (");
    const viewToolsIdx = src.indexOf('ts("mcp.servers.viewTools")');
    expect(builtinBlockStart).toBeGreaterThan(-1);
    expect(customBlockStart).toBeGreaterThan(builtinBlockStart);
    expect(viewToolsIdx).toBeGreaterThan(builtinBlockStart);
    expect(viewToolsIdx).toBeLessThan(customBlockStart);
  });

  it("does not require SSH control token for read-only hub-mcp tools endpoint", () => {
    expect(requiresSshControl("/api/v1/hub-mcp/tools")).toBe(false);
    expect(requiresSshControl("/api/v1/hub-mcp/tools?locale=en-US")).toBe(false);
  });
});
