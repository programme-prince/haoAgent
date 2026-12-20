import { describe, expect, it } from "vitest";
import {
  buildStandardBrowserUserAgent,
  isAllowedBrowserExternalUrl,
  isAllowedWebviewAttachUrl,
  matchWebviewShortcut,
  resolveExternalTarget,
  sanitizeWebviewPartition,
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
});
