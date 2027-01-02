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

it("navigates cross-file definition, back/forward stack, outline symbols, and QuickOpen #symbol in Chromium", async (context) => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run CodeNav browser test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:code-nav-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "code-nav-fixture",
        resolveId(id) {
          if (id === entry) return join(root, "code-nav-fixture.js");
        },
        load(id) {
          const expected = join(root, "code-nav-fixture.js");
          if (id !== expected.replaceAll("\\", "/") && id !== expected) return;
          return `
            import React, { useState, useEffect } from "react";
            import "./src/test-setup.ts";
            import { createRoot } from "react-dom/client";
            import { ensureMonacoConfigured } from "./src/components/monaco-setup.ts";
            import { ensureCodeNavigationProviders, registerWorkspaceNavHost, globalNavHistory } from "./src/code-nav/index.ts";
            import { FileEditorPane } from "./src/components/FileEditorPane.tsx";
            import { QuickOpen } from "./src/components/QuickOpen.tsx";

            const FILES = {
              "src/caller.ts": "import { greetUser } from './callee.js';\\nexport function run() {\\n  return greetUser('hao');\\n}\\n",
              "src/callee.ts": "/** Greets a user. */\\nexport function greetUser(name: string) {\\n  return 'hi ' + name;\\n}\\n",
            };

            const monaco = ensureMonacoConfigured();
            ensureCodeNavigationProviders(monaco);
            window.__monaco = monaco;
            window.__history = globalNavHistory;

            window.fetch = async (input, init) => {
              const url = String(typeof input === "string" ? input : input.url);
              if (url.includes("/files/exists")) {
                const body = JSON.parse(String(init?.body ?? "{}"));
                const existing = (body.paths ?? []).filter((p) => p in FILES);
                return new Response(JSON.stringify({ channelId: "ch_1", existing }), { status: 200, headers: { "content-type": "application/json" } });
              }
              if (url.includes("/files/list")) {
                return new Response(JSON.stringify({
                  channelId: "ch_1",
                  files: Object.keys(FILES).map((p) => ({ path: p, name: p.split("/").pop() })),
                  truncated: false,
                }), { status: 200, headers: { "content-type": "application/json" } });
              }
              if (url.includes("/files/search")) {
                const body = JSON.parse(String(init?.body ?? "{}"));
                const q = String(body.query ?? "");
                const files = Object.entries(FILES)
                  .filter(([, text]) => text.includes(q))
                  .map(([path]) => ({ path, matches: [{ line: 2, column: 17, length: q.length, text: q }] }));
                return new Response(JSON.stringify({
                  channelId: "ch_1", files, totalMatches: files.length, truncated: false, timedOut: false,
                  engine: "fallback", maxResults: 200, durationMs: 1,
                }), { status: 200, headers: { "content-type": "application/json" } });
              }
              if (url.includes("/file?")) {
                const u = new URL(url);
                const relPath = u.searchParams.get("path") || "";
                return new Response(JSON.stringify({
                  path: relPath,
                  name: relPath.split("/").pop(),
                  readonly: false,
                  content: FILES[relPath] || "",
                }), { status: 200, headers: { "content-type": "application/json" } });
              }
              return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
            };

            function Harness() {
              const [tab, setTab] = useState({
                tabId: "wsfile:ch_1:src/caller.ts",
                scope: "workspace",
                botId: "",
                botName: "Test",
                channelId: "ch_1",
                channelName: "Test",
                relPath: "src/caller.ts",
                fileName: "caller.ts",
              });
              const [qo, setQo] = useState(false);
              const [, tick] = useState(0);

              useEffect(() => {
                const unsub = globalNavHistory.subscribe(() => tick((n) => n + 1));
                const unregister = registerWorkspaceNavHost({
                  channelId: "ch_1",
                  fs: {
                    readFile: async (p) => FILES[p] ?? null,
                    pathsExist: async (ps) => ps.filter((p) => p in FILES),
                    searchIdentifier: async (q) => Object.entries(FILES)
                      .filter(([, text]) => text.includes(q))
                      .map(([path]) => ({ path, matches: [{ line: 2, column: 17, length: q.length, text: q }] })),
                  },
                  openLocation: (loc) => {
                    window.__lastNav = loc;
                    setTab({
                      tabId: "wsfile:ch_1:" + loc.relPath,
                      scope: "workspace",
                      botId: "",
                      botName: "Test",
                      channelId: "ch_1",
                      channelName: "Test",
                      relPath: loc.relPath,
                      fileName: loc.relPath.split("/").pop(),
                      jump: { line: loc.line, column: loc.column, highlight: true, nonce: Date.now() },
                    });
                  },
                });
                window.__openQo = () => setQo(true);
                return () => { unsub(); unregister(); };
              }, []);

              const goEntry = (e) => {
                if (!e) return;
                setTab({
                  tabId: "wsfile:ch_1:" + e.relPath,
                  scope: "workspace",
                  botId: "",
                  botName: "Test",
                  channelId: "ch_1",
                  channelName: "Test",
                  relPath: e.relPath,
                  fileName: e.relPath.split("/").pop(),
                  jump: { line: e.line, column: e.column, highlight: true, nonce: Date.now() },
                });
              };

              return React.createElement(
                "div",
                { style: { width: "760px", height: "460px", display: "flex", flexDirection: "column" } },
                React.createElement(FileEditorPane, {
                  tab,
                  hidden: false,
                  onClose: () => {},
                  onDirtyChange: () => {},
                  onSaved: async () => {},
                  onReference: () => {},
                  onBuffer: () => {},
                  onToast: () => {},
                  canGoBack: globalNavHistory.canGoBack,
                  canGoForward: globalNavHistory.canGoForward,
                  onNavigateBack: () => goEntry(globalNavHistory.back()),
                  onNavigateForward: () => goEntry(globalNavHistory.forward()),
                }),
                qo && React.createElement(QuickOpen, {
                  channel: { id: "ch_1", name: "Test", workspaceRoot: "/ws" },
                  recentPaths: [],
                  onOpen: (_ch, path, line, col) => {
                    window.__qoPicked = { path, line, col };
                  },
                  onClose: () => setQo(false),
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
      rollupOptions: {
        input: entry,
        output: { format: "iife", name: "CodeNavFixture" },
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

  const profile = await mkdtemp(join(tmpdir(), "haoagent-codenav-browser-"));
  const browser = spawn(
    chrome,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      pageUrl,
    ],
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
        // wait for browser
      }
      await delay(100);
    }
    const [port] = portFile.trim().split(/\r?\n/);
    const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{
      type: string;
      url: string;
      webSocketDebuggerUrl: string;
    }>;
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

    // Wait for Monaco editor mounted with workspace URI
    let ready = false;
    for (let i = 0; i < 60; i += 1) {
      ready = await evaluate<boolean>(
        `Boolean(window.__monaco && window.__monaco.editor.getEditors().length > 0 && window.__monaco.editor.getEditors()[0].getModel())`,
      );
      if (ready) break;
      await delay(100);
    }
    expect(ready).toBe(true);

    // 1. Trigger Reveal Definition (F12) on `greetUser` call at line 3, col 12
    const diag = await evaluate<Record<string, unknown>>(`
      (async () => {
        const ed = window.__monaco.editor.getEditors()[0];
        const m = ed.getModel();
        ed.setPosition({ lineNumber: 3, column: 12 });
        ed.focus();
        const word = m.getWordAtPosition({ lineNumber: 3, column: 12 });
        const act = ed.getAction("editor.action.revealDefinition");
        let err = null;
        try {
          if (act) await act.run();
          else ed.trigger("keyboard", "editor.action.revealDefinition", undefined);
        } catch (e) { err = String(e); }
        return {
          uri: m.uri.toString(),
          lang: m.getLanguageId(),
          word,
          hasAct: Boolean(act),
          err,
          lastNav: window.__lastNav ?? null,
        };
      })()
    `);

    let jumped = false;
    for (let i = 0; i < 40; i += 1) {
      jumped = await evaluate<boolean>(`Boolean(window.__lastNav && window.__lastNav.relPath === "src/callee.ts" && window.__lastNav.line === 2)`);
      if (jumped) break;
      await delay(100);
    }
    if (!jumped) {
      const after = await evaluate<Record<string, unknown>>(`({ lastNav: window.__lastNav ?? null, models: window.__monaco.editor.getModels().map(m => m.uri.toString()), pos: window.__monaco.editor.getEditors()[0]?.getPosition() })`);
      throw new Error("Definition jump failed. diag=" + JSON.stringify(diag) + " after=" + JSON.stringify(after));
    }
    expect(jumped).toBe(true);
    expect(await evaluate<boolean>(`window.__history.canGoBack`)).toBe(true);

    // 2. Navigate back returns to caller.ts
    await evaluate(`document.querySelector('[aria-label*="Back"], [aria-label*="返回"]')?.click()`);
    await delay(200);
    expect(await evaluate<string>(`document.querySelector('.file-pane-path')?.textContent ?? ""`)).toContain("src/caller.ts");
    expect(await evaluate<boolean>(`window.__history.canGoForward`)).toBe(true);

    // 3. QuickOpen #symbol search finds greetUser
    await evaluate(`window.__openQo()`);
    await delay(150);
    await evaluate(`
      (() => {
        const input = document.querySelector('input[role="combobox"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "#greetUser");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()
    `);
    let hasSymbolRow = false;
    for (let i = 0; i < 40; i += 1) {
      hasSymbolRow = await evaluate<boolean>(
        `Array.from(document.querySelectorAll(".quick-open-symbol-row")).some(el => (el.textContent || "").includes("greetUser"))`,
      );
      if (hasSymbolRow) break;
      await delay(100);
    }
    expect(hasSymbolRow).toBe(true);

    await evaluate(`document.querySelector(".quick-open-symbol-row")?.click()`);
    await delay(150);
    const picked = await evaluate<{ path: string; line: number } | null>(`window.__qoPicked ?? null`);
    expect(picked?.path).toBe("src/callee.ts");
    expect(picked?.line).toBe(2);

    socket.close();
  } finally {
    await closeBrowser(browser, exited, profile);
    server.close();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}, 60_000);
