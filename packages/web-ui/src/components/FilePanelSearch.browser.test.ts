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

// P0-2b: real Chromium test for the Inspector Combined Search (Files + Text).
it("searches files and text together, applies options/scope, cancels stale requests, opens matches and stays inside a narrow inspector", async (context) => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run FilePanelSearch browser test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:file-panel-search-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "file-panel-search-fixture",
        resolveId(id) {
          if (id === entry) return join(root, "file-panel-search-fixture.js");
        },
        load(id) {
          const expected = join(root, "file-panel-search-fixture.js");
          if (id !== expected.replaceAll("\\", "/") && id !== expected) return;
          return `
            import React, { useRef, useState } from "react";
            import "./src/test-setup.ts";
            import i18n from "i18next";
            import { createRoot } from "react-dom/client";
            import { FilePanelSearch } from "./src/components/FilePanelSearch.tsx";
            import { FileTreeMenu } from "./src/components/FileTreeMenu.tsx";

            window.__mode = "ok";
            window.__setMode = (mode) => { window.__mode = mode; };
            window.__requests = [];
            window.__opened = null;
            const json = (data, status = 200) => new Response(JSON.stringify(data), {
              status,
              headers: { "content-type": "application/json" },
            });
            const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
            window.fetch = async (input, init = {}) => {
              const url = String(typeof input === "string" ? input : input.url);
              if (url.includes("/files/list")) {
                return json({
                  channelId: "ch_1",
                  files: [
                    { path: "src/App.tsx", name: "App.tsx" },
                    { path: "src/NeedleHelper.tsx", name: "NeedleHelper.tsx" },
                    { path: "src/components/NeedlePanel.tsx", name: "NeedlePanel.tsx" },
                    { path: "src/components/FilePanelSearch.tsx", name: "FilePanelSearch.tsx" },
                    { path: "docs/guide.md", name: "guide.md" },
                  ],
                  truncated: false,
                });
              }
              if (url.includes("/files/search")) {
                const body = JSON.parse(init.body || "{}");
                const record = { body, aborted: false };
                window.__requests.push(record);
                if (init.signal) init.signal.addEventListener("abort", () => { record.aborted = true; });
                const mode = window.__mode;
                if (mode === "pending") return new Promise(() => {});
                if (mode === "race") {
                  if (body.query === "a") {
                    await sleep(700);
                    return json({
                      channelId: "ch_1",
                      files: [{ path: "src/Stale.tsx", matches: [{ line: 1, column: 1, length: 5, text: "STALE result" }] }],
                      totalMatches: 1, truncated: false, timedOut: false, engine: "fallback", maxResults: 500, durationMs: 10,
                    });
                  }
                  await sleep(40);
                  return json({
                    channelId: "ch_1",
                    files: [{ path: "src/Fresh.tsx", matches: [{ line: 2, column: 1, length: 5, text: "FRESH result" }] }],
                    totalMatches: 1, truncated: false, timedOut: false, engine: "fallback", maxResults: 500, durationMs: 10,
                  });
                }
                if (mode === "fail") return json({ error: "boom" }, 500);
                if (mode === "truncated") {
                  return json({
                    channelId: "ch_1", files: [], totalMatches: 0, truncated: true, timedOut: true,
                    engine: "fallback", degradeReason: "remote", maxResults: 5, durationMs: 10,
                  });
                }
                if (body.scopePath) {
                  return json({
                    channelId: "ch_1",
                    files: [{ path: body.scopePath + "/NeedlePanel.tsx", matches: [{ line: 1, column: 1, length: 6, text: "needle scoped" }] }],
                    totalMatches: 1, truncated: false, timedOut: false, engine: "ripgrep", maxResults: 500, durationMs: 1,
                  });
                }
                if (body.regex) {
                  return json({
                    channelId: "ch_1",
                    files: [{ path: "src/App.tsx", matches: [{ line: 12, column: 7, length: 6, text: "  use NEEDLE here" }] }],
                    totalMatches: 1, truncated: false, timedOut: false, engine: "ripgrep", maxResults: 500, durationMs: 1,
                  });
                }
                if (body.caseSensitive) {
                  return json({
                    channelId: "ch_1",
                    files: [{ path: "src/App.tsx", matches: [{ line: 9, column: 1, length: 6, text: "return Needle();" }] }],
                    totalMatches: 1, truncated: false, timedOut: false, engine: "ripgrep", maxResults: 500, durationMs: 1,
                  });
                }
                return json({
                  channelId: "ch_1",
                  files: [{
                    path: "src/App.tsx",
                    matches: [
                      { line: 3, column: 7, length: 6, text: "const needle = 1;" },
                      { line: 9, column: 1, length: 6, text: "needle();" },
                    ],
                  }],
                  totalMatches: 2, truncated: false, timedOut: false,
                  engine: "fallback", degradeReason: "ripgrep_missing", maxResults: 500, durationMs: 3,
                });
              }
              return json({});
            };

            const channel = {
              id: "ch_1", type: "dm", name: "Test Session", masterBotId: null, memberBotIds: [],
              workspaceRoot: "/tmp/ws", maxHops: 1,
            };

            function Harness() {
              const [query, setQuery] = useState("");
              const [scope, setScope] = useState("");
              const [menuOpen, setMenuOpen] = useState(true);
              const inputRef = useRef(null);
              return React.createElement(
                "div",
                { style: { width: "260px", height: "620px", display: "flex", flexDirection: "column", overflow: "hidden", fontFamily: "sans-serif" } },
                React.createElement(FilePanelSearch, {
                  channel,
                  query,
                  onQueryChange: setQuery,
                  scopePath: scope,
                  onClearScope: () => setScope(""),
                  inputRef,
                  sourceKey: "project:ch_1",
                  onOpenMatch: (path, line, column) => { window.__opened = { path, line, column }; },
                }),
                menuOpen
                  ? React.createElement(FileTreeMenu, {
                      target: { x: 120, y: 160, node: { name: "components", path: "src/components", type: "dir" } },
                      onClose: () => setMenuOpen(false),
                      onAction: () => {},
                      onOpen: () => {},
                      onCopy: () => {},
                      managed: false,
                      onSearchInFolder: () => {
                        setMenuOpen(false);
                        setScope("src/components");
                        requestAnimationFrame(() => inputRef.current?.focus());
                      },
                    })
                  : null,
              );
            }
            const root = createRoot(document.querySelector("#app"));
            root.render(React.createElement(Harness));
            window.__changeLang = (lang) => i18n.changeLanguage(lang);
          `;
        },
      },
    ],
    build: {
      write: false,
      minify: false,
      rollupOptions: {
        input: entry,
        output: { format: "iife", name: "FilePanelSearchFixture" },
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

  const profile = await mkdtemp(join(tmpdir(), "haoagent-file-panel-search-"));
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
    const waitFor = async (expression: string, timeoutMs = 6000) => {
      const until = Date.now() + timeoutMs;
      while (Date.now() < until) {
        if (await evaluate(expression)) return true;
        await delay(50);
      }
      return false;
    };
    const pressKey = async (key: string, code: string, keyCode: number) => {
      await call("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: keyCode });
      await call("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode });
    };
    const setInput = async (selector: string, value: string) => {
      await evaluate(`(() => {
        const input = document.querySelector(${JSON.stringify(selector)});
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, ${JSON.stringify(value)});
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
    };
    const lastRequest = () => evaluate(`window.__requests[window.__requests.length - 1]`);
    await call("Runtime.enable");

    // 1. Find in Folder from the file tree context menu sets the scope chip and focuses the search box.
    expect(await waitFor(`Boolean(document.querySelector(".file-tree-menu"))`)).toBe(true);
    const menuLabels = await evaluate(`Array.from(document.querySelectorAll(".file-tree-menu .sidebar-context-label")).map(el => el.textContent)`);
    expect(menuLabels).toContain("在此文件夹中搜索");
    await evaluate(`Array.from(document.querySelectorAll(".file-tree-menu button")).find(b => b.textContent.includes("在此文件夹中搜索"))?.click()`);
    expect(await waitFor(`Boolean(document.querySelector(".ins-search-scope")) && document.activeElement === document.querySelector(".ins-search-pill input")`)).toBe(true);
    const scopeState = await evaluate(`({
      chip: document.querySelector(".ins-search-scope-label")?.textContent,
      focused: document.activeElement === document.querySelector(".ins-search-pill input"),
      menuClosed: !document.querySelector(".file-tree-menu"),
      placeholder: document.querySelector(".ins-search-pill input")?.placeholder,
    })`);
    expect(scopeState).toEqual({
      chip: "范围：src/components",
      focused: true,
      menuClosed: true,
      placeholder: "搜索文件与内容",
    });

    // 2. Typing runs one debounced text search scoped to the folder and loads file names.
    await setInput(".ins-search-pill input", "needle");
    expect(await waitFor(`Boolean(document.querySelector('.ins-search-section[data-section="text"] .ins-search-match'))`)).toBe(true);
    expect(await waitFor(`Boolean(document.querySelector('.ins-search-section[data-section="files"] .ins-search-file-row'))`)).toBe(true);
    const scopedRequest = await lastRequest();
    expect(scopedRequest).toMatchObject({ body: { query: "needle", scopePath: "src/components" }, aborted: false });
    const scopedResult = await evaluate(`({
      files: Array.from(document.querySelectorAll('.ins-search-section[data-section="files"] .ins-search-file-path')).map(el => el.textContent),
      textPaths: Array.from(document.querySelectorAll(".ins-search-group-path")).map(el => el.textContent),
      hit: document.querySelector(".ins-search-hit")?.textContent,
      line: document.querySelector(".ins-search-line")?.textContent,
      searchCalls: window.__requests.length,
    })`);
    expect(scopedResult).toEqual({
      files: ["src/components/NeedlePanel.tsx"],
      textPaths: ["src/components/NeedlePanel.tsx"],
      hit: "needle",
      line: "1",
      searchCalls: 1,
    });

    // 3. Clearing the scope chip and typing a new query runs an unscoped search ("needle" stays and results update).
    await evaluate(`document.querySelector(".ins-search-scope .ins-search-mini-btn")?.click()`);
    expect(await waitFor(`!document.querySelector(".ins-search-scope")`)).toBe(true);
    await setInput(".ins-search-pill input", "needle ");
    expect(await waitFor(`window.__requests.length >= 2 && window.__requests[window.__requests.length - 1].body.query === "needle" && !window.__requests[window.__requests.length - 1].body.scopePath`)).toBe(true);
    expect(await waitFor(`document.querySelector(".ins-search-group-path")?.textContent === "src/App.tsx"`)).toBe(true);
    const combined = await evaluate(`({
      files: Array.from(document.querySelectorAll('.ins-search-section[data-section="files"] .ins-search-file-path')).map(el => el.textContent),
      lines: Array.from(document.querySelectorAll(".ins-search-line")).map(el => el.textContent),
      hits: Array.from(document.querySelectorAll(".ins-search-hit")).map(el => el.textContent),
      degraded: document.querySelector(".ins-search-degraded")?.textContent,
      count: document.querySelector('.ins-search-section[data-section="text"] .ins-search-count')?.textContent,
    })`);
    expect(combined).toEqual({
      files: ["src/NeedleHelper.tsx", "src/components/NeedlePanel.tsx"],
      lines: ["3", "9"],
      hits: ["needle", "needle"],
      degraded: "未找到 ripgrep，已使用内置扫描（速度较慢）",
      count: "2",
    });

    // 4. Clicking a match opens the file at line:column; clicking a Files row opens the file without a location.
    await evaluate(`document.querySelectorAll(".ins-search-match")[1]?.click()`);
    expect(await evaluate(`window.__opened`)).toEqual({ path: "src/App.tsx", line: 9, column: 1 });
    await evaluate(`window.__opened = null`);
    await evaluate(`document.querySelector(".ins-search-file-row")?.click()`);
    expect(await evaluate(`window.__opened`)).toEqual({ path: "src/NeedleHelper.tsx" });
    await evaluate(`window.__opened = null`);

    // 5. Collapsing a file group hides its matches and expanding restores them.
    await evaluate(`document.querySelector(".ins-search-group-head")?.click()`);
    expect(await evaluate(`document.querySelectorAll(".ins-search-match").length`)).toBe(0);
    expect(await evaluate(`document.querySelector(".ins-search-group-head")?.getAttribute("aria-expanded")`)).toBe("false");
    await evaluate(`document.querySelector(".ins-search-group-head")?.click()`);
    expect(await evaluate(`document.querySelectorAll(".ins-search-match").length`)).toBe(2);

    // 6. Options: case-sensitive, regex, include/exclude globs are sent and applied.
    await evaluate(`document.querySelector(".ins-search-mini-btn[aria-controls]")?.click()`);
    expect(await waitFor(`Boolean(document.querySelector(".ins-search-options"))`)).toBe(true);
    await evaluate(`document.querySelector('.ins-search-toggle[data-option="case"]')?.click()`);
    await setInput(".ins-search-pill input", "Needle");
    expect(await waitFor(`Boolean(window.__requests.find(r => r.body.query === "Needle" && r.body.caseSensitive === true))`)).toBe(true);
    expect(await waitFor(`document.querySelector(".ins-search-match .ins-search-snippet")?.textContent?.includes("return Needle();")`)).toBe(true);
    await evaluate(`document.querySelector('.ins-search-toggle[data-option="regex"]')?.click()`);
    await setInput(".ins-search-pill input", "ne+dle");
    expect(await waitFor(`Boolean(window.__requests.find(r => r.body.query === "ne+dle" && r.body.regex === true))`)).toBe(true);
    expect(await waitFor(`document.querySelector(".ins-search-match .ins-search-hit")?.textContent === "NEEDLE"`)).toBe(true);
    await evaluate(`document.querySelector('.ins-search-toggle[data-option="case"]')?.click()`);
    await evaluate(`document.querySelector('.ins-search-toggle[data-option="word"]')?.click()`);
    await setInput(".ins-search-glob[aria-label=\"包含的 glob 过滤\"]", "*.ts, src/**");
    await setInput(".ins-search-glob[aria-label=\"排除的 glob 过滤\"]", "*.md");
    expect(await waitFor(`Boolean(window.__requests.find(r => r.body.query === "ne+dle" && r.body.caseSensitive === undefined && r.body.regex === true && r.body.wholeWord === true && Array.isArray(r.body.include) && r.body.include.length === 2 && r.body.exclude?.[0] === "*.md"))`)).toBe(true);
    const pressed = await evaluate(`Array.from(document.querySelectorAll(".ins-search-toggle")).map(el => el.getAttribute("aria-pressed"))`);
    expect(pressed).toEqual(["false", "true", "true"]);

    // 7. Request race: a slow older search is aborted and its late response is never rendered.
    await evaluate(`(() => {
      document.querySelector('.ins-search-toggle[data-option="word"]')?.click();
      document.querySelector('.ins-search-toggle[data-option="regex"]')?.click();
      const includes = document.querySelectorAll(".ins-search-glob");
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      for (const input of includes) {
        setter.call(input, "");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
    })()`);
    await evaluate(`window.__setMode("race")`);
    await setInput(".ins-search-pill input", "a");
    await delay(350);
    expect(await waitFor(`window.__requests.some(r => r.body.query === "a")`)).toBe(true);
    await setInput(".ins-search-pill input", "ab");
    expect(await waitFor(`document.querySelector(".ins-search-group-path")?.textContent === "src/Fresh.tsx"`)).toBe(true);
    await delay(800);
    const raceState = await evaluate(`({
      group: document.querySelector(".ins-search-group-path")?.textContent,
      staleAborted: window.__requests.find(r => r.body.query === "a")?.aborted,
      staleGone: !document.body.textContent.includes("STALE result"),
    })`);
    expect(raceState).toEqual({ group: "src/Fresh.tsx", staleAborted: true, staleGone: true });

    // 8. Loading state while a search is pending.
    await evaluate(`window.__setMode("pending")`);
    await setInput(".ins-search-pill input", "pending-query");
    expect(await waitFor(`(document.querySelector(".ins-search-loading")?.textContent ?? "") === "正在搜索…"`)).toBe(true);

    // 9. Error state with retry; truncated/timed-out/remote notices.
    await evaluate(`window.__setMode("fail")`);
    await setInput(".ins-search-pill input", "fail-query");
    expect(await waitFor(`(document.querySelector('.ins-search-section[data-section="text"] [role="alert"]')?.textContent ?? "").includes("搜索失败")`)).toBe(true);
    await evaluate(`window.__setMode("truncated")`);
    await evaluate(`document.querySelector('.ins-search-section[data-section="text"] [role="alert"] button')?.click()`);
    expect(await waitFor(`Boolean(document.querySelector(".ins-search-notice"))`)).toBe(true);
    const notices = await evaluate(`Array.from(document.querySelectorAll(".ins-search-notice")).map(el => el.textContent)`);
    expect(notices).toEqual([
      "搜索超时，结果可能不完整",
      "结果过多，仅显示前 5 条匹配，请缩小范围",
      "远程工作区使用内置扫描（速度较慢）",
    ]);

    // 10. Escape clears the query and hides results; layout stays inside a 260px inspector in both locales.
    await evaluate(`document.querySelector(".ins-search-pill input")?.focus()`);
    await pressKey("Escape", "Escape", 27);
    expect(await waitFor(`!document.querySelector(".ins-search-results") && document.querySelector(".ins-search-pill input")?.value === ""`)).toBe(true);
    await evaluate(`window.__setMode("ok")`);
    await setInput(".ins-search-pill input", "needle");
    expect(await waitFor(`Boolean(document.querySelector(".ins-search-match"))`)).toBe(true);
    await evaluate(`window.__changeLang("en-US")`);
    expect(await waitFor(`document.querySelector(".ins-search-pill input")?.placeholder === "Search files and contents"`)).toBe(true);
    const layout = (await evaluate(`(() => {
      const container = document.querySelector('[data-testid="file-panel-search"]');
      const rect = container.getBoundingClientRect();
      const rows = Array.from(container.querySelectorAll(".ins-search-group-head, .ins-search-match, .ins-search-file-row"));
      const overflowRows = rows.filter(row => row.scrollWidth > row.clientWidth + 1).length;
      const textSection = document.querySelector('.ins-search-section[data-section="text"]');
      return {
        width: Math.round(rect.width),
        containerOverflow: container.scrollWidth > container.clientWidth + 1,
        pageOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        overflowRows,
        groupCount: textSection?.querySelector(".ins-search-group-count")?.textContent,
        matchTitle: document.querySelector(".ins-search-match")?.getAttribute("title"),
      };
    })()`)) as {
      width: number;
      containerOverflow: boolean;
      pageOverflow: boolean;
      overflowRows: number;
      groupCount: string | null;
      matchTitle: string | null;
    };
    expect(layout.width).toBeLessThanOrEqual(260);
    expect(layout.containerOverflow).toBe(false);
    expect(layout.pageOverflow).toBe(false);
    expect(layout.overflowRows).toBe(0);
    expect(layout.groupCount).toBe("2 matches");
    expect(String(layout.matchTitle)).toContain("Open src/App.tsx at line");

    // 11. English notices and empty state copy.
    await evaluate(`window.__setMode("truncated")`);
    await setInput(".ins-search-pill input", "needle x");
    expect(await waitFor(`(document.querySelector(".ins-search-notice")?.textContent ?? "").includes("timed out")`)).toBe(true);
    const englishNotices = (await evaluate(`Array.from(document.querySelectorAll(".ins-search-notice")).map(el => el.textContent)`)) as string[];
    expect(englishNotices[1]).toContain("Too many matches");
    expect(englishNotices[2]).toContain("Remote workspace");

    ws.close();
  } finally {
    await closeBrowser(browser, exited, profile);
    server.close();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}, 120_000);
