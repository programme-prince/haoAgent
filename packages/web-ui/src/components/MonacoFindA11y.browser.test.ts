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

const chrome = process.env.CHROME_BIN ?? [
  process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
  process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe"),
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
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

it("never focuses Monaco find-widget textarea while aria-hidden is true and restores focus safely on close", async (context) => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run Monaco find-widget a11y browser test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }

  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:monaco-find-a11y-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "monaco-find-a11y-fixture",
        resolveId(id) {
          if (id === entry) return join(root, "monaco-find-a11y-fixture.js");
        },
        load(id) {
          if (id !== join(root, "monaco-find-a11y-fixture.js").replaceAll("\\", "/") && id !== join(root, "monaco-find-a11y-fixture.js")) {
            return;
          }
          return `
            import React from "react";
            import "./src/test-setup.ts";
            import { createRoot } from "react-dom/client";
            import { ensureMonacoConfigured } from "./src/components/monaco-setup.ts";
            import MonacoCodeEditor from "./src/components/MonacoCodeEditor.tsx";

            window.__monaco = ensureMonacoConfigured();
            const root = createRoot(document.querySelector("#app"));
            window.__unmountEditor = () => root.unmount();
            root.render(
              React.createElement(
                "div",
                { style: { width: "600px", height: "400px", position: "relative" } },
                React.createElement(MonacoCodeEditor, {
                  tabId: "find-a11y-1",
                  fileName: "sample.ts",
                  value: "const hello = 1;\\nconst world = 2;\\nhello + world;\\n",
                  wrap: false,
                }),
              ),
            );
          `;
        },
      },
    ],
    build: {
      write: false,
      minify: false,
      rollupOptions: {
        input: entry,
        output: { format: "iife", name: "MonacoFindA11yFixture" },
      },
    },
  });

  const bundle = Array.isArray(output) ? output[0] : output;
  if (!("output" in bundle)) throw new Error("Expected Vite build output bundle");
  const chunk = bundle.output.find((c): c is Extract<typeof c, { type: "chunk" }> => c.type === "chunk" && c.isEntry);
  const js = chunk?.code ?? "";
  const css = bundle.output
    .filter((c): c is Extract<typeof c, { type: "asset" }> => c.type === "asset" && c.fileName.endsWith(".css"))
    .map((c) => String(c.source))
    .join("\n");
  const html = `<!doctype html><html><head><style>${css}</style></head><body><div id="app"></div><script src="/app.js"></script></body></html>`;

  const server = createServer((req, res) => {
    if (req.url === "/app.js") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end(js);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  const profile = await mkdtemp(join(tmpdir(), "haoagent-monaco-aria-"));
  const browser = spawn(
    chrome,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      `--user-data-dir=${profile}`,
      "--remote-debugging-port=0",
      `http://127.0.0.1:${port}/`,
    ],
    { stdio: "ignore" },
  );
  const exited = once(browser, "exit");

  try {
    let activePort: string[] | undefined;
    const deadline = Date.now() + launchTimeout;
    while (Date.now() < deadline) {
      try {
        activePort = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).trim().split(/\r?\n/);
        break;
      } catch {
        await delay(100);
      }
    }
    expect(activePort).toBeDefined();
    const targets = (await (await fetch(`http://127.0.0.1:${activePort![0]}/json/list`)).json()) as Array<{
      type: string;
      webSocketDebuggerUrl: string;
    }>;
    const page = targets.find((t) => t.type === "page");
    expect(page).toBeDefined();

    const ws = new WebSocket(page!.webSocketDebuggerUrl);
    await once(ws, "open", { signal: AbortSignal.timeout(5000) });
    let nextId = 1;
    const pending = new Map<number, (msg: Record<string, unknown>) => void>();
    const ariaWarnings: string[] = [];
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
      const id = typeof msg.id === "number" ? msg.id : undefined;
      if (id !== undefined && pending.has(id)) {
        pending.get(id)!(msg);
        pending.delete(id);
      }
      if (msg.method === "Log.entryAdded") {
        const entry = (msg.params as { entry?: { text?: string } } | undefined)?.entry;
        if (entry?.text?.includes("aria-hidden")) ariaWarnings.push(entry.text);
      }
      if (msg.method === "Runtime.consoleAPICalled") {
        const args = (msg.params as { args?: Array<{ value?: unknown }> } | undefined)?.args ?? [];
        const text = args.map((a) => String(a.value ?? "")).join(" ");
        if (text.includes("aria-hidden")) ariaWarnings.push(text);
      }
    });
    const call = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const id = nextId++;
        pending.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params }));
      });

    await call("Runtime.enable");
    await call("Log.enable");

    let mounted = false;
    for (let i = 0; i < 80; i++) {
      const res = await call("Runtime.evaluate", {
        expression: `Boolean(window.__monaco?.editor?.getEditors?.().length && document.querySelector(".monaco-editor .view-lines"))`,
        returnByValue: true,
      });
      if ((res.result as { result?: { value?: boolean } } | undefined)?.result?.value) {
        mounted = true;
        break;
      }
      await delay(100);
    }
    expect(mounted).toBe(true);

    // Instrument focus() and setAttribute("aria-hidden", "true") on .find-widget to catch any race.
    await call("Runtime.evaluate", {
      expression: `
        window.__ariaViolations = [];
        const origSet = Element.prototype.setAttribute;
        Element.prototype.setAttribute = function(name, val) {
          if (name === "aria-hidden" && val === "true" && this.classList?.contains("find-widget")) {
            const active = document.activeElement;
            if (active && this.contains(active)) {
              window.__ariaViolations.push("set aria-hidden=true while descendant focused: " + active.tagName + "." + active.className);
            }
          }
          return origSet.call(this, name, val);
        };
        const origFocus = HTMLElement.prototype.focus;
        HTMLElement.prototype.focus = function(...args) {
          const fw = this.closest?.(".find-widget");
          if (fw && fw.getAttribute("aria-hidden") === "true") {
            window.__ariaViolations.push("focused inside aria-hidden=true find-widget: " + this.tagName + "." + this.className);
          }
          return origFocus.apply(this, args);
        };
      `,
    });

    // First open (lazy widget creation)
    await call("Runtime.evaluate", {
      expression: `(() => {
        const ed = window.__monaco.editor.getEditors()[0];
        ed.focus();
        return ed.getAction("actions.find").run();
      })()`,
      awaitPromise: true,
    });
    await delay(150);

    const openState1 = await call("Runtime.evaluate", {
      expression: `({
        activeTag: document.activeElement?.tagName,
        activeHasInputClass: document.activeElement?.classList?.contains("input") ?? false,
        ariaHidden: document.querySelector(".find-widget")?.getAttribute("aria-hidden"),
      })`,
      returnByValue: true,
    });

    // Close via Escape while textarea is focused
    await call("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await call("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await delay(150);

    // Second open (reuses wrapped _reveal) and close via closeFindWidget trigger
    await call("Runtime.evaluate", {
      expression: `window.__monaco.editor.getEditors()[0].getAction("actions.find").run()`,
      awaitPromise: true,
    });
    await delay(150);
    await call("Runtime.evaluate", {
      expression: `window.__monaco.editor.getEditors()[0].trigger("test", "closeFindWidget", null)`,
    });
    await delay(150);

    // Third open and close via close button click
    await call("Runtime.evaluate", {
      expression: `window.__monaco.editor.getEditors()[0].getAction("actions.find").run()`,
      awaitPromise: true,
    });
    await delay(150);
    await call("Runtime.evaluate", {
      expression: `document.querySelector(".find-widget .codicon-widget-close")?.click()`,
    });
    await delay(150);

    // Fourth: open Find & Replace (Ctrl+H equivalent) and close via Escape
    await call("Runtime.evaluate", {
      expression: `window.__monaco.editor.getEditors()[0].getAction("editor.action.startFindReplaceAction").run()`,
      awaitPromise: true,
    });
    await delay(150);
    const replaceState = await call("Runtime.evaluate", {
      expression: `({
        activeTag: document.activeElement?.tagName,
        activeHasInputClass: document.activeElement?.classList?.contains("input") ?? false,
        ariaHidden: document.querySelector(".find-widget")?.getAttribute("aria-hidden"),
        replaceVisible: document.querySelector(".find-widget")?.classList.contains("replaceToggled"),
      })`,
      returnByValue: true,
    });
    await call("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await call("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await delay(150);

    // Fifth: rapid open -> close -> open within the same tick (before setTimeout(0))
    await call("Runtime.evaluate", {
      expression: `(() => {
        const ed = window.__monaco.editor.getEditors()[0];
        void ed.getAction("actions.find").run();
        ed.trigger("test", "closeFindWidget", null);
        return ed.getAction("actions.find").run();
      })()`,
      awaitPromise: true,
    });
    await delay(150);

    // Unmount editor while find widget is open to verify clean disposal
    await call("Runtime.evaluate", {
      expression: `window.__unmountEditor()`,
    });
    await delay(100);

    const violationsRes = await call("Runtime.evaluate", {
      expression: "window.__ariaViolations",
      returnByValue: true,
    });
    ws.close();

    // Monaco toggles the `empty` modifier on its find textarea whenever the value is empty,
    // so assert the stable `input` class rather than an exact className snapshot.
    expect((openState1.result as { result?: { value?: Record<string, unknown> } }).result?.value).toEqual({
      activeTag: "TEXTAREA",
      activeHasInputClass: true,
      ariaHidden: "false",
    });
    expect((replaceState.result as { result?: { value?: Record<string, unknown> } }).result?.value).toEqual({
      activeTag: "TEXTAREA",
      activeHasInputClass: true,
      ariaHidden: "false",
      replaceVisible: true,
    });
    expect((violationsRes.result as { result?: { value?: string[] } }).result?.value).toEqual([]);
    expect(ariaWarnings).toEqual([]);
  } finally {
    await closeBrowser(browser, exited, profile);
    server.close();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}, 60_000);
