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

// P0-1: read-only code files must open directly in read-only Monaco (not the highlight.js preview)
// so Ctrl+F, folding and navigation work without switching modes first.
it("opens a read-only code file in read-only Monaco with a working find widget", async (context) => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run FileEditorPane browser test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:file-editor-pane-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "file-editor-pane-fixture",
        resolveId(id) {
          if (id === entry) return join(root, "file-editor-pane-fixture.js");
        },
        load(id) {
          const expected = join(root, "file-editor-pane-fixture.js");
          if (id !== expected.replaceAll("\\", "/") && id !== expected) return;
          return `
            import React from "react";
            import "./src/test-setup.ts";
            import { createRoot } from "react-dom/client";
            import { ensureMonacoConfigured } from "./src/components/monaco-setup.ts";
            import { FileEditorPane } from "./src/components/FileEditorPane.tsx";

            window.__monaco = ensureMonacoConfigured();
            window.fetch = async (input) => {
              const url = String(typeof input === "string" ? input : input.url);
              if (url.includes("/api/v1/channels/ch_1/file")) {
                return new Response(JSON.stringify({
                  path: "src/readonly.ts",
                  name: "readonly.ts",
                  readonly: true,
                  readonlyReason: "scope-outside-workspace",
                  content: "export const answer = 42;\\nconsole.log(answer);\\n",
                }), { status: 200, headers: { "content-type": "application/json" } });
              }
              return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
            };
            const tab = {
              tabId: "wsfile:ch_1:src/readonly.ts",
              scope: "workspace",
              botId: "",
              botName: "Test",
              channelId: "ch_1",
              channelName: "Test",
              relPath: "src/readonly.ts",
              fileName: "readonly.ts",
              isPreview: false,
              isDirty: false,
            };
            const root = createRoot(document.querySelector("#app"));
            root.render(
              React.createElement(
                "div",
                { style: { width: "720px", height: "420px", display: "flex", flexDirection: "column" } },
                React.createElement(FileEditorPane, {
                  tab,
                  hidden: false,
                  onClose: () => {},
                  onDirtyChange: () => {},
                  onSaved: async () => {},
                  onReference: () => {},
                  onBuffer: () => {},
                  onToast: () => {},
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
        output: { format: "iife", name: "FileEditorPaneFixture" },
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
  const port = typeof address === "object" && address ? address.port : 0;

  const profile = await mkdtemp(join(tmpdir(), "haoagent-file-pane-"));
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
    const deadline = Date.now() + 30_000;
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
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
      const id = typeof msg.id === "number" ? msg.id : undefined;
      if (id !== undefined && pending.has(id)) {
        pending.get(id)!(msg);
        pending.delete(id);
      }
    });
    const call = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const id = nextId++;
        pending.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params }));
      });
    const evaluate = async (expression: string) => {
      const res = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      return (res.result as { result?: { value?: unknown } } | undefined)?.result?.value;
    };
    await call("Runtime.enable");

    let mounted = false;
    for (let i = 0; i < 120; i++) {
      mounted = Boolean(await evaluate(`Boolean(window.__monaco?.editor?.getEditors?.().length && document.querySelector(".file-monaco-editor .monaco-editor .view-lines"))`));
      if (mounted) break;
      await delay(100);
    }
    expect(mounted).toBe(true);

    const state = await evaluate(`({
      monacoEditors: window.__monaco.editor.getEditors().length,
      readOnly: window.__monaco.editor.getEditors()[0].getOption(window.__monaco.editor.EditorOption.readOnly),
      hasHighlightPreview: Boolean(document.querySelector(".code-lines")),
      activeModeText: document.querySelector(".mode-segmented button.active")?.textContent ?? "",
    })`);
    expect(state).toMatchObject({ monacoEditors: 1, readOnly: true, hasHighlightPreview: false });

    // The theme must define widget.shadow as a valid hex color; an invalid value falls back to Color.red (#ff0000).
    const widgetShadow = await evaluate(`(() => {
      const css = Array.from(document.querySelectorAll("style")).map((el) => el.textContent || "").join("\\n");
      const match = css.match(/--vscode-widget-shadow:\\s*([^;]+);/);
      return match ? match[1].trim() : "";
    })()`);
    expect(String(widgetShadow)).not.toBe("");
    expect(String(widgetShadow)).not.toMatch(/(?:#ff0000|255,\\s*0,\\s*0)/i);

    await evaluate(`window.__monaco.editor.getEditors()[0].focus()`);
    await call("Input.dispatchKeyEvent", { type: "keyDown", key: "f", code: "KeyF", windowsVirtualKeyCode: 70, modifiers: 2 });
    await call("Input.dispatchKeyEvent", { type: "keyUp", key: "f", code: "KeyF", windowsVirtualKeyCode: 70, modifiers: 2 });
    let findVisible = false;
    for (let i = 0; i < 40; i++) {
      findVisible = Boolean(await evaluate(`Boolean(document.querySelector(".file-monaco-editor .find-widget.visible"))`));
      if (findVisible) break;
      await delay(50);
    }
    expect(findVisible).toBe(true);
    ws.close();
  } finally {
    await closeBrowser(browser, exited, profile);
    server.close();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}, 90_000);
