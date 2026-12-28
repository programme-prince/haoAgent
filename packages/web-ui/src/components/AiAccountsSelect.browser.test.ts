import { execFile, type ExecFileException } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "vite";
import { expect, it } from "vitest";

function isExecutable(path: string | undefined): path is string {
  if (!path) return false;
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

const configuredChrome = process.env.CHROME_BIN;
const chrome = configuredChrome ?? [
  process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
  process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe"),
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find(isExecutable);

const resultElement = /<pre>([^<]+)<\/pre>/;

it("shows switched account toast immediately without waiting on runtime refresh in both zh-CN and en-US", async (context) => {
  if (!chrome) {
    return context.skip("Chromium not found");
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:accounts-select-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "accounts-select-fixture",
        resolveId(id) {
          if (id === entry) return join(root, "fixture-select.js");
        },
        load(id) {
          if (
            id !== join(root, "fixture-select.js").replaceAll("\\", "/") &&
            id !== join(root, "fixture-select.js")
          )
            return;
          return `
            import React, { createElement as h } from "react";
            import "./src/test-setup.ts";
            import { createRoot } from "react-dom/client";
            import { i18n } from "./src/i18n/index.ts";
            import { AiAccountsPanel } from "./src/components/AiAccountsPanel.tsx";

            const makeSnapshot = (activeAccountId) => ({
              autoSwitchEnabled: false,
              shareCodexHistory: false,
              updatedAt: new Date(Date.now() + (activeAccountId ? 1000 : 0)).toISOString(),
              providers: [{
                provider: "codex-app",
                displayName: "OpenAI Codex",
                subtitle: "sub",
                isolationMode: "env-home",
                activeAccountId,
                todayTokens: 0,
                supportsCustomApi: true,
                accounts: [{
                  id: "acc_ds",
                  provider: "codex-app",
                  accountKind: "custom-api",
                  displayName: "DeepSeek",
                  email: null,
                  providerAccountId: null,
                  planLabel: "自定义接口",
                  authState: "configured",
                  authMethod: "custom-api",
                  paused: false,
                  cooldownUntil: null,
                  cooldownReason: null,
                  lastUsedAt: null,
                  createdAt: "2026-01-01T00:00:00.000Z",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                }],
              }],
            });

            const originalFetch = window.fetch.bind(window);
            window.fetch = async (input, init) => {
              const url = new URL(typeof input === "string" ? input : input.url, window.location.origin);
              let response = null;
              if (url.pathname.endsWith("/ai-accounts")) response = makeSnapshot(null);
              if (url.pathname.endsWith("/quota/refresh")) response = makeSnapshot(null);
              if (url.pathname.endsWith("/codex-app/select")) {
                response = {
                  ...makeSnapshot("acc_ds"),
                  modelSync: {
                    provider: "codex-app",
                    updatedBots: 2,
                    updatedSessions: 1,
                    botIds: ["maomao", "xinxin"],
                    channelIds: ["ch_1"],
                    catalogReady: true,
                    fallbackDefaultModel: "deepseek-flash",
                  },
                };
              }
              if (response) {
                return new Response(JSON.stringify(response), {
                  headers: { "content-type": "application/json" },
                });
              }
              return originalFetch(input, init);
            };

            const delay = (ms) => new Promise((r) => setTimeout(r, ms));
            const eventually = async (read) => {
              for (let i = 0; i < 60; i++) {
                const value = read();
                if (value) return value;
                await delay(25);
              }
              return null;
            };

            async function runForLocale(lng) {
              await i18n.changeLanguage(lng);
              const refreshCalls = [];
              const toasts = [];
              const mount = document.createElement("div");
              document.body.innerHTML = "";
              document.body.appendChild(mount);
              const root = createRoot(mount);
              root.render(
                h(AiAccountsPanel, {
                  runtimes: [],
                  onRefreshRuntimes: (forceRefresh, types) => {
                    refreshCalls.push({ forceRefresh, types });
                    // Intentionally NEVER resolves!
                    return new Promise(() => {});
                  },
                  onToast: (msg) => toasts.push(msg),
                })
              );

              const header = await eventually(() => document.querySelector(".ai-provider-header"));
              header?.click();
              const useBtn = await eventually(() =>
                Array.from(document.querySelectorAll("button")).find((b) =>
                  b.textContent?.trim() === (lng === "zh-CN" ? "切换使用" : "Switch")
                )
              );
              if (!useBtn) {
                const btnTexts = Array.from(document.querySelectorAll("button")).map((b) => b.textContent?.trim());
                root.unmount();
                return { ok: false, error: "useBtn not found", btnTexts };
              }
              useBtn.click();
              const toast = await eventually(() => toasts.at(0));
              root.unmount();
              return { ok: Boolean(toast), toast, refreshCalls };
            }

            (async () => {
              try {
                const zh = await runForLocale("zh-CN");
                const en = await runForLocale("en-US");
                const pre = document.createElement("pre");
                pre.textContent = JSON.stringify({ zh, en });
                document.body.appendChild(pre);
              } catch (err) {
                const pre = document.createElement("pre");
                pre.textContent = JSON.stringify({ error: String(err) });
                document.body.appendChild(pre);
              }
            })();
          `;
        },
      },
    ],
    build: {
      write: false,
      rollupOptions: { input: entry },
    },
  });

  if (Array.isArray(output) || !("output" in output)) throw new Error("Expected a single browser bundle");
  const bundle = output.output.find((chunk) => chunk.type === "chunk");
  if (!bundle) throw new Error("Missing browser bundle");
  const html = '<!doctype html><meta charset=utf-8><div id=app></div><script type=module src=/app.js></script>';
  const server = createServer((req, res) => {
    if (req.url === "/app.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(bundle.code);
    } else {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(html);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const profile = await mkdtemp(join(tmpdir(), "hao-acc-select-browser-"));
  try {
    const { stdout } = await promisify(execFile)(
      chrome,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        `--user-data-dir=${profile}`,
        "--virtual-time-budget=10000",
        "--dump-dom",
        `http://127.0.0.1:${address.port}/`,
      ],
      { timeout: 25_000, maxBuffer: 4 * 1024 * 1024 }
    ).catch((err: ExecFileException) => {
      throw err;
    });
    const match = stdout.match(resultElement);
    expect(match, `DOM missing <pre>: ${stdout.slice(0, 600)}`).not.toBeNull();
    const parsed = JSON.parse(
      match![1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    ) as {
      zh: { ok: boolean; toast?: string; refreshCalls: Array<{ forceRefresh?: boolean; types?: string[] }> };
      en: { ok: boolean; toast?: string; refreshCalls: Array<{ forceRefresh?: boolean; types?: string[] }> };
    };
    expect(parsed.zh.ok, JSON.stringify(parsed.zh)).toBe(true);
    expect(parsed.zh.toast).toContain("DeepSeek");
    expect(parsed.zh.toast).toContain("2");
    expect(parsed.zh.toast).toContain("1");
    expect(parsed.zh.refreshCalls).toEqual([{ forceRefresh: false, types: ["codex-app"] }]);

    expect(parsed.en.ok, JSON.stringify(parsed.en)).toBe(true);
    expect(parsed.en.toast).toContain("DeepSeek");
    expect(parsed.en.toast).toContain("2");
    expect(parsed.en.toast).toContain("1");
    expect(parsed.en.refreshCalls).toEqual([{ forceRefresh: false, types: ["codex-app"] }]);
  } finally {
    server.close();
    await rm(profile, { recursive: true, force: true });
  }
});
