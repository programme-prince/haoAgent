import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { expect, it } from "vitest";

const require = createRequire(import.meta.url);
const wasmDir = join(dirname(require.resolve("@vscode/tree-sitter-wasm/package.json")), "wasm");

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

it("lazily loads Python Tree-sitter WASM in a Worker and jumps cross-file in Chromium", async (context) => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run TreeSitter browser test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:ts-wasm-fixture";
  const patchPlugin = {
    name: "patch-tree-sitter-worker-url",
    transform(code: string, id: string) {
      const cleanId = id.split("?")[0] ?? id;
      if (!/[\\/]@vscode[\\/]tree-sitter-wasm[\\/]wasm[\\/]tree-sitter\.js$/.test(cleanId)) return null;
      const replaced = code.replace(
        /throw (?:new )?Error\(['"]Unable to determine script URL['"]\);/,
        "return (typeof self !== 'undefined' && self.location ? self.location.href : undefined);",
      );
      return replaced === code ? null : { code: replaced, map: null };
    },
  };
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    worker: { format: "es", plugins: () => [patchPlugin] },
    plugins: [
      patchPlugin,
      {
        name: "ts-wasm-fixture",
        resolveId(id) {
          if (id === entry) return join(root, "ts-wasm-fixture.js");
        },
        load(id) {
          const expected = join(root, "ts-wasm-fixture.js");
          if (id !== expected.replaceAll("\\", "/") && id !== expected) return;
          return `
            import React, { useEffect, useState } from "react";
            import "./src/test-setup.ts";
            import { createRoot } from "react-dom/client";
            import { ensureMonacoConfigured } from "./src/components/monaco-setup.ts";
            import { ensureCodeNavigationProviders, ensureTreeSitterNavRegistered, registerWorkspaceNavHost } from "./src/code-nav/index.ts";
            import { FileEditorPane } from "./src/components/FileEditorPane.tsx";

            const FILES = {
              "pkg/main.py": "from .helper import format_greeting\\n\\ndef run():\\n    return format_greeting('hao')\\n",
              "pkg/helper.py": "# Format greeting\\ndef format_greeting(name):\\n    return 'hi ' + name\\n",
            };

            const monaco = ensureMonacoConfigured();
            ensureTreeSitterNavRegistered();
            ensureCodeNavigationProviders(monaco);
            window.__monaco = monaco;

            window.fetch = async (input, init) => {
              const url = String(typeof input === "string" ? input : input.url);
              if (url.includes("/tree-sitter/")) return origFetch(input, init);
              if (url.includes("/files/exists")) {
                const body = JSON.parse(String(init?.body ?? "{}"));
                return new Response(JSON.stringify({ channelId: "ch_1", existing: (body.paths ?? []).filter((p) => p in FILES) }), { status: 200, headers: { "content-type": "application/json" } });
              }
              if (url.includes("/file?")) {
                const u = new URL(url);
                const relPath = u.searchParams.get("path") || "";
                return new Response(JSON.stringify({ path: relPath, name: relPath.split("/").pop(), readonly: false, content: FILES[relPath] || "" }), { status: 200, headers: { "content-type": "application/json" } });
              }
              return origFetch(input, init);
            };
            const origFetch = globalThis.fetch.bind(globalThis);

            function App() {
              const [tab, setTab] = useState({
                tabId: "wsfile:ch_1:pkg/main.py",
                scope: "workspace",
                botId: "",
                botName: "Test",
                channelId: "ch_1",
                channelName: "Test",
                relPath: "pkg/main.py",
                fileName: "main.py",
              });
              useEffect(() => registerWorkspaceNavHost({
                channelId: "ch_1",
                fs: {
                  readFile: async (p) => FILES[p] ?? null,
                  pathsExist: async (ps) => ps.filter((p) => p in FILES),
                  searchIdentifier: async () => [],
                },
                openLocation: (loc) => {
                  window.__pyJump = loc;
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
              }), []);
              return React.createElement(
                "div",
                { style: { width: "760px", height: "420px", display: "flex", flexDirection: "column" } },
                React.createElement(FileEditorPane, {
                  tab, hidden: false, onClose: () => {}, onDirtyChange: () => {}, onSaved: async () => {},
                  onReference: () => {}, onBuffer: () => {}, onToast: () => {},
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
      rollupOptions: {
        input: entry,
        output: { format: "es" },
      },
    },
  });

  const bundle = Array.isArray(output) ? output[0] : output;
  if (!("output" in bundle)) throw new Error("Expected Vite build output bundle");
  const assets = new Map<string, string | Uint8Array>();
  for (const item of bundle.output) {
    assets.set(`/${item.fileName}`, item.type === "chunk" ? item.code : item.source);
  }
  const entryChunk = bundle.output.find((c): c is Extract<typeof c, { type: "chunk" }> => c.type === "chunk" && c.isEntry);
  const css = bundle.output
    .filter((c): c is Extract<typeof c, { type: "asset" }> => c.type === "asset" && c.fileName.endsWith(".css"))
    .map((c) => String(c.source))
    .join("\n");
  const html = `<!doctype html><html><head><script>window.__HAOAGENT_API__="http://127.0.0.1:18790";</script><style>${css}</style></head><body><div id="app"></div><script type="module" src="/${entryChunk?.fileName}"></script></body></html>`;

  const requestedWasm: string[] = [];
  const server = createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    if (pathname.startsWith("/tree-sitter/")) {
      const name = pathname.slice("/tree-sitter/".length);
      const filePath = join(wasmDir, name);
      if (existsSync(filePath)) {
        requestedWasm.push(name);
        res.writeHead(200, { "content-type": "application/wasm" });
        void readFile(filePath).then((buf) => res.end(buf));
        return;
      }
      res.writeHead(404);
      res.end();
      return;
    }
    const asset = assets.get(pathname);
    if (asset !== undefined) {
      const ct = pathname.endsWith(".js")
        ? "application/javascript; charset=utf-8"
        : pathname.endsWith(".css")
          ? "text/css; charset=utf-8"
          : "application/octet-stream";
      res.writeHead(200, { "content-type": ct });
      res.end(asset);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Server failed to bind");
  const pageUrl = `http://127.0.0.1:${address.port}/`;

  const profile = await mkdtemp(join(tmpdir(), "haoagent-treesitter-browser-"));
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

    await send("Runtime.enable");
    const consoleErrors: string[] = [];
    socket.addEventListener("message", (ev: MessageEvent) => {
      try {
        const data = JSON.parse(String(ev.data)) as { method?: string; params?: { type?: string; args?: Array<{ value?: unknown; description?: string }> } };
        if (data.method === "Runtime.consoleAPICalled" && data.params?.type === "error") {
          consoleErrors.push((data.params.args ?? []).map((a) => String(a.description ?? a.value ?? "")).join(" "));
        }
        if (data.method === "Runtime.exceptionThrown") {
          consoleErrors.push(JSON.stringify(data.params));
        }
      } catch {
        // ignore
      }
    });

    let ready = false;
    for (let i = 0; i < 60; i += 1) {
      ready = await evaluate<boolean>(`Boolean(window.__monaco && window.__monaco.editor.getEditors()[0]?.getModel())`);
      if (ready) break;
      await delay(100);
    }
    expect(ready).toBe(true);

    // Trigger definition jump on Python call `format_greeting('hao')` at line 4, col 14
    await evaluate(`
      (() => {
        const ed = window.__monaco.editor.getEditors()[0];
        ed.setPosition({ lineNumber: 4, column: 14 });
        ed.focus();
        ed.trigger("keyboard", "editor.action.revealDefinition", undefined);
      })()
    `);

    let jumped = false;
    for (let i = 0; i < 60; i += 1) {
      jumped = await evaluate<boolean>(`Boolean(window.__pyJump && window.__pyJump.relPath === "pkg/helper.py" && window.__pyJump.line === 2)`);
      if (jumped) break;
      await delay(100);
    }
    if (!jumped) {
      throw new Error("Python jump failed. requestedWasm=" + JSON.stringify(requestedWasm) + " pyJump=" + JSON.stringify(await evaluate("window.__pyJump ?? null")) + " consoleErrors=" + JSON.stringify(consoleErrors));
    }
    expect(jumped).toBe(true);
    // Only core + python grammar should have been fetched lazily (not rust/go/cpp/etc.).
    expect(requestedWasm).toContain("tree-sitter.wasm");
    expect(requestedWasm).toContain("tree-sitter-python.wasm");
    expect(requestedWasm).not.toContain("tree-sitter-rust.wasm");
    expect(requestedWasm).not.toContain("tree-sitter-cpp.wasm");

    socket.close();
  } finally {
    await closeBrowser(browser, exited, profile);
    server.close();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}, 90_000);
