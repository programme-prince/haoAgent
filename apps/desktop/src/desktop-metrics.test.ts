import { describe, expect, it } from "vitest";
import { collectDesktopMetrics, sanitizeWebContentsLabel } from "./desktop-metrics.js";

describe("desktop-metrics", () => {
  it("sanitizes browser preview labels without leaking URL queries, paths, or credentials even when title is a URL", () => {
    expect(sanitizeWebContentsLabel("My App Docs", "https://example.com/docs?token=secret", 1)).toBe("My App Docs");
    expect(sanitizeWebContentsLabel("", "https://user:pass@localhost:5173/app?api_key=abc#hash", 2)).toBe("localhost:5173");
    expect(sanitizeWebContentsLabel("about:blank", "about:blank", 3)).toBe("Browser #3");
    expect(sanitizeWebContentsLabel("", "file:///D:/secret/index.html", 4)).toBe("Local preview");
    // Chromium uses the raw URL as title when a page has no <title> element
    expect(
      sanitizeWebContentsLabel(
        "https://user:pass@example.com/callback?token=secret123#frag",
        "https://user:pass@example.com/callback?token=secret123#frag",
        5
      )
    ).toBe("example.com");
    expect(
      sanitizeWebContentsLabel(
        "127.0.0.1:3000/dashboard?api_key=leak",
        "http://127.0.0.1:3000/dashboard?api_key=leak",
        6
      )
    ).toBe("127.0.0.1:3000");
    expect(sanitizeWebContentsLabel("file:///C:/Users/alice/secret.html", "file:///C:/Users/alice/secret.html", 7)).toBe(
      "Local preview"
    );
    expect(sanitizeWebContentsLabel("data:text/html,<script>secret</script>", "", 8)).toBe("Browser #8");
    expect(sanitizeWebContentsLabel("javascript:alert(1)", "", 9)).toBe("Browser #9");
    expect(sanitizeWebContentsLabel("vbscript:msgbox(1)", "", 10)).toBe("Browser #10");
    expect(sanitizeWebContentsLabel("localhost:3000/app?token=leak", "", 11)).toBe("localhost:3000");
    expect(sanitizeWebContentsLabel("App: Settings", "http://localhost:5173", 12)).toBe("App: Settings");
  });

  it("classifies Electron main, app renderers, webview browsers, utility processes, and terminals", async () => {
    const payload = await collectDesktopMetrics({
      mainPid: 1000,
      getAppMetrics: () => [
        { pid: 1000, type: "Browser", memory: { privateBytes: 100_000, workingSetSize: 120_000 } },
        { pid: 1001, type: "Tab", name: "Main Window", cpu: { percentCPUUsage: 2.34 }, memory: { workingSetSize: 200_000 } },
        { pid: 1002, type: "Tab", memory: { workingSetSize: 90_000 } },
        { pid: 1003, type: "GPU", memory: { workingSetSize: 60_000 } },
        { pid: 1004, type: "Utility", memory: { workingSetSize: 20_000 } },
      ],
      getAllWebContents: () => [
        {
          id: 1,
          isDestroyed: () => false,
          getType: () => "window",
          getOSProcessId: () => 1001,
          getTitle: () => "haoAgent",
          getURL: () => "file:///index.html",
        },
        {
          id: 2,
          isDestroyed: () => false,
          getType: () => "webview",
          getOSProcessId: () => 1002,
          getTitle: () => "",
          getURL: () => "http://127.0.0.1:3000/dashboard?token=leak",
        },
        {
          id: 3,
          isDestroyed: () => true,
          getType: () => "webview",
          getOSProcessId: () => 1099,
          getTitle: () => "Destroyed",
          getURL: () => "https://gone.example",
        },
      ],
      listTerminals: async () => [
        { sessionId: "t-1", pid: 2222, cwd: "D:\\repo", shell: "powershell", status: "running" },
      ],
    });

    expect(payload.mainPid).toBe(1000);
    expect(payload.mainMemoryBytes).toBe(100_000 * 1024);
    expect(payload.renderers).toEqual([
      { pid: 1001, memoryBytes: 200_000 * 1024, cpuPercent: 2.3, label: "Main Window" },
    ]);
    expect(payload.browsers).toEqual([
      { label: "127.0.0.1:3000", webContentsId: 2, pid: 1002, memoryBytes: 90_000 * 1024 },
    ]);
    expect(payload.utilityMemoryBytes).toBe((60_000 + 20_000) * 1024);
    expect(payload.utilityPids).toEqual([1003, 1004]);
    expect(payload.terminals).toHaveLength(1);
  });

  it("omits pid on unmeasured webview sharing an app renderer PID to avoid double-counting", async () => {
    const payload = await collectDesktopMetrics({
      getAppMetrics: () => [
        { pid: 2001, type: "Tab", name: "Main Window", memory: { workingSetSize: 200_000 } },
      ],
      getAllWebContents: () => [
        {
          id: 1,
          isDestroyed: () => false,
          getType: () => "window",
          getOSProcessId: () => 2001,
          getTitle: () => "haoAgent",
          getURL: () => "file:///index.html",
        },
        {
          id: 2,
          isDestroyed: () => false,
          getType: () => "webview",
          getOSProcessId: () => 2001,
          getTitle: () => "https://preview.local/cb?token=secret",
          getURL: () => "https://preview.local/cb?token=secret",
        },
      ],
    });
    expect(payload.renderers).toHaveLength(1);
    expect(payload.browsers).toEqual([
      { label: "preview.local", webContentsId: 2, memoryBytes: null },
    ]);
  });

  it("handles failing Electron APIs gracefully without throwing", async () => {
    const payload = await collectDesktopMetrics({
      getAppMetrics: () => {
        throw new Error("boom");
      },
      getAllWebContents: () => {
        throw new Error("boom");
      },
      listTerminals: async () => {
        throw new Error("boom");
      },
    });
    expect(payload.renderers).toEqual([]);
    expect(payload.browsers).toEqual([]);
    expect(payload.terminals).toEqual([]);
  });
});
