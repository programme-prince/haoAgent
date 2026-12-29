import { describe, expect, it, vi } from "vitest";
import {
  buildStandardBrowserUserAgent,
  handleGuestWindowOpen,
  isAllowedBrowserExternalUrl,
  isAllowedWebviewAttachUrl,
  matchWebviewShortcut,
  resolveExternalTarget,
  sanitizeWebviewPartition,
  stripElectronFromClientHints,
} from "./browser-bridge.js";

describe("browser-bridge security helpers", () => {
  it("validates external browser URLs strictly", () => {
    expect(isAllowedBrowserExternalUrl("https://example.com")).toBe(true);
    expect(isAllowedBrowserExternalUrl("http://127.0.0.1:5173")).toBe(true);
    expect(isAllowedBrowserExternalUrl("file:///D:/Desktop/report.html")).toBe(true);
    expect(isAllowedBrowserExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedBrowserExternalUrl("cmd://calc")).toBe(false);
    expect(isAllowedBrowserExternalUrl("")).toBe(false);
  });

  it("sanitizes webview session partitions to the haoagent namespace", () => {
    expect(sanitizeWebviewPartition("persist:haoagent-browser-default")).toBe("persist:haoagent-browser-default");
    expect(sanitizeWebviewPartition("persist:haoagent-browser-work")).toBe("persist:haoagent-browser-work");
    expect(sanitizeWebviewPartition("haoagent-browser-isolated")).toBe("haoagent-browser-isolated");
    expect(sanitizeWebviewPartition("persist:other-app")).toBe("persist:haoagent-browser-default");
    expect(sanitizeWebviewPartition(undefined)).toBe("persist:haoagent-browser-default");
  });

  it("blocks unsafe protocols on webview attach", () => {
    expect(isAllowedWebviewAttachUrl("about:blank")).toBe(true);
    expect(isAllowedWebviewAttachUrl("http://127.0.0.1:18790/api/v1/channels/c1/preview/workspace/a.html")).toBe(true);
    expect(isAllowedWebviewAttachUrl("file:///D:/test.html")).toBe(true);
    expect(isAllowedWebviewAttachUrl("javascript:void(0)")).toBe(false);
    expect(isAllowedWebviewAttachUrl("data:text/html,<h1>x</h1>")).toBe(false);
  });

  it("decodes percent-encoded local file URLs to OS paths for shell.openPath", () => {
    const encoded = "file:///D:/Desktop/DSH/%E6%B5%99%E6%B1%9F%E5%A4%96%E4%BC%81.html";
    const resolved = resolveExternalTarget(encoded);
    expect(resolved?.kind).toBe("file");
    if (resolved?.kind === "file") {
      expect(resolved.filePath).toContain("浙江外企.html");
      expect(resolved.filePath).not.toContain("%E6");
    }
    expect(resolveExternalTarget("https://example.com/a")).toEqual({
      kind: "url",
      url: "https://example.com/a",
    });
    expect(resolveExternalTarget("javascript:alert(1)")).toBeNull();
  });

  it("matches browser-chrome shortcuts on keyDown while ignoring normal typing", () => {
    expect(matchWebviewShortcut({ type: "keyDown", key: "f", control: true })).toBe("find");
    expect(matchWebviewShortcut({ type: "keyDown", key: "F", meta: true })).toBe("find");
    expect(matchWebviewShortcut({ type: "keyDown", key: "r", control: true, shift: true })).toBe("hard-reload");
    expect(matchWebviewShortcut({ type: "keyDown", key: "c", alt: true })).toBe("toggle-grab");
    expect(matchWebviewShortcut({ type: "keyDown", key: "+", control: true })).toBe("zoom-in");
    expect(matchWebviewShortcut({ type: "keyDown", key: "-", control: true })).toBe("zoom-out");
    expect(matchWebviewShortcut({ type: "keyDown", key: "0", control: true })).toBe("zoom-reset");
    expect(matchWebviewShortcut({ type: "keyUp", key: "f", control: true })).toBeNull();
    expect(matchWebviewShortcut({ type: "keyDown", key: "c", control: true })).toBeNull();
    expect(matchWebviewShortcut({ type: "keyDown", key: "a" })).toBeNull();
  });

  it("strips app and Electron tokens from webview User-Agent while keeping Chromium version", () => {
    const raw =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) haoAgent/0.1.0 Chrome/138.0.7204.0 Electron/42.11.18 Safari/537.36";
    const clean = buildStandardBrowserUserAgent(raw);
    expect(clean).toBe(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.7204.0 Safari/537.36"
    );
    expect(clean).not.toContain("Electron");
    expect(clean).not.toContain("haoAgent");
  });

  it("strips Electron brand from Sec-CH-UA client hint headers while keeping Chromium", () => {
    const raw = '"Not?A_Brand";v="8", "Chromium";v="138", "Electron";v="42"';
    const cleaned = stripElectronFromClientHints(raw);
    expect(cleaned).toBe('"Not?A_Brand";v="8", "Chromium";v="138"');
    expect(cleaned).not.toContain("Electron");
    expect(stripElectronFromClientHints('"Electron";v="42"')).toBe("");
  });

  it("routes allowed guest window-open requests to in-app tabs while always denying native popups", () => {
    const send = vi.fn();
    const loadURL = vi.fn(async () => {});
    const host = { isDestroyed: () => false, send };

    expect(
      handleGuestWindowOpen({ id: 42, hostWebContents: host, loadURL }, "https://example.com/a", "foreground-tab")
    ).toEqual({ action: "deny" });
    expect(send).toHaveBeenLastCalledWith("haoagent:browser-new-tab", {
      guestId: 42,
      url: "https://example.com/a",
    });

    expect(
      handleGuestWindowOpen({ id: 42, hostWebContents: host, loadURL }, "http://127.0.0.1:5173/", "background-tab")
    ).toEqual({ action: "deny" });
    expect(send).toHaveBeenLastCalledWith("haoagent:browser-new-tab", {
      guestId: 42,
      url: "http://127.0.0.1:5173/",
      background: true,
    });

    expect(
      handleGuestWindowOpen(
        { id: 42, getURL: () => "https://www.bing.com/search?q=haoagent", hostWebContents: host, loadURL },
        "  https://example.com/trimmed  ",
        "foreground-tab"
      )
    ).toEqual({ action: "deny" });
    expect(send).toHaveBeenLastCalledWith("haoagent:browser-new-tab", {
      guestId: 42,
      url: "https://example.com/trimmed",
    });

    expect(
      handleGuestWindowOpen(
        { id: 42, getURL: () => "file:///D:/index.html", hostWebContents: host, loadURL },
        "file:///D:/report.html",
        "new-window"
      )
    ).toEqual({ action: "deny" });
    expect(send).toHaveBeenLastCalledWith("haoagent:browser-new-tab", {
      guestId: 42,
      url: "file:///D:/report.html",
    });
    expect(loadURL).not.toHaveBeenCalled();
  });

  it("blocks cross-scheme file: and remote UNC file: window-open requests from web guests", () => {
    const send = vi.fn();
    const loadURL = vi.fn(async () => {});
    const host = { isDestroyed: () => false, send };

    // https/http or unknown opener must not open local file: URLs (neither via IPC nor fallback loadURL)
    expect(
      handleGuestWindowOpen(
        { id: 10, getURL: () => "https://evil.example/", hostWebContents: host, loadURL },
        "file:///C:/Windows/win.ini",
        "foreground-tab"
      )
    ).toEqual({ action: "deny" });
    expect(
      handleGuestWindowOpen(
        { id: 10, getURL: () => "http://127.0.0.1:8080/", hostWebContents: null, loadURL },
        "file:///D:/secret.html"
      )
    ).toEqual({ action: "deny" });
    expect(
      handleGuestWindowOpen(
        { id: 10, hostWebContents: host, loadURL },
        "file:///D:/report.html",
        "new-window"
      )
    ).toEqual({ action: "deny" });
    // Even from a file: opener, remote UNC/SMB hosts must be rejected
    expect(
      handleGuestWindowOpen(
        { id: 10, getURL: () => "file:///D:/index.html", hostWebContents: host, loadURL },
        "file://attacker.example/share/x.html",
        "foreground-tab"
      )
    ).toEqual({ action: "deny" });
    expect(send).not.toHaveBeenCalled();
    expect(loadURL).not.toHaveBeenCalled();
  });

  it("falls back to same-webview loadURL if hostWebContents is missing or destroyed", () => {
    const send = vi.fn();
    const loadURL = vi.fn(async () => {});
    expect(
      handleGuestWindowOpen({ id: 7, hostWebContents: null, loadURL }, "https://example.com/fallback")
    ).toEqual({ action: "deny" });
    expect(loadURL).toHaveBeenCalledWith("https://example.com/fallback");

    loadURL.mockClear();
    expect(
      handleGuestWindowOpen(
        { id: 7, hostWebContents: { isDestroyed: () => true, send }, loadURL },
        "https://example.com/destroyed"
      )
    ).toEqual({ action: "deny" });
    expect(send).not.toHaveBeenCalled();
    expect(loadURL).toHaveBeenCalledWith("https://example.com/destroyed");
  });

  it("blocks disallowed URLs in guest window-open requests without sending IPC or navigating", () => {
    const send = vi.fn();
    const loadURL = vi.fn(async () => {});
    const host = { isDestroyed: () => false, send };
    for (const bad of ["javascript:alert(1)", "data:text/html,<h1>x</h1>", "vbscript:msgbox(1)", "blob:https://example.com/123", "cmd://calc", "about:blank", ""]) {
      expect(handleGuestWindowOpen({ id: 9, hostWebContents: host, loadURL }, bad, "foreground-tab")).toEqual({
        action: "deny",
      });
    }
    expect(send).not.toHaveBeenCalled();
    expect(loadURL).not.toHaveBeenCalled();
  });
});
