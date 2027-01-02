import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { expect, it } from "vitest";

function isExecutable(p: string | undefined): p is string {
  if (!p) return false;
  try {
    accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

const configuredChrome = process.env.CHROME_BIN;
const chrome = isExecutable(configuredChrome)
  ? configuredChrome
  : [
      process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
      process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe"),
      "/usr/bin/chromium", "/usr/bin/google-chrome",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ].find(isExecutable);

const launchTimeout = 30_000;

async function closeBrowser(browser: ChildProcess, exited: Promise<unknown>, profile: string) {
  if (browser.exitCode !== null || browser.signalCode !== null) return;
  try {
    const [port, endpoint] = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).trim().split(/\r?\n/);
    const socket = new WebSocket(`ws://127.0.0.1:${port}${endpoint}`);
    await once(socket, "open", { signal: AbortSignal.timeout(2000) });
    socket.send(JSON.stringify({ id: 1, method: "Browser.close" }));
    await Promise.race([exited, delay(2000, undefined, { ref: false })]);
    socket.close();
  } catch {
    // ignore close race
  } finally {
    if (browser.exitCode === null && browser.signalCode === null) browser.kill();
  }
}

interface HoverRect {
  l: number;
  t: number;
  r: number;
  b: number;
  w: number;
  h: number;
}

interface HoverInspection {
  text: string;
  rect: HoverRect;
  buttonRect: HoverRect;
  clippedBy: string[];
  outsideViewport: boolean;
  overlapsButton: boolean;
  overlapsHeader: boolean;
  backgroundColor: string;
  borderTopWidth: string;
}

/**
 * Root cause covered by this regression test:
 * 1) `.file-monaco-editor` previously had `overflow: hidden`, slicing off Monaco find-widget
 *    hover tooltips rendered above the widget (leaving only a thin strip or "(Escape)").
 * 2) Standalone Monaco mounts hovers inside `.monaco-editor` via ContextView(ABSOLUTE) and
 *    defaults to HoverPosition.ABOVE checked against the window edge (not editor edge).
 *    When the Inspector sits to the right of the editor, right-edge labels like
 *    "Close (Escape)" and "Find in Selection (Alt+L)" shrink-to-fit wrapped onto 2 lines
 *    (height ~44px) and expanded downward over the hovered button, causing a ~215ms
 *    mouseleave -> dispose -> mouseover infinite flicker loop.
 */
it("keeps Monaco find-widget button hovers unclipped, single-line, below the bar, and flicker-free", async context => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the Monaco find-widget hover test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }

  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:monaco-find-hover-fixture";
  const built = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [{
      name: "monaco-find-hover-fixture",
      resolveId(id) {
        if (id === entry) return join(root, "monaco-find-hover-fixture.js");
      },
      load(id) {
        if (id !== join(root, "monaco-find-hover-fixture.js").replaceAll("\\", "/") && id !== join(root, "monaco-find-hover-fixture.js")) {
          return;
        }
        return `
          import React from "react";
          import "./src/test-setup.ts";
          import "./src/tokens.css";
          import "./src/styles.css";
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";
          import MonacoCodeEditor from "./src/components/MonacoCodeEditor.tsx";

          const sampleCode = Array.from({ length: 40 }, (_, i) =>
            \`export function sampleFn\${i}(alpha: number, beta: string): string { return alpha + ":" + beta + " match_\${i}"; }\`
          ).join("\\n");

          const host = document.querySelector("#app");
          const shell = document.createElement("div");
          shell.className = "shell";
          shell.style.height = "100vh";
          const topbar = document.createElement("div");
          topbar.className = "topbar";
          topbar.textContent = "Topbar";
          const body = document.createElement("div");
          body.className = "workspace-body";
          const sidebar = document.createElement("div");
          sidebar.style.cssText = "width:260px; flex-shrink:0;";
          const main = document.createElement("main");
          main.className = "canvas";
          const filePane = document.createElement("div");
          filePane.className = "file-pane";
          const header = document.createElement("div");
          header.className = "file-pane-header";
          header.style.cssText = "height:40px; flex-shrink:0;";
          header.textContent = "sample.ts";
          const codeContainer = document.createElement("div");
          codeContainer.className = "code-preview-container";
          filePane.append(header, codeContainer);
          main.append(filePane);
          const inspector = document.createElement("aside");
          inspector.className = "inspector";
          inspector.textContent = "Inspector";
          body.append(sidebar, main, inspector);
          const statusbar = document.createElement("div");
          statusbar.style.cssText = "height:24px;";
          shell.append(topbar, body, statusbar);
          host.append(shell);

          const reactRoot = createRoot(codeContainer);
          flushSync(() => reactRoot.render(React.createElement(MonacoCodeEditor, {
            tabId: "find-hover-regression",
            value: sampleCode,
            fileName: "sample.ts",
            wrap: false,
            readOnly: false,
          })));

          window.__setLayout = (opts) => {
            inspector.style.display = opts.inspector ? "flex" : "none";
            sidebar.style.width = opts.sidebarWidth + "px";
          };
          window.__setPaneHidden = (hidden) => {
            filePane.hidden = Boolean(hidden);
          };
          window.__unmountEditor = () => {
            flushSync(() => reactRoot.unmount());
          };
          window.__hoverEvents = [];
          new MutationObserver(muts => {
            for (const m of muts) {
              for (const n of m.addedNodes) {
                if (n instanceof HTMLElement && n.classList.contains("workbench-hover-container")) {
                  window.__hoverEvents.push({ op: "add", text: n.textContent?.trim() ?? "" });
                }
              }
              for (const n of m.removedNodes) {
                if (n instanceof HTMLElement && n.classList.contains("workbench-hover-container")) {
                  window.__hoverEvents.push({ op: "rm", text: n.textContent?.trim() ?? "" });
                }
              }
            }
          }).observe(document.body, { childList: true, subtree: true });
        `;
      },
    }],
    build: {
      write: false,
      rolldownOptions: { input: entry },
    },
  });

  if (!("output" in built)) throw new Error("Expected Vite build output");
  const files = new Map(built.output.map(output => ["/" + output.fileName, output]));
  const entryChunk = built.output.find(output => output.type === "chunk" && output.isEntry);
  const cssAssets = built.output.filter(output => output.type === "asset" && output.fileName.endsWith(".css"));
  if (!entryChunk) throw new Error("Missing browser fixture entry chunk");

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/") {
      const cssTags = cssAssets.map(a => `<link rel="stylesheet" href="/${a.fileName}">`).join("");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><meta charset="utf-8">${cssTags}</head><body><div id="app"></div><script type="module" src="/${entryChunk.fileName}"></script></body></html>`);
      return;
    }
    const asset = files.get(url.pathname);
    if (!asset) {
      res.writeHead(404).end();
      return;
    }
    const ct = asset.fileName.endsWith(".js") ? "text/javascript"
      : asset.fileName.endsWith(".css") ? "text/css"
      : asset.fileName.endsWith(".ttf") ? "font/ttf"
      : asset.fileName.endsWith(".woff2") ? "font/woff2"
      : "application/octet-stream";
    res.writeHead(200, { "Content-Type": ct });
    res.end(asset.type === "chunk" ? asset.code : asset.source);
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Failed to bind fixture server");
  const pageUrl = `http://127.0.0.1:${address.port}/`;
  const profile = await mkdtemp(join(tmpdir(), "haoagent-monaco-hover-test-"));
  const browser = spawn(chrome, [
    "--headless=new",
    "--disable-gpu",
    "--disable-features=Vulkan",
    "--disable-dev-shm-usage",
    "--no-sandbox",
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1280,800",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    pageUrl,
  ], { stdio: "ignore" });
  const exited = once(browser, "exit");

  try {
    const deadline = Date.now() + launchTimeout;
    let cdpPort = "";
    while (Date.now() < deadline && !cdpPort) {
      const text = await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "");
      cdpPort = text.split(/\r?\n/)[0] ?? "";
      if (!cdpPort) await delay(50);
    }
    if (!cdpPort) throw new Error("Chromium DevToolsActivePort not ready");

    let wsUrl: string | undefined;
    while (Date.now() < deadline && !wsUrl) {
      const targets: { url: string; webSocketDebuggerUrl: string }[] = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then(r => r.json()).catch(() => []);
      wsUrl = targets.find(t => t.url === pageUrl)?.webSocketDebuggerUrl;
      if (!wsUrl) await delay(50);
    }
    if (!wsUrl) throw new Error("Chromium target WebSocket not found");

    const socket = new WebSocket(wsUrl);
    await once(socket, "open", { signal: AbortSignal.timeout(5000) });
    let idSeq = 0;
    const send = <T = unknown>(method: string, params: object = {}): Promise<T> =>
      new Promise((resolve, reject) => {
        const id = ++idSeq;
        const timer = setTimeout(() => {
          socket.removeEventListener("message", onMessage);
          reject(new Error(`CDP timeout waiting for ${method}`));
        }, 10_000);
        const onMessage = (event: MessageEvent) => {
          const reply = JSON.parse(String(event.data));
          if (reply.id !== id) return;
          clearTimeout(timer);
          socket.removeEventListener("message", onMessage);
          if (reply.error) reject(new Error(reply.error.message));
          else resolve(reply.result as T);
        };
        socket.addEventListener("message", onMessage);
        socket.send(JSON.stringify({ id, method, params }));
      });
    const evalJs = async <T>(expression: string): Promise<T> => {
      const res = await send<{
        result: { value?: T };
        exceptionDetails?: { text: string; exception?: { description: string } };
      }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
      }
      return res.result.value as T;
    };

    try {
      await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      const mountDeadline = Date.now() + 20_000;
      let mounted = false;
      while (Date.now() < mountDeadline && !mounted) {
        try {
          mounted = await evalJs<boolean>(`document.readyState === "complete" && Boolean(document.querySelector(".monaco-editor .view-lines"))`);
        } catch (err) {
          if (!(err instanceof Error) || !err.message.includes("Execution context was destroyed")) throw err;
        }
        if (!mounted) await delay(100);
      }
      expect(mounted).toBe(true);
      await delay(300);

      // Focus editor, open find widget with Ctrl+F, and enter a query so prev/next are enabled.
      const editorCenter = await evalJs<{ x: number; y: number }>(`(() => {
        const r = document.querySelector(".file-monaco-editor .monaco-editor").getBoundingClientRect();
        return { x: r.left + 80, y: r.top + 80 };
      })()`);
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x: editorCenter.x, y: editorCenter.y, button: "left", clickCount: 1 });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: editorCenter.x, y: editorCenter.y, button: "left", clickCount: 1 });
      await delay(100);
      const findModifier = process.platform === "darwin" ? 4 : 2;
      await send("Input.dispatchKeyEvent", { type: "keyDown", modifiers: findModifier, key: "f", code: "KeyF", windowsVirtualKeyCode: 70 });
      await send("Input.dispatchKeyEvent", { type: "keyUp", modifiers: findModifier, key: "f", code: "KeyF", windowsVirtualKeyCode: 70 });
      await delay(350);
      await send("Input.insertText", { text: "sampleFn" });
      await delay(250);

      // Verify find-widget buttons preserve Monaco's 22x22 hit box (not shrunk to 16x16 by global border-box)
      // and the find textarea is isolated from global `.input` focus ring / border-radius leakage.
      const widgetStyleAudit = await evalJs<{
        buttonSizes: Record<string, { w: number; h: number }>;
        inputFocusBoxShadow: string;
        inputBorderRadius: string;
      }>(`(() => {
        const selectors = [
          ".find-widget .codicon-find-previous-match",
          ".find-widget .codicon-find-next-match",
          ".find-widget .codicon-find-selection",
          ".find-widget > .button.codicon-widget-close",
        ];
        const buttonSizes = {};
        for (const sel of selectors) {
          const r = document.querySelector(sel).getBoundingClientRect();
          buttonSizes[sel] = { w: Math.round(r.width), h: Math.round(r.height) };
        }
        const textarea = document.querySelector(".find-widget .monaco-inputbox textarea.input");
        textarea.focus();
        const cs = getComputedStyle(textarea);
        return {
          buttonSizes,
          inputFocusBoxShadow: cs.boxShadow,
          inputBorderRadius: cs.borderRadius,
        };
      })()`);
      for (const [sel, size] of Object.entries(widgetStyleAudit.buttonSizes)) {
        expect(size.w, `${sel} width shrunk by border-box`).toBeGreaterThanOrEqual(20);
        expect(size.h, `${sel} height shrunk by border-box`).toBeGreaterThanOrEqual(20);
      }
      expect(widgetStyleAudit.inputFocusBoxShadow, "global .input:focus box-shadow leaked into find textarea").toBe("none");
      expect(widgetStyleAudit.inputBorderRadius, "global .input border-radius leaked into find textarea").toBe("0px");

      const inspectButton = async (selector: string): Promise<HoverInspection> => {
        const rect = await evalJs<HoverRect & { cx: number; cy: number }>(`(() => {
          const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
          return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
        })()`);
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 10, y: 10 });
        await delay(300);
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.cx, y: rect.cy });
        const result = await evalJs<HoverInspection | null>(`(async () => {
          for (let i = 0; i < 40; i++) {
            const c = document.querySelector(".workbench-hover-container");
            const h = c?.querySelector(".monaco-hover");
            if (c && h) {
              const r = h.getBoundingClientRect();
              const cs = getComputedStyle(h);
              const header = document.querySelector(".file-pane-header").getBoundingClientRect();
              const clippedBy = [];
              let p = c.parentElement;
              while (p && p !== document.documentElement) {
                const pcs = getComputedStyle(p);
                if (pcs.overflow !== "visible" || pcs.overflowX !== "visible" || pcs.overflowY !== "visible") {
                  const pr = p.getBoundingClientRect();
                  if (r.top < pr.top - 0.5 || r.bottom > pr.bottom + 0.5 || r.left < pr.left - 0.5 || r.right > pr.right + 0.5) {
                    clippedBy.push(String(p.className || p.tagName));
                  }
                }
                p = p.parentElement;
              }
              const br = { l: ${rect.l}, t: ${rect.t}, r: ${rect.r}, b: ${rect.b}, w: ${rect.w}, h: ${rect.h} };
              const overlapsButton = !(r.right <= br.l || r.left >= br.r || r.bottom <= br.t || r.top >= br.b);
              const overlapsHeader = r.top < header.bottom - 0.5;
              const outsideViewport = r.left < -0.5 || r.top < -0.5 || r.right > window.innerWidth + 0.5 || r.bottom > window.innerHeight + 0.5;
              return {
                text: h.textContent?.trim() ?? "",
                rect: { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) },
                buttonRect: { l: Math.round(br.l), t: Math.round(br.t), r: Math.round(br.r), b: Math.round(br.b), w: Math.round(br.w), h: Math.round(br.h) },
                clippedBy,
                outsideViewport,
                overlapsButton,
                overlapsHeader,
                backgroundColor: cs.backgroundColor,
                borderTopWidth: cs.borderTopWidth,
              };
            }
            await new Promise(res => setTimeout(res, 50));
          }
          return null;
        })()`);
        if (!result) throw new Error(`Hover tooltip did not appear for ${selector}`);
        return result;
      };

      const buttons = [
        { selector: ".find-widget .codicon-case-sensitive", pattern: /Match Case/i },
        { selector: ".find-widget .codicon-find-previous-match", pattern: /Previous Match/i },
        { selector: ".find-widget .codicon-find-next-match", pattern: /Next Match/i },
        { selector: ".find-widget .codicon-find-selection", pattern: /Find in Selection/i },
        { selector: ".find-widget > .button.codicon-widget-close", pattern: /Close.*Escape/i },
      ];

      // Scenario 1: Default workbench layout with right Inspector open (editor right < viewport width).
      for (const btn of buttons) {
        const info = await inspectButton(btn.selector);
        expect(info.text, btn.selector).toMatch(btn.pattern);
        expect(info.clippedBy, `${btn.selector} clipped`).toEqual([]);
        expect(info.outsideViewport, `${btn.selector} outside viewport`).toBe(false);
        expect(info.overlapsButton, `${btn.selector} overlaps button`).toBe(false);
        expect(info.overlapsHeader, `${btn.selector} overlaps header`).toBe(false);
        expect(info.rect.h, `${btn.selector} wrapped onto multiple lines`).toBeLessThanOrEqual(32);
        expect(info.backgroundColor, `${btn.selector} background`).not.toBe("rgba(0, 0, 0, 0)");
        expect(parseFloat(info.borderTopWidth), `${btn.selector} border`).toBeGreaterThan(0);
      }

      // Hold pointer stationary over Close (Escape) for 1.0s after hover appears and confirm zero flicker/remove events.
      const closeCenter = await evalJs<{ cx: number; cy: number }>(`(() => {
        const r = document.querySelector(".find-widget > .button.codicon-widget-close").getBoundingClientRect();
        return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
      })()`);
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 10, y: 10 });
      await delay(300);
      await evalJs(`window.__hoverEvents = []`);
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: closeCenter.cx, y: closeCenter.cy });
      const initialRect = await evalJs<HoverRect | null>(`(async () => {
        for (let i = 0; i < 40; i++) {
          const h = document.querySelector(".workbench-hover-container .monaco-hover");
          if (h) {
            const r = h.getBoundingClientRect();
            return { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) };
          }
          await new Promise(res => setTimeout(res, 50));
        }
        return null;
      })()`);
      expect(initialRect, "Close hover did not appear").not.toBeNull();
      const samples: (HoverRect | null)[] = [];
      for (let i = 0; i < 5; i++) {
        await delay(200);
        samples.push(await evalJs<HoverRect | null>(`(() => {
          const h = document.querySelector(".workbench-hover-container .monaco-hover");
          if (!h) return null;
          const r = h.getBoundingClientRect();
          return { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) };
        })()`));
      }
      const stability = await evalJs<{ events: { op: string; text: string }[]; hitsClose: boolean }>(`(() => {
        const el = document.elementFromPoint(${closeCenter.cx}, ${closeCenter.cy});
        return {
          events: window.__hoverEvents,
          hitsClose: Boolean(el?.closest?.(".find-widget > .button.codicon-widget-close")),
        };
      })()`);
      expect(stability.events.filter(e => e.op === "rm"), "Close hover flickered/removed while stationary").toEqual([]);
      expect(stability.events.filter(e => e.op === "add")).toHaveLength(1);
      expect(stability.hitsClose, "Close hover covered the Close button").toBe(true);
      for (const s of samples) {
        expect(s).toEqual(initialRect);
      }

      // Scenario 2: Narrow editor flush against viewport right edge (no Inspector).
      await evalJs(`window.__setLayout({ inspector: false, sidebarWidth: 960 })`);
      await delay(250);
      for (const btn of [buttons[3], buttons[4]]) {
        const info = await inspectButton(btn.selector);
        expect(info.text, `narrow ${btn.selector}`).toMatch(btn.pattern);
        expect(info.clippedBy, `narrow ${btn.selector} clipped`).toEqual([]);
        expect(info.outsideViewport, `narrow ${btn.selector} outside viewport`).toBe(false);
        expect(info.overlapsButton, `narrow ${btn.selector} overlaps button`).toBe(false);
        expect(info.overlapsHeader, `narrow ${btn.selector} overlaps header`).toBe(false);
        expect(info.rect.h, `narrow ${btn.selector} wrapped`).toBeLessThanOrEqual(32);
      }

      // Scenario 3: Hiding the file pane while a body-mounted hover is open cleans it up without orphan DOM.
      await evalJs(`window.__setPaneHidden(true)`);
      const bodyHoverCountAfterHide = await evalJs<number>(`(async () => {
        for (let i = 0; i < 20; i++) {
          const count = document.querySelectorAll(".workbench-hover-container").length;
          if (count === 0) return 0;
          await new Promise(res => setTimeout(res, 50));
        }
        return document.querySelectorAll(".workbench-hover-container").length;
      })()`);
      expect(bodyHoverCountAfterHide, "body-mounted hover leaked after hiding pane").toBe(0);
      await evalJs(`window.__setPaneHidden(false)`);
      await delay(250);

      // Scenario 4: Clicking Close still dismisses the find widget cleanly, and unmount leaves no hover DOM.
      const narrowClose = await evalJs<{ cx: number; cy: number }>(`(() => {
        const r = document.querySelector(".find-widget > .button.codicon-widget-close").getBoundingClientRect();
        return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
      })()`);
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x: narrowClose.cx, y: narrowClose.cy, button: "left", clickCount: 1 });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: narrowClose.cx, y: narrowClose.cy, button: "left", clickCount: 1 });
      await delay(300);
      const stillVisible = await evalJs<boolean>(`Boolean(document.querySelector(".find-widget.visible"))`);
      expect(stillVisible).toBe(false);
      await evalJs(`window.__unmountEditor()`);
      await delay(100);
      const bodyHoverCountAfterUnmount = await evalJs<number>(`document.querySelectorAll(".workbench-hover-container").length`);
      expect(bodyHoverCountAfterUnmount, "body-mounted hover leaked after unmount").toBe(0);
    } finally {
      socket.close();
    }
  } finally {
    await closeBrowser(browser, exited, profile);
    server.close();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}, 90_000);
