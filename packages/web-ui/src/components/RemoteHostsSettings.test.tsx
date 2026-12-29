import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { RemoteHostSummary } from "@haoagent/shared";
import { RemoteHostsSettings } from "./RemoteHostsSettings.js";

const host: RemoteHostSummary = {
  id: "rh_0123456789ab", kind: "ssh", label: "实验主机", host: "2001:db8::1", port: 2222, username: "tester",
  authMethod: "key", identityFile: "/home/test/.ssh/identity", state: "disconnected",
  source: "manual", systemSshConnectionReuse: true, rememberPassphrase: false,
  createdAt: "2026-12-22T00:00:00Z", updatedAt: "2026-12-22T00:00:00Z",
};

function render(remoteHosts: RemoteHostSummary[], ready = true) {
  return renderToStaticMarkup(<RemoteHostsSettings remoteHosts={remoteHosts}
    ready={ready} error={ready ? undefined : "认证通道已断开"}
    onRetry={() => {}} onRemoteHostsChange={async () => {}} onOpenTerminal={() => {}} />);
}

describe("RemoteHostsSettings", () => {
  it("hides cached hosts and actions when desktop control is unavailable", () => {
    const html = render([host], false);
    expect(html).toContain("认证通道已断开");
    expect(html).toContain("重试");
    expect(html).not.toContain(host.label);
    expect(html).not.toContain("添加主机");
    expect(html).not.toContain("从 SSH 配置导入");
  });

  it("offers one primary add action and config import with or without hosts", () => {
    expect(render([])).toContain("还没有远程主机");
    for (const html of [render([]), render([host])]) {
      expect(html.match(/class="btn primary"/g)).toHaveLength(1);
      expect(html).toContain("添加主机");
      expect(html).toContain("~/.ssh/config");
    }
  });

  it.each([
    ["key", "密钥"], ["agent", "SSH Agent"], ["password", "密码"], ["keyboard-interactive", "交互认证"],
  ] as const)("shows %s and an unambiguous IPv6 endpoint without private key details", (authMethod, label) => {
    const html = render([{ ...host, authMethod }]);
    expect(html).toContain(label);
    expect(html).toContain("tester@[2001:db8::1]:2222");
    expect(html).not.toContain(host.identityFile);
    expect(html).not.toContain("打开终端");
  });

  it("exposes terminal launch and disconnect only after a connection is established", () => {
    const html = render([{ ...host, state: "connected" }]);
    expect(html).toContain("已连接");
    expect(html).toContain("打开终端");
    expect(html).toContain("断开");
    expect(html).not.toContain("取消连接");
  });

  it.each(["connecting", "reconnecting"] as const)("can cancel while %s", state => {
    const html = render([{ ...host, state }]);
    expect(html).toContain("取消连接");
    expect(html).not.toContain("打开终端");
  });

  it("keeps failed connections retryable and escapes remote error text", () => {
    const html = render([{ ...host, state: "auth-failed", error: "拒绝 <test>" }]);
    expect(html).toContain("认证失败");
    expect(html).toContain("拒绝 &lt;test&gt;");
    expect(html).toContain(">连接</button>");
    expect(html).not.toContain("打开终端");
  });
});
