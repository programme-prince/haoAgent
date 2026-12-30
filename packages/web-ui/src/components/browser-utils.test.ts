import { describe, expect, it } from "vitest";
import {
  GRAB_CANCEL_TOKEN,
  GRAB_CONSOLE_PREFIX,
  formatDisplayUrl,
  formatGrabbedElementMarkdown,
  isHtmlFileName,
  normalizeBrowserUrl,
  parseGrabConsoleMessage,
  resolveAutoOpenTabForOp,
  stepZoomFactor,
} from "./browser-utils.js";

describe("browser-utils", () => {
  it("detects html/htm filenames case-insensitively", () => {
    expect(isHtmlFileName("index.html")).toBe(true);
    expect(isHtmlFileName("REPORT.HTM")).toBe(true);
    expect(isHtmlFileName("浙江外企求职数据库_单文件.html")).toBe(true);
    expect(isHtmlFileName("app.tsx")).toBe(false);
    expect(isHtmlFileName("logo.glb")).toBe(false);
  });

  it("normalizes user-typed browser URLs and rejects unsafe schemes", () => {
    expect(normalizeBrowserUrl("localhost:3000/dashboard")).toBe("http://localhost:3000/dashboard");
    expect(normalizeBrowserUrl("127.0.0.1:5173")).toBe("http://127.0.0.1:5173/");
    expect(normalizeBrowserUrl("example.com/docs")).toBe("https://example.com/docs");
    expect(normalizeBrowserUrl("https://github.com/stablyai/orca")).toBe("https://github.com/stablyai/orca");
    expect(normalizeBrowserUrl("D:\\Desktop\\test\\index.html")).toBe("file:///D:/Desktop/test/index.html");
    expect(normalizeBrowserUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeBrowserUrl("data:text/html,<h1>hi</h1>")).toBeNull();
    expect(normalizeBrowserUrl("   ")).toBeNull();
  });

  it("formats local HTML preview URLs as readable decoded file URLs", () => {
    const previewUrl =
      "http://127.0.0.1:18790/api/v1/channels/ch_1/preview/workspace/%E6%B5%99%E6%B1%9F.html";
    const localFileUrl = "file:///D:/Desktop/DSH/%E6%B5%99%E6%B1%9F.html";
    expect(formatDisplayUrl(previewUrl, { localFileUrl, previewUrl })).toBe(
      "file:///D:/Desktop/DSH/浙江.html"
    );
    expect(formatDisplayUrl("https://example.com/a", { localFileUrl, previewUrl })).toBe(
      "https://example.com/a"
    );
  });

  it("steps zoom factors cleanly within bounds", () => {
    expect(stepZoomFactor(1, "in")).toBe(1.1);
    expect(stepZoomFactor(1, "out")).toBe(0.9);
    expect(stepZoomFactor(3, "in")).toBe(3);
    expect(stepZoomFactor(0.5, "out")).toBe(0.5);
  });

  it("parses grabber console payloads and formats markdown for chat", () => {
    expect(parseGrabConsoleMessage(GRAB_CANCEL_TOKEN)).toEqual({ kind: "cancel" });
    expect(parseGrabConsoleMessage("normal console log")).toBeNull();

    const payload = {
      tag: "section",
      id: "hero",
      classes: ["card", "highlight"],
      selector: "#hero",
      text: "全国外企求职候选库",
      outerHTML: '<section id="hero" class="card highlight"><h1>全国外企求职候选库</h1></section>',
      rect: { x: 24, y: 80, width: 640, height: 180 },
      styles: { fontSize: "16px", color: "rgb(20, 38, 43)", display: "block" },
      pageUrl: "file:///D:/test.html",
    };
    const parsed = parseGrabConsoleMessage(`${GRAB_CONSOLE_PREFIX}${JSON.stringify(payload)}`);
    expect(parsed).toEqual({ kind: "grab", element: payload });

    const md = formatGrabbedElementMarkdown(payload, {
      sourcePath: "zhejiang-foreign-companies/report.html",
      note: "把标题字号加大",
    });
    expect(md).toContain("把标题字号加大");
    expect(md).toContain("`zhejiang-foreign-companies/report.html`");
    expect(md).toContain("`#hero`");
    expect(md).toContain("`640×180px`");
    expect(md).toContain("```html");
  });

  it("auto-opens a tab for top-level navigate or batch starting with goto navigate", () => {
    expect(resolveAutoOpenTabForOp({ action: "navigate", url: "https://example.com" })).toEqual({
      shouldAutoOpen: true,
      url: "https://example.com",
      skipOpExecution: true,
    });
    expect(resolveAutoOpenTabForOp({ action: "navigate", navAction: "reload" })).toEqual({
      shouldAutoOpen: false,
      url: "",
      skipOpExecution: false,
    });
    expect(
      resolveAutoOpenTabForOp({
        action: "batch",
        steps: [{ op: "navigate", url: "https://www.bing.com" }, { op: "snapshot" }],
      })
    ).toEqual({
      shouldAutoOpen: true,
      url: "https://www.bing.com",
      skipOpExecution: false,
    });
    expect(
      resolveAutoOpenTabForOp({
        action: "batch",
        steps: [{ op: "navigate", navAction: "back" }],
      })
    ).toEqual({
      shouldAutoOpen: false,
      url: "",
      skipOpExecution: false,
    });
    expect(
      resolveAutoOpenTabForOp({
        action: "batch",
        steps: [{ op: "snapshot" }],
      })
    ).toEqual({
      shouldAutoOpen: false,
      url: "",
      skipOpExecution: false,
    });
  });
});
