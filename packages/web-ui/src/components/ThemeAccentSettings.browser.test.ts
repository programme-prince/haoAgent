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

it("handles rapid native color picker drags in real Chromium without triggering React error #185", async (context) => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run ThemeAccentSettings browser test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }

  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:theme-accent-185-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "theme-accent-185-fixture",
        resolveId(id) {
          if (id === entry) return join(root, "theme-accent-185-fixture.js");
        },
        load(id) {
          if (id !== join(root, "theme-accent-185-fixture.js").replaceAll("\\", "/") && id !== join(root, "theme-accent-185-fixture.js")) {
            return;
          }
          return `
            import React from "react";
            import "./src/test-setup.ts";
            import { createRoot } from "react-dom/client";
            import { ThemeAccentSettings } from "./src/components/ThemeAccentSettings.tsx";

            window.__errors = [];
            window.addEventListener("error", (event) => {
              window.__errors.push(String(event.message));
            });

            const container = document.querySelector("#app");
            let root = createRoot(container);
            root.render(React.createElement(ThemeAccentSettings));

            async function waitForPicker() {
              for (let i = 0; i < 40; i++) {
                const input = container.querySelector('input[type="color"]');
                if (input) return input;
                await new Promise((r) => setTimeout(r, 15));
              }
              throw new Error("color picker not mounted");
            }

            async function waitFrames(n = 3) {
              for (let i = 0; i < n; i++) {
                await new Promise((r) => requestAnimationFrame(r));
              }
            }

            window.__run = async () => {
              const colorInput = await waitForPicker();
              const hexInput = container.querySelector(".theme-accent-hex-input");
              const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;

              const dispatchRapid = async (mode, count = 80) => {
                let lastHex = "#d97757";
                for (let i = 0; i < count; i++) {
                  lastHex = "#" + ((0x110000 + i * 0x001317) & 0xffffff).toString(16).padStart(6, "0");
                  setter.call(colorInput, lastHex);
                  colorInput.dispatchEvent(new Event("input", { bubbles: true }));
                  if (mode === "micro") await Promise.resolve();
                }
                await waitFrames(4);
                return lastHex;
              };

              const syncHex = await dispatchRapid("sync", 80);
              const afterSync = {
                picker: colorInput.value,
                hex: hexInput.value,
                css: document.documentElement.style.getPropertyValue("--ct-terracotta"),
                stored: JSON.parse(localStorage.getItem("haoagent:themeAccent") || "null"),
                errors: window.__errors.length,
              };

              const microHex = await dispatchRapid("micro", 80);
              const afterMicro = {
                picker: colorInput.value,
                hex: hexInput.value,
                css: document.documentElement.style.getPropertyValue("--ct-terracotta"),
                stored: JSON.parse(localStorage.getItem("haoagent:themeAccent") || "null"),
                errors: window.__errors.length,
              };

              // Verify hex edit, Escape revert, preset click, and reset still work
              setter.call(hexInput, "#059669");
              hexInput.dispatchEvent(new Event("input", { bubbles: true }));
              await waitFrames(2);
              const afterHexSnap = JSON.parse(localStorage.getItem("haoagent:themeAccent") || "null");

              setter.call(hexInput, "#12");
              hexInput.dispatchEvent(new Event("input", { bubbles: true }));
              await waitFrames(2);
              hexInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
              await waitFrames(2);
              const afterEscape = hexInput.value;

              // Cancelled rAF picker drag when prefs.color does not change must restore native picker DOM value
              setter.call(colorInput, "#998877");
              colorInput.dispatchEvent(new Event("input", { bubbles: true }));
              // Immediately type incomplete hex before rAF fires -> cancels pending picker
              setter.call(hexInput, "#12");
              hexInput.dispatchEvent(new Event("input", { bubbles: true }));
              await waitFrames(2);
              const afterCancelSync = {
                picker: colorInput.value,
                stored: JSON.parse(localStorage.getItem("haoagent:themeAccent") || "null"),
              };

              // Verify preset button click and reset button click
              const presetBtns = Array.from(container.querySelectorAll(".theme-accent-swatch-btn"));
              presetBtns[1].click(); // cobalt (#2563eb)
              await waitFrames(2);
              const afterPreset = {
                picker: colorInput.value,
                hex: hexInput.value,
                stored: JSON.parse(localStorage.getItem("haoagent:themeAccent") || "null"),
              };

              // External storage event updates both picker and hex input
              localStorage.setItem("haoagent:themeAccent", JSON.stringify({ preset: "custom", color: "#445566" }));
              window.dispatchEvent(new StorageEvent("storage", { key: "haoagent:themeAccent" }));
              await waitFrames(2);
              const afterExternalStorage = {
                picker: colorInput.value,
                hex: hexInput.value,
              };

              // Reset restores default terracotta
              const resetBtn = container.querySelector(".settings-card button.btn.sm");
              resetBtn.click();
              await waitFrames(2);
              const afterReset = {
                picker: colorInput.value,
                hex: hexInput.value,
                stored: localStorage.getItem("haoagent:themeAccent"),
              };

              // Trigger unmount mid-frame after a picker input to confirm flush
              setter.call(colorInput, "#334455");
              colorInput.dispatchEvent(new Event("input", { bubbles: true }));
              root.unmount();
              await waitFrames(2);
              const afterUnmountFlush = JSON.parse(localStorage.getItem("haoagent:themeAccent") || "null");

              return {
                syncHex,
                afterSync,
                microHex,
                afterMicro,
                afterHexSnap,
                afterEscape,
                afterCancelSync,
                afterPreset,
                afterExternalStorage,
                afterReset,
                afterUnmountFlush,
                errors: window.__errors,
              };
            };
          `;
        },
      },
    ],
    build: {
      write: false,
      minify: false,
      rollupOptions: {
        input: entry,
        output: { format: "iife", name: "ThemeAccentFixture" },
      },
    },
  });

  const bundle = Array.isArray(output) ? output[0] : output;
  if (!("output" in bundle)) throw new Error("Expected Vite build output bundle");
  const chunk = bundle.output.find((c): c is Extract<typeof c, { type: "chunk" }> => c.type === "chunk" && c.isEntry);
  const js = chunk?.code ?? "";
  const html = `<!doctype html><html><body><div id="app"></div><script src="/app.js"></script></body></html>`;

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

  const profile = await mkdtemp(join(tmpdir(), "haoagent-theme-185-"));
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

    await call("Runtime.enable");
    let ready = false;
    for (let i = 0; i < 60; i++) {
      const check = await call("Runtime.evaluate", {
        expression: `typeof window.__run === "function"`,
        returnByValue: true,
      });
      if ((check.result as { result?: { value?: boolean } } | undefined)?.result?.value) {
        ready = true;
        break;
      }
      await delay(50);
    }
    expect(ready).toBe(true);

    const evalRes = await call("Runtime.evaluate", {
      expression: "window.__run()",
      awaitPromise: true,
      returnByValue: true,
    });
    ws.close();

    const exceptionDetails = (evalRes.result as { exceptionDetails?: unknown } | undefined)?.exceptionDetails;
    expect(exceptionDetails).toBeUndefined();

    const result = (evalRes.result as { result?: { value?: Record<string, unknown> } } | undefined)?.result?.value as {
      syncHex: string;
      afterSync: { picker: string; hex: string; stored: { color: string } | null; errors: number };
      microHex: string;
      afterMicro: { picker: string; hex: string; stored: { color: string } | null; errors: number };
      afterHexSnap: { preset: string; color: string } | null;
      afterEscape: string;
      afterCancelSync: { picker: string; stored: { preset: string; color: string } | null };
      afterPreset: { picker: string; hex: string; stored: { preset: string; color: string } | null };
      afterExternalStorage: { picker: string; hex: string };
      afterReset: { picker: string; hex: string; stored: string | null };
      afterUnmountFlush: { preset: string; color: string } | null;
      errors: string[];
    };

    expect(result.errors).toEqual([]);
    expect(result.afterSync.errors).toBe(0);
    expect(result.afterSync.picker).toBe(result.syncHex);
    expect(result.afterSync.hex).toBe(result.syncHex);
    expect(result.afterSync.stored?.color).toBe(result.syncHex);

    expect(result.afterMicro.errors).toBe(0);
    expect(result.afterMicro.picker).toBe(result.microHex);
    expect(result.afterMicro.hex).toBe(result.microHex);
    expect(result.afterMicro.stored?.color).toBe(result.microHex);

    expect(result.afterHexSnap).toEqual({ preset: "emerald", color: "#059669" });
    expect(result.afterEscape).toBe("#059669");
    expect(result.afterCancelSync).toEqual({
      picker: "#059669",
      stored: { preset: "emerald", color: "#059669" },
    });
    expect(result.afterPreset).toEqual({
      picker: "#2563eb",
      hex: "#2563eb",
      stored: { preset: "cobalt", color: "#2563eb" },
    });
    expect(result.afterExternalStorage).toEqual({
      picker: "#445566",
      hex: "#445566",
    });
    expect(result.afterReset).toEqual({
      picker: "#d97757",
      hex: "#d97757",
      stored: null,
    });
    expect(result.afterUnmountFlush).toEqual({ preset: "custom", color: "#334455" });
  } finally {
    await closeBrowser(browser, exited, profile);
    server.close();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}, 60_000);
