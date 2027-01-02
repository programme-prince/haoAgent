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

it("shows editor status bar, toggles EOL, auto-saves, and pauses auto-save on Bot write hold", async (context) => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run FileStatusBar browser test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:file-status-bar-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "file-status-bar-fixture",
        resolveId(id) {
          if (id === entry) return join(root, "file-status-bar-fixture.js");
        },
        load(id) {
          const expected = join(root, "file-status-bar-fixture.js");
          if (id !== expected.replaceAll("\\", "/") && id !== expected) return;
          return `
            import React, { useState } from "react";
            import "./src/test-setup.ts";
            import { createRoot } from "react-dom/client";
            import { ensureMonacoConfigured } from "./src/components/monaco-setup.ts";
            import { FileEditorPane } from "./src/components/FileEditorPane.tsx";

            window.__monaco = ensureMonacoConfigured();
            window.__saves = [];
            window.fetch = async (input, init) => {
              const url = String(typeof input === "string" ? input : input.url);
              if (url.includes("/file?") && (!init || !init.method || init.method === "GET")) {
                return new Response(JSON.stringify({
                  path: "src/demo.ts", name: "demo.ts", readonly: false, content: "const a = 1;\\nconst b = 2;\\n",
                }), { status: 200, headers: { "content-type": "application/json" } });
              }
              if (url.includes("/file") && init?.method === "PUT") {
                const body = JSON.parse(String(init.body ?? "{}"));
                window.__saves.push(body.content);
                return new Response(JSON.stringify({ path: "src/demo.ts", content: body.content }), { status: 200, headers: { "content-type": "application/json" } });
              }
              return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
            };

            function Harness() {
              const [botBusy, setBotBusy] = useState(true);
              window.__setBotBusy = setBotBusy;
              return React.createElement(
                "div",
                { style: { width: "760px", height: "420px", display: "flex", flexDirection: "column" } },
                React.createElement(FileEditorPane, {
                  tab: {
                    tabId: "wsfile:ch_1:src/demo.ts", scope: "workspace", botId: "", botName: "Test",
                    channelId: "ch_1", channelName: "Test", relPath: "src/demo.ts", fileName: "demo.ts",
                  },
                  hidden: false,
                  botBusy,
                  editorPrefs: {
                    fontSize: 14, wordWrap: false, minimap: false, stickyScroll: true,
                    autoSave: true, autoSaveDelayMs: 350, formatOnSave: false,
                  },
                  onClose: () => {},
                  onDirtyChange: () => {},
                  onSaved: async () => {},
                  onReference: () => {},
                  onBuffer: () => {},
                  onToast: () => {},
                }),
              );
            }
            createRoot(document.querySelector("#app")).render(React.createElement(Harness));
          `;
        },
      },
    ],
    build: {
      write: false,
      minify: false,
      rollupOptions: { input: entry, output: { format: "iife", name: "StatusBarFixture" } },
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
  const html = `<!doctype html><html><head><script>window.__HAOAGENT_API__="http://127.0.0.1:18790";</script><style>${css}</style></head><body><div id="app"></div><script src="/app.js"></script></body></html>`;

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
  if (!address || typeof address === "string") throw new Error("Server failed to bind");
  const pageUrl = `http://127.0.0.1:${address.port}/`;

  const profile = await mkdtemp(join(tmpdir(), "haoagent-statusbar-browser-"));
  const browser = spawn(
    chrome,
    ["--headless=new", "--disable-gpu", "--no-sandbox", "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0", `--user-data-dir=${profile}`, pageUrl],
    { stdio: "ignore" },
  );
  const exited = once(browser, "exit");

  try {
    let portFile = "";
    for (let i = 0; i < 60; i += 1) {
      try {
        portFile = await readFile(join(profile, "DevToolsActivePort"), "utf8");
        if (portFile.trim()) break;
      } catch {
        // wait
      }
      await delay(100);
    }
    const [port] = portFile.trim().split(/\r?\n/);
    const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ type: string; url: string; webSocketDebuggerUrl: string }>;
    const target = targets.find((t) => t.type === "page" && t.url.startsWith(pageUrl));
    if (!target) throw new Error("Page target not found");

    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await once(socket, "open", { signal: AbortSignal.timeout(5000) });
    let nextId = 1;
    const send = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = nextId++;
        const onMsg = (ev: MessageEvent) => {
          const data = JSON.parse(String(ev.data)) as { id?: number; result?: Record<string, unknown>; error?: { message: string } };
          if (data.id !== id) return;
          socket.removeEventListener("message", onMsg);
          if (data.error) reject(new Error(data.error.message));
          else resolve(data.result ?? {});
        };
        socket.addEventListener("message", onMsg);
        socket.send(JSON.stringify({ id, method, params }));
      });
    const evaluate = async <T>(expression: string): Promise<T> => {
      const res = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      return (res.result as { value: T }).value;
    };

    let ready = false;
    for (let i = 0; i < 60; i += 1) {
      ready = await evaluate<boolean>(`Boolean(window.__monaco?.editor.getEditors()[0]?.getModel() && document.querySelector(".file-status-bar"))`);
      if (ready) break;
      await delay(100);
    }
    expect(ready).toBe(true);

    // 1. Status bar displays Ln/Col, EOL, language, and auto-save paused while botBusy=true
    const statusText = await evaluate<string>(`document.querySelector(".file-status-bar")?.textContent ?? ""`);
    expect(statusText).toContain("typescript");
    expect(statusText).toContain("LF");
    expect(await evaluate<boolean>(`Boolean(document.querySelector(".file-status-held"))`)).toBe(true);

    // 2. Selection count updates when selecting text
    await evaluate(`window.__monaco.editor.getEditors()[0].setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 6 });`);
    await delay(100);
    expect(await evaluate<string>(`document.querySelector(".file-status-bar")?.textContent ?? ""`)).toMatch(/5/);

    // 3. Edit while botBusy=true -> auto-save MUST stay paused
    await evaluate(`window.__monaco.editor.getEditors()[0].getModel().setValue("const a = 42;\\n");`);
    await delay(550);
    expect(await evaluate<number>(`window.__saves.length`)).toBe(0);

    // 4. Release botBusy -> auto-save fires within delay
    await evaluate(`window.__setBotBusy(false);`);
    let savedCount = 0;
    for (let i = 0; i < 30; i += 1) {
      savedCount = await evaluate<number>(`window.__saves.length`);
      if (savedCount > 0) break;
      await delay(100);
    }
    expect(savedCount).toBe(1);
    expect(await evaluate<string>(`window.__saves[0]`)).toBe("const a = 42;\n");

    // 5. Toggle EOL LF -> CRLF
    await evaluate(`Array.from(document.querySelectorAll(".file-status-btn")).find(el => el.textContent === "LF")?.click();`);
    await delay(100);
    expect(await evaluate<string>(`document.querySelector(".file-status-bar")?.textContent ?? ""`)).toContain("CRLF");

    socket.close();
  } finally {
    await closeBrowser(browser, exited, profile);
    server.close();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}, 60_000);
