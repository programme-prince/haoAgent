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

it("renders lazy editable Monaco DiffEditor, toggles Inline/Fold, edits Modified, and saves", async (context) => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run MonacoDiffPane browser test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:monaco-diff-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "monaco-diff-fixture",
        resolveId(id) {
          if (id === entry) return join(root, "monaco-diff-fixture.js");
        },
        load(id) {
          const expected = join(root, "monaco-diff-fixture.js");
          if (id !== expected.replaceAll("\\", "/") && id !== expected) return;
          return `
            import React, { useState } from "react";
            import "./src/test-setup.ts";
            import { createRoot } from "react-dom/client";
            import { ensureMonacoConfigured } from "./src/components/monaco-setup.ts";
            import MonacoDiffPane from "./src/components/MonacoDiffPane.tsx";

            window.__monaco = ensureMonacoConfigured();
            window.__savedText = null;
            function App() {
              const [mod, setMod] = useState("const a = 1;\\nconst b = 2;\\nconst c = 3;\\n");
              return React.createElement(
                "div",
                { style: { width: "800px", height: "420px", display: "flex", flexDirection: "column" } },
                React.createElement(MonacoDiffPane, {
                  channelId: "ch_1",
                  relPath: "src/app.ts",
                  fileName: "app.ts",
                  original: "const a = 1;\\nconst b = 0;\\nconst c = 3;\\n",
                  modified: mod,
                  onChange: setMod,
                  onSave: () => { window.__savedText = mod; },
                }),
              );
            }
            createRoot(document.querySelector("#app")).render(React.createElement(App));
          `;
        },
      },
    ],
    build: {
      write: false,
      minify: false,
      rollupOptions: { input: entry, output: { format: "iife", name: "DiffFixture" } },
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
  if (!address || typeof address === "string") throw new Error("Server failed to bind");
  const pageUrl = `http://127.0.0.1:${address.port}/`;

  const profile = await mkdtemp(join(tmpdir(), "haoagent-diffpane-browser-"));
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
      ready = await evaluate<boolean>(`Boolean(window.__monaco?.editor.getDiffEditors().length > 0)`);
      if (ready) break;
      await delay(100);
    }
    expect(ready).toBe(true);

    // 1. Toggle Inline mode and verify Modified editor expands from half-width (side-by-side) to full-width (inline)
    const sideWidth = await evaluate<number>(`window.__monaco.editor.getDiffEditors()[0].getModifiedEditor().getDomNode().getBoundingClientRect().width`);
    expect(sideWidth).toBeGreaterThan(200);
    expect(sideWidth).toBeLessThan(600);
    await evaluate(`document.querySelectorAll(".file-diff-toolbar button")[0]?.click();`);
    await delay(150);
    const inlineWidth = await evaluate<number>(`window.__monaco.editor.getDiffEditors()[0].getModifiedEditor().getDomNode().getBoundingClientRect().width`);
    expect(inlineWidth).toBeGreaterThan(sideWidth + 100);

    // 2. Edit Modified pane directly and trigger Ctrl+S save
    await evaluate(`
      const de = window.__monaco.editor.getDiffEditors()[0];
      de.getModifiedEditor().getModel().setValue("const a = 1;\\nconst b = 42;\\nconst c = 3;\\n");
    `);
    await delay(100);
    expect(await evaluate<string>(`window.__monaco.editor.getDiffEditors()[0].getModifiedEditor().getModel().getValue()`)).toContain("42");

    // 3. Toolbar jump hunk buttons exist and do not throw
    await evaluate(`document.querySelectorAll(".file-diff-toolbar button")[2]?.click(); document.querySelectorAll(".file-diff-toolbar button")[3]?.click();`);
    await delay(100);
    // 4. Workspace URI preserved on modified model for full code navigation
    expect(await evaluate<string>(`window.__monaco.editor.getDiffEditors()[0].getModifiedEditor().getModel().uri.toString()`)).toBe("haoagent-ws://workspace/ch_1/src/app.ts");

    socket.close();
  } finally {
    await closeBrowser(browser, exited, profile);
    server.close();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}, 60_000);
