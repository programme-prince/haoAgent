import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "i18next";
import { afterEach, describe, expect, it } from "vitest";
import type { ListeningPortsResponse } from "@haoagent/shared";
import {
  PortsPopoverContent,
  PortsStatusBar,
  buildPortUrl,
  formatPortBindAddress,
  groupListeningPorts,
} from "./PortsStatusBar.js";

const SAMPLE_RESPONSE: ListeningPortsResponse = {
  scannedAt: "2027-01-01T00:00:00.000Z",
  counts: { workspace: 3, external: 2 },
  ports: [
    {
      port: 18790,
      pid: 38800,
      processName: "electron.exe",
      address: "127.0.0.1",
      family: "ipv4",
      workspaceId: "project:main",
      workspacePath: "D:\\haoAgent",
      workspaceName: "haoAgent",
      external: false,
    },
    {
      port: 45735,
      pid: 38800,
      processName: "electron.exe",
      address: "127.0.0.1",
      family: "ipv4",
      workspaceId: "project:main",
      workspacePath: "D:\\haoAgent",
      workspaceName: "haoAgent",
      external: false,
    },
    {
      port: 29197,
      pid: 45508,
      processName: "agy.exe",
      address: "127.0.0.1",
      family: "ipv4",
      workspaceId: "worktree:wt-1",
      workspacePath: "D:\\haoAgent\\.haoagent\\worktrees\\haohao-ports-panel",
      workspaceName: "haohao-ports-panel",
      external: false,
    },
    {
      port: 135,
      pid: 1768,
      processName: "svchost.exe",
      address: "0.0.0.0",
      family: "ipv4",
      external: true,
    },
    {
      port: 139,
      pid: 4,
      processName: "System",
      address: "0.0.0.0",
      family: "ipv4",
      external: true,
    },
  ],
};

afterEach(async () => {
  await i18n.changeLanguage("zh-CN");
});

describe("PortsStatusBar helpers", () => {
  it("formats bind addresses and browser URLs for IPv4, IPv6, and wildcards", () => {
    expect(formatPortBindAddress({ address: "127.0.0.1", port: 18790, family: "ipv4" })).toBe("127.0.0.1:18790");
    expect(formatPortBindAddress({ address: "::1", port: 5173, family: "ipv6" })).toBe("[::1]:5173");
    expect(buildPortUrl({ address: "0.0.0.0", port: 3000, family: "ipv4" })).toBe("http://127.0.0.1:3000");
    expect(buildPortUrl({ address: "::", port: 8080, family: "ipv6" })).toBe("http://127.0.0.1:8080");
    expect(buildPortUrl({ address: "::1", port: 5173, family: "ipv6" })).toBe("http://[::1]:5173");
    expect(buildPortUrl({ address: "127.0.0.53%lo", port: 53, family: "ipv4" })).toBe("http://127.0.0.53:53");
    expect(buildPortUrl({ address: "fe80::1%12", port: 135, family: "ipv6" })).toBe("http://[fe80::1%2512]:135");
  });

  it("groups workspace ports by workspace and preserves all external ports", () => {
    const grouped = groupListeningPorts(SAMPLE_RESPONSE.ports);
    expect(grouped.workspaceGroups.map((g) => [g.name, g.ports.length])).toEqual([
      ["haoAgent", 2],
      ["haohao-ports-panel", 1],
    ]);
    expect(grouped.externalPorts.map((p) => p.port)).toEqual([135, 139]);
  });
});

describe("PortsStatusBar & PortsPopoverContent rendering", () => {
  it("renders trigger count badge in unknown and loaded states", () => {
    const unknownHtml = renderToStaticMarkup(React.createElement(PortsStatusBar));
    expect(unknownHtml).toContain("data-ports-trigger=\"true\"");
    expect(unknownHtml).toContain(">–<");

    const loadedHtml = renderToStaticMarkup(
      React.createElement(PortsStatusBar, { initialData: SAMPLE_RESPONSE })
    );
    expect(loadedHtml).toContain("data-workspace-count=\"3\"");
    expect(loadedHtml).toContain(">3<");
  });

  it("groups workspace ports and keeps external ports collapsed by default (zh-CN)", () => {
    const html = renderToStaticMarkup(
      React.createElement(PortsPopoverContent, {
        data: SAMPLE_RESPONSE,
        loading: false,
        fetchError: null,
        externalExpanded: false,
        copiedKey: null,
        onToggleExternal: () => {},
        onRefresh: () => {},
        onClose: () => {},
        onCopyUrl: () => {},
        onOpenUrl: () => {},
      })
    );
    expect(html).toContain("端口");
    expect(html).toContain("3 个工作区端口 · 2 个外部端口");
    expect(html).toContain("haoAgent");
    expect(html).toContain("haohao-ports-panel");
    expect(html).toContain("18790");
    expect(html).toContain("electron.exe");
    expect(html).toContain("29197");
    expect(html).toContain("外部端口");
    expect(html).toContain("aria-expanded=\"false\"");
    // External rows are hidden while collapsed.
    expect(html).not.toContain("svchost.exe");

    // When expanded in zh-CN, badge uses localized Chinese label.
    const expandedHtml = renderToStaticMarkup(
      React.createElement(PortsPopoverContent, {
        data: SAMPLE_RESPONSE,
        loading: false,
        fetchError: null,
        externalExpanded: true,
        copiedKey: null,
        onToggleExternal: () => {},
        onRefresh: () => {},
        onClose: () => {},
        onCopyUrl: () => {},
        onOpenUrl: () => {},
      })
    );
    expect(expandedHtml).toContain("<span class=\"ports-external-badge\">外部</span>");
  });

  it("shows external ports with external badge when expanded and supports en-US copy", async () => {
    await i18n.changeLanguage("en-US");
    const html = renderToStaticMarkup(
      React.createElement(PortsPopoverContent, {
        data: SAMPLE_RESPONSE,
        loading: false,
        fetchError: null,
        externalExpanded: true,
        copiedKey: null,
        onToggleExternal: () => {},
        onRefresh: () => {},
        onClose: () => {},
        onCopyUrl: () => {},
        onOpenUrl: () => {},
      })
    );
    expect(html).toContain("Ports");
    expect(html).toContain("3 workspace · 2 external");
    expect(html).toContain("External ports");
    expect(html).toContain("aria-expanded=\"true\"");
    expect(html).toContain("svchost.exe");
    expect(html).toContain("System");
    expect(html).toContain("ports-external-badge");
    expect(html).toContain("external");
    expect(html).toContain("Copy URL");
    expect(html).toContain("Open in browser");
  });

  it("renders loading, empty, and error states cleanly", () => {
    const loadingHtml = renderToStaticMarkup(
      React.createElement(PortsPopoverContent, {
        data: null,
        loading: true,
        fetchError: null,
        externalExpanded: false,
        copiedKey: null,
        onToggleExternal: () => {},
        onRefresh: () => {},
        onClose: () => {},
        onCopyUrl: () => {},
      })
    );
    expect(loadingHtml).toContain("正在扫描本机监听端口");

    const emptyHtml = renderToStaticMarkup(
      React.createElement(PortsPopoverContent, {
        data: { scannedAt: "2027-01-01T00:00:00.000Z", counts: { workspace: 0, external: 0 }, ports: [] },
        loading: false,
        fetchError: null,
        externalExpanded: false,
        copiedKey: null,
        onToggleExternal: () => {},
        onRefresh: () => {},
        onClose: () => {},
        onCopyUrl: () => {},
      })
    );
    expect(emptyHtml).toContain("未检测到正在监听的 TCP 端口");

    const errorHtml = renderToStaticMarkup(
      React.createElement(PortsPopoverContent, {
        data: {
          scannedAt: "2027-01-01T00:00:00.000Z",
          counts: { workspace: 0, external: 0 },
          ports: [],
          error: "command timed out",
          errorCode: "enumeration_failed",
        },
        loading: false,
        fetchError: null,
        externalExpanded: false,
        copiedKey: null,
        onToggleExternal: () => {},
        onRefresh: () => {},
        onClose: () => {},
        onCopyUrl: () => {},
      })
    );
    expect(errorHtml).toContain("端口枚举失败: command timed out");
  });
});
