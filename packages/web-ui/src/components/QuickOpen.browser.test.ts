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

// P0-2a: real Chromium test for Ctrl+P Quick Open (loading, error/retry, empty, ranking, keyboard nav, :line:col, zh/en).
it("opens Quick Open with Ctrl+P and supports filtering, keyboard navigation, :line:col jump, states and i18n", async (context) => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run Quick Open browser test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const appSource = await readFile(join(root, "src/App.tsx"), "utf8");
  expect(appSource).not.toContain("quick-open-trigger");
  expect(appSource).not.toContain("quickOpen.buttonLabel");
  const entry = "virtual:quick-open-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "quick-open-fixture",
        resolveId(id) {
          if (id === entry) return join(root, "quick-open-fixture.js");
        },
        load(id) {
          const expected = join(root, "quick-open-fixture.js");
          if (id !== expected.replaceAll("\\", "/") && id !== expected) return;
          return `
            import React from "react";
            import "./src/test-setup.ts";
            import i18n from "i18next";
            import { createRoot } from "react-dom/client";
            import { QuickOpen, useQuickOpen } from "./src/components/QuickOpen.tsx";
            import { ShortcutsSettings } from "./src/components/ShortcutsSettings.tsx";
            import { cloneDefaultKeyboardShortcuts, mergeKeyboardShortcuts } from "@haoagent/shared";

            window.__mode = "ok";
            window.__setMode = (mode) => { window.__mode = mode; };
            window.__fetchCount = 0;
            window.fetch = async (input) => {
              const url = String(typeof input === "string" ? input : input.url);
              if (url.includes("/api/v1/channels/ch_1/files/list")) {
                window.__fetchCount += 1;
                if (window.__mode === "pending") return new Promise(() => {});
                if (window.__mode === "fail") {
                  return new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "content-type": "application/json" } });
                }
                return new Response(JSON.stringify({
                  channelId: "ch_1",
                  files: [
                    { path: "src/App.tsx", name: "App.tsx" },
                    { path: "src/components/QuickOpen.tsx", name: "QuickOpen.tsx" },
                    { path: "docs/app-guide.md", name: "app-guide.md" },
                  ],
                  truncated: window.__mode === "truncated",
                }), { status: 200, headers: { "content-type": "application/json" } });
              }
              return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
            };
            const channel = {
              id: "ch_1", type: "dm", name: "Test Session", masterBotId: null, memberBotIds: [],
              workspaceRoot: "/tmp/ws", maxHops: 1,
            };
            function SettingsHarness({ preferences, onSave }) {
              return React.createElement(ShortcutsSettings, {
                preferences,
                onSave,
                onToast: (msg) => { window.__shortcutToast = msg; },
              });
            }
            function Harness() {
              const [shortcutPrefs, setShortcutPrefs] = React.useState(cloneDefaultKeyboardShortcuts());
              const qo = useQuickOpen(shortcutPrefs);
              const onSaveShortcuts = async (patch) => {
                setShortcutPrefs((previous) => mergeKeyboardShortcuts(previous, patch));
              };
              return React.createElement(
                "div",
                null,
                React.createElement("footer", { className: "statusbar" },
                  React.createElement("div", { className: "status-group" })),
                React.createElement("div", { id: "shortcuts-settings" },
                  React.createElement(SettingsHarness, { preferences: shortcutPrefs, onSave: onSaveShortcuts })),
                React.createElement("button", { id: "open", type: "button", onClick: qo.show }, "open"),
                qo.open
                  ? React.createElement(QuickOpen, {
                      channel,
                      recentPaths: ["docs/app-guide.md"],
                      onOpen: (ch, path, line, column) => {
                        window.__openedResult = { channelId: ch.id, path, line, column };
                      },
                      onClose: qo.close,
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
        output: { format: "iife", name: "QuickOpenFixture" },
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

  const profile = await mkdtemp(join(tmpdir(), "haoagent-quick-open-"));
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
    const waitFor = async (expression: string, timeoutMs = 5000) => {
      const until = Date.now() + timeoutMs;
      while (Date.now() < until) {
        if (await evaluate(expression)) return true;
        await delay(50);
      }
      return false;
    };
    const pressCtrlP = async () => {
      await call("Input.dispatchKeyEvent", { type: "keyDown", key: "p", code: "KeyP", windowsVirtualKeyCode: 80, modifiers: 2 });
      await call("Input.dispatchKeyEvent", { type: "keyUp", key: "p", code: "KeyP", windowsVirtualKeyCode: 80, modifiers: 2 });
    };
    const pressCtrlShiftY = async () => {
      await call("Input.dispatchKeyEvent", { type: "keyDown", key: "Y", code: "KeyY", windowsVirtualKeyCode: 89, modifiers: 10 });
      await call("Input.dispatchKeyEvent", { type: "keyUp", key: "Y", code: "KeyY", windowsVirtualKeyCode: 89, modifiers: 10 });
    };
    const focusQuickOpenRowControl = () => evaluate(`(() => {
      const row = Array.from(document.querySelectorAll("#shortcuts-settings .shortcut-row"))
        .find((el) => (el.textContent ?? "").includes("打开文件（快速打开）"));
      const btn = row?.querySelector(".shortcut-recorder-btn");
      if (!btn) return false;
      btn.focus();
      btn.click();
      return true;
    })()`);
    const quickOpenRowText = `Array.from(document.querySelectorAll("#shortcuts-settings .shortcut-row")).filter((el) => (el.textContent ?? "").includes("打开文件（快速打开）")).map((el) => el.textContent ?? "")`;
    const pressKey = async (key: string, code: string, keyCode: number) => {
      await call("Input.dispatchKeyEvent", {
        type: "keyDown", key, code, windowsVirtualKeyCode: keyCode,
        ...(key === "Enter" ? { text: "\r" } : {}),
      });
      await call("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode });
    };
    const setInput = async (value: string) => {
      await evaluate(`(() => {
        const input = document.querySelector(".quick-open input");
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, ${JSON.stringify(value)});
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      await delay(50);
    };
    await call("Runtime.enable");

    expect(await waitFor(`Boolean(document.querySelector("#open"))`)).toBe(true);

    // The status bar keeps its other controls without the removed Quick Open button.
    const statusbar = await evaluate(`({
      trigger: Boolean(document.querySelector(".statusbar .quick-open-trigger")),
      legacyLabel: Array.from(document.querySelectorAll(".statusbar *")).some((el) => (el.textContent ?? "").includes("打开文件 Ctrl+P")),
    })`);
    expect(statusbar).toEqual({ trigger: false, legacyLabel: false });

    // The global shortcut is discoverable by searching the real ShortcutsSettings component.
    await evaluate(`(() => {
      const input = document.querySelector("#shortcuts-settings .settings-search-input-wrap input");
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(input, "打开文件");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    expect(await waitFor(`Array.from(document.querySelectorAll("#shortcuts-settings .shortcut-row")).some((el) => (el.textContent ?? "").includes("打开文件（快速打开）"))`)).toBe(true);

    // 1. Ctrl+P opens Quick Open, focuses the input and lists files with the recent file ranked first.
    await pressCtrlP();
    expect(await waitFor(`Boolean(document.querySelector(".quick-open .finder-result"))`)).toBe(true);
    const initial = await evaluate(`({
      dialog: document.querySelector(".quick-open")?.getAttribute("aria-modal"),
      focused: document.activeElement === document.querySelector(".quick-open input"),
      placeholder: document.querySelector(".quick-open input")?.placeholder,
      paths: Array.from(document.querySelectorAll(".quick-open .finder-result strong")).map((el) => el.textContent),
      hint: document.querySelector(".quick-open-hint")?.textContent,
    })`);
    expect(initial).toEqual({
      dialog: "true",
      focused: true,
      placeholder: "输入文件名、路径或 #符号",
      paths: ["docs/app-guide.md", "src/App.tsx", "src/components/QuickOpen.tsx"],
      hint: "追加 :行号 或 :行号:列号 可跳转；输入 # 可搜索工作区符号",
    });

    // 1b. Tab stays inside the modal dialog (focus trap) instead of escaping to the page behind it.
    for (let i = 0; i < 8; i += 1) {
      await pressKey("Tab", "Tab", 9);
      expect(await evaluate(`Boolean(document.querySelector(".quick-open")?.contains(document.activeElement))`)).toBe(true);
    }
    await evaluate(`document.querySelector(".quick-open input")?.focus()`);

    // 2. Filtering + keyboard navigation + :line:col jump.
    await setInput("app");
    const filtered = await evaluate(`Array.from(document.querySelectorAll(".quick-open .finder-result strong")).map((el) => el.textContent)`);
    expect(filtered).toEqual(["docs/app-guide.md", "src/App.tsx"]);
    await pressKey("ArrowDown", "ArrowDown", 40);
    const selectedAfterDown = await evaluate(`document.querySelector('.quick-open .finder-result[aria-selected="true"] strong')?.textContent`);
    expect(selectedAfterDown).toBe("src/App.tsx");
    // 2b. Enter while an IME composition is active must not pick a row.
    await evaluate(`(() => {
      const input = document.querySelector(".quick-open input");
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true, isComposing: true }));
    })()`);
    await delay(50);
    expect(await evaluate(`Boolean(document.querySelector(".quick-open"))`)).toBe(true);
    expect(await evaluate(`window.__openedResult`)).toBeUndefined();
    await setInput("src/App.tsx:7:3");
    await pressKey("Enter", "Enter", 13);
    expect(await evaluate(`window.__openedResult`)).toEqual({
      channelId: "ch_1",
      path: "src/App.tsx",
      line: 7,
      column: 3,
    });
    expect(await waitFor(`!document.querySelector(".quick-open")`)).toBe(true);

    // 3. Loading state while the list request is pending.
    await evaluate(`window.__setMode("pending")`);
    await pressCtrlP();
    expect(await waitFor(`(document.querySelector(".quick-open .finder-empty")?.textContent ?? "").includes("正在加载工作区文件")`)).toBe(true);
    await pressKey("Escape", "Escape", 27);
    expect(await waitFor(`!document.querySelector(".quick-open")`)).toBe(true);

    // 4. Error state with retry button, then successful retry.
    await evaluate(`window.__setMode("fail")`);
    await pressCtrlP();
    expect(await waitFor(`Boolean(document.querySelector('.quick-open [role="alert"]'))`)).toBe(true);
    const alertText = await evaluate(`document.querySelector('.quick-open [role="alert"]')?.textContent ?? ""`);
    expect(String(alertText)).toContain("工作区文件加载失败");
    await evaluate(`window.__setMode("ok")`);
    await evaluate(`document.querySelector('.quick-open [role="alert"] button')?.focus()`);
    await pressKey("Enter", "Enter", 13);
    expect(await waitFor(`document.querySelectorAll(".quick-open .finder-result").length === 3`)).toBe(true);

    // 5. Empty state for a query with no matches.
    await setInput("zzzz-nothing");
    const emptyText = await evaluate(`document.querySelector(".quick-open .finder-empty")?.textContent ?? ""`);
    expect(emptyText).toBe("没有匹配的文件");

    // 6. English locale renders English copy without layout breakage markers.
    await evaluate(`window.__changeLang("en-US")`);
    expect(await waitFor(`(document.querySelector(".quick-open input")?.placeholder ?? "") === "Type a file name, path, or #symbol"`)).toBe(true);
    const english = await evaluate(`({
      hint: document.querySelector(".quick-open-hint")?.textContent,
      closeAria: document.querySelector(".quick-open .icon-btn")?.getAttribute("aria-label"),
    })`);
    expect(english).toEqual({
      hint: "Append :line or :line:column to jump; prefix with # to search workspace symbols",
      closeAria: "Close quick open",
    });
    await pressKey("Escape", "Escape", 27);
    expect(await waitFor(`!document.querySelector(".quick-open")`)).toBe(true);

    // 7. Truncated workspace listing surfaces a notice instead of silently dropping files.
    await evaluate(`window.__setMode("truncated")`);
    await pressCtrlP();
    expect(await waitFor(`(document.querySelector(".quick-open .quick-open-truncated")?.textContent ?? "").includes("only the first")`)).toBe(true);
    await pressKey("Escape", "Escape", 27);
    expect(await waitFor(`!document.querySelector(".quick-open")`)).toBe(true);
    await evaluate(`window.__setMode("ok")`);

    // Settings UI flow: search -> record new chord -> old chord stops working -> Backspace unbinds -> reset restores default.
    await evaluate(`window.__changeLang("zh-CN")`);
    await evaluate(`(() => {
      const input = document.querySelector("#shortcuts-settings .settings-search-input-wrap input");
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(input, "打开文件");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    expect(await waitFor(`Array.from(document.querySelectorAll("#shortcuts-settings .shortcut-row")).some((el) => (el.textContent ?? "").includes("打开文件（快速打开）"))`)).toBe(true);

    // Record Ctrl+Shift+Y via the real ShortcutsSettings recorder button.
    expect(await focusQuickOpenRowControl()).toBe(true);
    await pressCtrlShiftY();
    expect(await waitFor(`!(${quickOpenRowText})[0]?.includes("按下组合键") && (${quickOpenRowText})[0]?.includes("Y")`)).toBe(true);
    await pressCtrlP();
    await delay(120);
    expect(await evaluate(`Boolean(document.querySelector(".quick-open"))`)).toBe(false);
    await pressCtrlShiftY();
    expect(await waitFor(`Boolean(document.querySelector(".quick-open"))`)).toBe(true);
    await pressKey("Escape", "Escape", 27);
    expect(await waitFor(`!document.querySelector(".quick-open")`)).toBe(true);

    // Unbind via Backspace in the recorder: chord shows 未绑定 and no chord triggers Quick Open.
    expect(await focusQuickOpenRowControl()).toBe(true);
    await pressKey("Backspace", "Backspace", 8);
    expect(await waitFor(`(${quickOpenRowText})[0]?.includes("未绑定")`)).toBe(true);
    await pressCtrlShiftY();
    await pressCtrlP();
    await delay(120);
    expect(await evaluate(`Boolean(document.querySelector(".quick-open"))`)).toBe(false);

    // Reset this action to default restores Mod+P (Ctrl+P).
    await evaluate(`(() => {
      const row = Array.from(document.querySelectorAll("#shortcuts-settings .shortcut-row"))
        .find((el) => (el.textContent ?? "").includes("打开文件（快速打开）"));
      row?.querySelector("button[aria-label='恢复此项默认快捷键']")?.click();
    })()`);
    expect(await waitFor(`!(${quickOpenRowText})[0]?.includes("未绑定")`)).toBe(true);
    await pressCtrlP();
    expect(await waitFor(`Boolean(document.querySelector(".quick-open"))`)).toBe(true);
    await pressKey("Escape", "Escape", 27);
    expect(await waitFor(`!document.querySelector(".quick-open")`)).toBe(true);

    const fetchCount = await evaluate(`window.__fetchCount`);
    expect(Number(fetchCount)).toBeGreaterThanOrEqual(5);
    ws.close();
  } finally {
    await closeBrowser(browser, exited, profile);
    server.close();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}, 90_000);
