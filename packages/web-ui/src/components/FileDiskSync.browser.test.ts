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

it("silently reloads clean tabs and shows non-destructive conflict banner on dirty tabs", async (context) => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run FileDiskSync browser test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:file-disk-sync-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "file-disk-sync-fixture",
        resolveId(id) {
          if (id === entry) return join(root, "file-disk-sync-fixture.js");
        },
        load(id) {
          const expected = join(root, "file-disk-sync-fixture.js");
          if (id !== expected.replaceAll("\\", "/") && id !== expected) return;
          return `
            import React, { useState } from "react";
            import "./src/test-setup.ts";
            import { createRoot } from "react-dom/client";
            import { ensureMonacoConfigured } from "./src/components/monaco-setup.ts";
            import { FileEditorPane } from "./src/components/FileEditorPane.tsx";

            window.__monaco = ensureMonacoConfigured();
            window.__diskContent = "export const v = 1;\\n";
            window.__diskDelayMs = 0;
            window.fetch = async (input) => {
              const url = String(typeof input === "string" ? input : input.url);
              if (url.includes("/file?")) {
                if (window.__diskDelayMs > 0) {
                  await new Promise((r) => setTimeout(r, window.__diskDelayMs));
                }
                return new Response(JSON.stringify({
                  path: "src/app.ts", name: "app.ts", readonly: false, content: window.__diskContent,
                }), { status: 200, headers: { "content-type": "application/json" } });
              }
              return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
            };

            function Harness() {
              const [signal, setSignal] = useState(0);
              const [dirty, setDirty] = useState(false);
              window.__bumpDisk = () => setSignal((n) => n + 1);
              window.__dirty = dirty;
              return React.createElement(
                "div",
                { style: { width: "720px", height: "420px", display: "flex", flexDirection: "column" } },
                React.createElement(FileEditorPane, {
                  tab: {
                    tabId: "wsfile:ch_1:src/app.ts", scope: "workspace", botId: "", botName: "Test",
                    channelId: "ch_1", channelName: "Test", relPath: "src/app.ts", fileName: "app.ts",
                  },
                  hidden: false,
                  diskChangeSignal: signal,
                  onClose: () => {},
                  onDirtyChange: (_id, d) => setDirty(d),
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
      rollupOptions: { input: entry, output: { format: "iife", name: "DiskSyncFixture" } },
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

  const profile = await mkdtemp(join(tmpdir(), "haoagent-disksync-browser-"));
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
      ready = await evaluate<boolean>(`Boolean(window.__monaco?.editor.getEditors()[0]?.getModel())`);
      if (ready) break;
      await delay(100);
    }
    expect(ready).toBe(true);

    // 1. Clean tab silently reloads when disk content changes
    await evaluate(`window.__diskContent = "export const v = 2;\\n"; window.__bumpDisk();`);
    await delay(250);
    expect(await evaluate<string>(`window.__monaco.editor.getEditors()[0].getModel().getValue()`)).toBe("export const v = 2;\n");
    expect(await evaluate<boolean>(`Boolean(document.querySelector(".file-disk-conflict-banner"))`)).toBe(false);

    // 2. Make tab dirty, then mutate disk -> non-destructive banner preserving user draft
    await evaluate(`window.__monaco.editor.getEditors()[0].getModel().setValue("export const v = 999;\\n");`);
    await delay(150);
    expect(await evaluate<boolean>(`window.__dirty`)).toBe(true);
    await evaluate(`window.__diskContent = "export const v = 3;\\n"; window.__bumpDisk();`);
    await delay(250);
    expect(await evaluate<boolean>(`Boolean(document.querySelector(".file-disk-conflict-banner"))`)).toBe(true);
    expect(await evaluate<string>(`window.__monaco.editor.getEditors()[0].getModel().getValue()`)).toBe("export const v = 999;\n");

    // 3. View diff shows diff patch comparing mine (999) vs disk (3)
    await evaluate(`Array.from(document.querySelectorAll(".file-disk-conflict-actions button"))[1]?.click();`);
    await delay(100);
    const diffText = await evaluate<string>(`document.querySelector(".file-disk-conflict-diff")?.textContent ?? ""`);
    expect(diffText).toContain("999");
    expect(diffText).toContain("3");

    // 4. Reload from disk replaces content and clears banner
    await evaluate(`Array.from(document.querySelectorAll(".file-disk-conflict-actions button"))[2]?.click();`);
    await delay(150);
    expect(await evaluate<string>(`window.__monaco.editor.getEditors()[0].getModel().getValue()`)).toBe("export const v = 3;\n");
    expect(await evaluate<boolean>(`Boolean(document.querySelector(".file-disk-conflict-banner"))`)).toBe(false);

    // 5. Race condition: user edits a clean tab WHILE disk sync read is in flight -> must NOT overwrite draft
    await evaluate(`
      window.__diskDelayMs = 220;
      window.__diskContent = "export const v = 4;\\n";
      window.__bumpDisk();
      setTimeout(() => {
        window.__monaco.editor.getEditors()[0].getModel().setValue("export const v = 777;\\n");
      }, 40);
    `);
    await delay(400);
    expect(await evaluate<string>(`window.__monaco.editor.getEditors()[0].getModel().getValue()`)).toBe("export const v = 777;\n");
    expect(await evaluate<boolean>(`Boolean(document.querySelector(".file-disk-conflict-banner"))`)).toBe(true);

    socket.close();
  } finally {
    await closeBrowser(browser, exited, profile);
    server.close();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}, 60_000);
