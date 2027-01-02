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

const configuredChrome = process.env.CHROME_BIN;
const chrome = configuredChrome ?? [
  process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
  process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe"),
  "/usr/bin/chromium", "/usr/bin/google-chrome",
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

it("opens HubMcpToolsModal, handles loading/error/retry/search/expand/Esc focus restore and zh/en layout without overflow", async (context) => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the HubMcpToolsModal browser test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:hub-mcp-tools-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [{
      name: "hub-mcp-tools-fixture",
      resolveId(id) {
        if (id === entry) return join(root, "hub-mcp-fixture.js");
      },
      load(id) {
        if (id !== join(root, "hub-mcp-fixture.js").replaceAll("\\", "/") && id !== join(root, "hub-mcp-fixture.js")) {
          return;
        }
        return `
          import React, { useState } from "react";
          import "./src/test-setup.ts";
          import i18n from "i18next";
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";
          import { HubMcpToolsModal } from "./src/components/HubMcpToolsModal.tsx";

          function makeFixture(locale) {
            const isEn = locale === "en-US";
            return {
              locale,
              builtinCount: 3,
              remoteWorkspaceCount: 1,
              totalCount: 4,
              tools: [
                {
                  name: "list_bots",
                  description: isEn ? "List all available bots." : "列出全部可用智能体成员。",
                  category: "bots",
                  scope: "builtin",
                  params: [],
                },
                {
                  name: "send_to_bot",
                  description: isEn
                    ? "Send a delegated task with a very long unbroken token supercalifragilisticexpialidocious1234567890abcdefghijklmnopqrstuvwxyz."
                    : "委派协作任务给目标智能体并包含超长无空格标识 supercalifragilisticexpialidocious1234567890abcdefghijklmnopqrstuvwxyz。",
                  category: "collaboration",
                  scope: "builtin",
                  params: [
                    {
                      name: "bot_id",
                      required: true,
                      type: "string",
                      description: isEn ? "Target bot identifier" : "目标 Bot ID",
                    },
                    {
                      name: "mode_extremely_long_parameter_name_without_breaks_for_wrap_test",
                      required: false,
                      type: "string",
                      description: isEn ? "Execution mode" : "执行模式",
                      enumValues: ["sync", "async"],
                      defaultValue: "async",
                    },
                  ],
                },
                {
                  name: "browser_snapshot",
                  description: isEn ? "Capture an accessibility snapshot." : "捕获当前页面无障碍快照。",
                  category: "browser",
                  scope: "builtin",
                  params: [],
                },
              ],
              remoteWorkspaceTools: [
                {
                  name: "remote_read_file",
                  description: isEn ? "Read a file inside remote SSH workspace." : "读取远程 SSH 项目工作区文件。",
                  category: "remoteWorkspace",
                  scope: "remote-workspace",
                  params: [
                    {
                      name: "path",
                      required: true,
                      type: "string",
                      description: isEn ? "Relative path" : "相对路径",
                    },
                  ],
                },
              ],
            };
          }

          function Harness({ loader }) {
            const [open, setOpen] = useState(false);
            return React.createElement(
              "div",
              { className: "settings-row-stack" },
              React.createElement(
                "div",
                { className: "mcp-row-card builtin" },
                React.createElement("div", { className: "mcp-row-main" },
                  React.createElement("div", { className: "mcp-row-name-line" },
                    React.createElement("span", { className: "mcp-row-name" }, "haoagent-hub"),
                  ),
                ),
                React.createElement("div", { className: "mcp-row-actions" },
                  React.createElement(
                    "button",
                    { type: "button", id: "open-tools-btn", className: "btn sm", onClick: () => setOpen(true) },
                    i18n.language === "en-US" ? "View tools" : "查看工具"
                  ),
                ),
              ),
              open ? React.createElement(HubMcpToolsModal, { onClose: () => setOpen(false), loadTools: loader }) : null,
            );
          }

          const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

          function checkNoOverflow(dialog, label) {
            const rect = dialog.getBoundingClientRect();
            const list = dialog.querySelector(".hub-mcp-tools-list");
            const listOverflow = list ? list.scrollWidth > list.clientWidth + 2 : false;
            const offenders = [...dialog.querySelectorAll("*")]
              .filter((el) => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0 && r.right > rect.right + 2;
              })
              .map((el) => String(el.className || el.tagName));
            return {
              label,
              scrollOverflow: dialog.scrollWidth > dialog.clientWidth + 2 || listOverflow,
              offenders,
            };
          }

          async function run() {
            const container = document.querySelector("#app");
            const root = createRoot(container);
            const report = { checks: [], overflows: [], outerEscTriggered: 0 };

            const onOuterEsc = (e) => {
              if (e.key === "Escape" && !e.isComposing) report.outerEscTriggered += 1;
            };
            window.addEventListener("keydown", onOuterEsc);

            try {
              for (const locale of ["zh-CN", "en-US"]) {
                await i18n.changeLanguage(locale);
                let attempt = 0;
                let includeDynamicTools = false;
                let releaseFirst;
                const loader = (loc) => {
                  attempt += 1;
                  if (attempt === 1) {
                    return new Promise((_resolve, reject) => {
                      releaseFirst = () => reject(new Error("Simulated daemon error"));
                    });
                  }
                  const fixture = makeFixture(loc);
                  if (includeDynamicTools) {
                    fixture.tools.push(
                      {
                        name: "quantum_sync_graph",
                        description: loc === "en-US" ? "Dynamically added future tool." : "后续动态新增的未知前缀工具。",
                        category: "other",
                        scope: "builtin",
                        params: [],
                      },
                      {
                        name: "future_unmapped_category_tool",
                        description: loc === "en-US" ? "Tool with future category fallback." : "带未知新分类兜底的工具。",
                        category: "futureUnknownCategory",
                        scope: "builtin",
                        params: [],
                      }
                    );
                    fixture.builtinCount = fixture.tools.length;
                    fixture.totalCount = fixture.tools.length + fixture.remoteWorkspaceTools.length;
                  }
                  return Promise.resolve(fixture);
                };

                flushSync(() => root.render(React.createElement(Harness, { loader })));

                const openBtn = container.querySelector("#open-tools-btn");
                openBtn.focus();
                flushSync(() => openBtn.click());
                await tick();

                // 1. Loading state
                const dialog = document.querySelector('[role="dialog"]');
                report.checks.push({
                  name: locale + ":loading",
                  ok: Boolean(dialog && dialog.getAttribute("aria-modal") === "true" && dialog.querySelector('[role="status"]')),
                });

                // 2. Error state -> Retry succeeds
                releaseFirst();
                await tick();
                await tick();
                const errorAlert = dialog.querySelector('[role="alert"]');
                report.checks.push({
                  name: locale + ":error",
                  ok: Boolean(errorAlert && errorAlert.textContent.includes("Simulated daemon error")),
                });

                const retryBtn = errorAlert.querySelector("button");
                flushSync(() => retryBtn.click());
                await tick();
                await tick();

                // 3. Full list & remote section note
                const remoteSection = dialog.querySelector('[data-section="remote-workspace"]');
                const allCards = dialog.querySelectorAll('[data-tool-name]');
                const expectedNote = locale === "en-US" ? "Injected only for remote SSH projects" : "仅远程 SSH 项目注入";
                report.checks.push({
                  name: locale + ":loaded-all",
                  ok: allCards.length === 4 && Boolean(remoteSection && remoteSection.textContent.includes(expectedNote)),
                });

                // 4. Expand params on send_to_bot AND no-param tool list_bots
                const sendToggle = dialog.querySelector('[data-tool-name="send_to_bot"] button');
                flushSync(() => sendToggle.click());
                const sendParams = dialog.querySelector('#hub-mcp-params-send_to_bot');
                const expectedReq = locale === "en-US" ? "Required" : "必填";
                const expectedOpt = locale === "en-US" ? "Optional" : "可选";
                report.checks.push({
                  name: locale + ":expand-params",
                  ok: Boolean(
                    sendParams &&
                    sendParams.textContent.includes("bot_id") &&
                    sendParams.textContent.includes(expectedReq) &&
                    sendParams.textContent.includes(expectedOpt) &&
                    sendParams.textContent.includes("sync | async") &&
                    sendParams.textContent.includes('"async"')
                  ),
                });

                const listBotsToggle = dialog.querySelector('[data-tool-name="list_bots"] button');
                flushSync(() => listBotsToggle.click());
                const listBotsParams = dialog.querySelector('#hub-mcp-params-list_bots');
                const expectedNoParams = locale === "en-US" ? "No parameters" : "无参数";
                report.checks.push({
                  name: locale + ":no-params",
                  ok: Boolean(listBotsParams && listBotsParams.textContent.includes(expectedNoParams)),
                });

                // 5. Layout overflow check at desktop & narrow widths (with expanded long param name)
                for (const width of [900, 320]) {
                  dialog.style.width = width + "px";
                  dialog.style.maxWidth = width + "px";
                  await tick();
                  report.overflows.push(checkNoOverflow(dialog, locale + "@" + width));
                }
                dialog.style.width = "";
                dialog.style.maxWidth = "";

                // 6. Search case-insensitively by description & empty search
                const input = dialog.querySelector('input[type="search"]');
                const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
                flushSync(() => {
                  setVal.call(input, "BROWSER_SNAP");
                  input.dispatchEvent(new Event("input", { bubbles: true }));
                });
                await tick();
                const afterNameSearch = dialog.querySelectorAll('[data-tool-name]');
                report.checks.push({
                  name: locale + ":search-name",
                  ok: afterNameSearch.length === 1 && afterNameSearch[0].getAttribute("data-tool-name") === "browser_snapshot",
                });

                flushSync(() => {
                  setVal.call(input, "NO_SUCH_TOOL_XYZ");
                  input.dispatchEvent(new Event("input", { bubbles: true }));
                });
                await tick();
                const expectedEmpty = locale === "en-US" ? "No matching tools found" : "未找到匹配的工具";
                report.checks.push({
                  name: locale + ":search-empty",
                  ok: dialog.querySelectorAll('[data-tool-name]').length === 0 && dialog.textContent.includes(expectedEmpty),
                });

                // Clear search via empty state button
                const clearBtn = dialog.querySelector('.hub-mcp-tools-state button');
                flushSync(() => clearBtn.click());
                await tick();
                report.checks.push({
                  name: locale + ":clear-search",
                  ok: dialog.querySelectorAll('[data-tool-name]').length === 4,
                });

                // 7. Category pill filter
                const tabs = [...dialog.querySelectorAll('[role="tab"]')];
                const remoteTab = tabs[tabs.length - 1];
                flushSync(() => remoteTab.click());
                await tick();
                const remoteOnlyCards = dialog.querySelectorAll('[data-tool-name]');
                report.checks.push({
                  name: locale + ":category-remote",
                  ok: remoteOnlyCards.length === 1 && remoteOnlyCards[0].getAttribute("data-tool-name") === "remote_read_file",
                });

                // 8. Tab / Shift+Tab focus trap keeps focus inside dialog
                const focusable = [...dialog.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
                  .filter((el) => !el.hasAttribute("hidden") && el.getClientRects().length > 0);
                const firstFocus = focusable[0];
                const lastFocus = focusable[focusable.length - 1];
                lastFocus.focus();
                lastFocus.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
                const wrappedForward = document.activeElement === firstFocus;
                firstFocus.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
                const wrappedBackward = document.activeElement === lastFocus;
                report.checks.push({
                  name: locale + ":tab-focus-trap",
                  ok: wrappedForward && wrappedBackward,
                });

                // 9. Escape during IME composition does not close the modal
                input.focus();
                input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true }));
                await tick();
                report.checks.push({
                  name: locale + ":esc-composing-ignored",
                  ok: Boolean(document.querySelector('[role="dialog"]')),
                });

                // 10. Escape closes modal, stops propagation, and restores focus
                const escTarget = document.activeElement || dialog;
                escTarget.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
                await tick();
                report.checks.push({
                  name: locale + ":esc-close-and-focus",
                  ok: !document.querySelector('[role="dialog"]') && document.activeElement === openBtn,
                });

                // 11. Reopening fetches fresh catalog and renders dynamic unregistered-prefix + unknown-category tools under Other and searchable
                includeDynamicTools = true;
                const callsBeforeReopen = attempt;
                flushSync(() => openBtn.click());
                await tick();
                await tick();
                const reopenedDialog = document.querySelector('[role="dialog"]');
                const expectedOtherLabel = locale === "en-US" ? "Other" : "其他";
                const otherTab = [...reopenedDialog.querySelectorAll('[role="tab"]')].find((el) =>
                  el.textContent.includes(expectedOtherLabel)
                );
                const hasBothDynamic =
                  Boolean(reopenedDialog.querySelector('[data-tool-name="quantum_sync_graph"]')) &&
                  Boolean(reopenedDialog.querySelector('[data-tool-name="future_unmapped_category_tool"]'));
                const reopenedInput = reopenedDialog.querySelector('input[type="search"]');
                flushSync(() => {
                  setVal.call(reopenedInput, "quantum_sync");
                  reopenedInput.dispatchEvent(new Event("input", { bubbles: true }));
                });
                await tick();
                const matchedDynamic = reopenedDialog.querySelectorAll('[data-tool-name]');
                report.checks.push({
                  name: locale + ":reopen-dynamic-sync-other",
                  ok:
                    attempt > callsBeforeReopen &&
                    Boolean(otherTab && otherTab.textContent.includes("(2)")) &&
                    hasBothDynamic &&
                    matchedDynamic.length === 1 &&
                    matchedDynamic[0].getAttribute("data-tool-name") === "quantum_sync_graph",
                });

                // Close reopened modal before next locale iteration
                reopenedDialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
                await tick();
              }
            } finally {
              window.removeEventListener("keydown", onOuterEsc);
            }

            void fetch("/fixture-result", { method: "POST", body: JSON.stringify(report) });
          }

          void run().catch((err) => {
            void fetch("/fixture-result", { method: "POST", body: JSON.stringify({ error: err.stack || String(err) }) });
          });
        `;
      },
    }],
    build: { write: false, rollupOptions: { input: entry } },
  });
  if (Array.isArray(output) || !("output" in output)) throw new Error("Expected single bundle");
  const bundle = output.output.find((c) => c.type === "chunk");
  if (!bundle) throw new Error("Missing bundle chunk");
  const bundledCss = output.output
    .flatMap((c) => (c.type === "asset" && c.fileName.endsWith(".css") ? [String(c.source)] : []))
    .join("\n");
  const baseStyles = await Promise.all(
    ["tokens.css", "styles.css", "claude-theme.css", "settings-panels.css"].map((f) => readFile(join(root, "src", f), "utf8"))
  );
  const styles = [...baseStyles, bundledCss].join("\n");
  const html = '<!doctype html><meta charset=utf-8><meta name="viewport" content="width=device-width,initial-scale=1"><link rel=stylesheet href=/style.css><div id=app style="padding:8px"></div><script type=module src=/app.js></script>';

  let reportResult!: (v: string) => void;
  const reported = new Promise<string>((resolve) => { reportResult = resolve; });
  const server = createServer((req, res) => {
    if (req.url === "/app.js") { res.setHeader("Content-Type", "text/javascript"); res.end(bundle.code); }
    else if (req.url === "/style.css") { res.setHeader("Content-Type", "text/css"); res.end(styles); }
    else if (req.method === "POST" && req.url === "/fixture-result") {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (c) => { body += c; });
      req.on("end", () => { res.writeHead(204).end(); reportResult(body); });
    } else res.end(html);
  });

  const profiles: string[] = [];
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing port");
    const profile = await mkdtemp(join(tmpdir(), "hao-hub-mcp-tools-test-"));
    profiles.push(profile);
    const browser = spawn(chrome, [
      "--headless=new", "--window-size=1024,800", "--disable-gpu", "--disable-features=Vulkan", "--disable-dev-shm-usage",
      "--disable-extensions", "--no-sandbox", "--no-first-run",
      `--user-data-dir=${profile}`, `http://127.0.0.1:${addr.port}/`,
    ], { stdio: "ignore" });
    const exited = once(browser, "exit");
    const raw = await Promise.race([
      reported,
      delay(launchTimeout + 15_000).then(() => { throw new Error("HubMcpToolsModal browser fixture timed out"); }),
    ]);
    await closeBrowser(browser, exited, profile);
    const parsed = JSON.parse(raw) as {
      error?: string;
      outerEscTriggered?: number;
      checks?: Array<{ name: string; ok: boolean }>;
      overflows?: Array<{ label: string; scrollOverflow: boolean; offenders: string[] }>;
    };
    expect(parsed.error).toBeUndefined();
    expect(parsed.checks?.length).toBe(26);
    for (const c of parsed.checks ?? []) {
      expect(c.ok, c.name).toBe(true);
    }
    expect(parsed.outerEscTriggered).toBe(0);
    expect(parsed.overflows?.length).toBe(4);
    for (const o of parsed.overflows ?? []) {
      expect(o.scrollOverflow, `${o.label} scrollOverflow`).toBe(false);
      expect(o.offenders, `${o.label} offenders`).toEqual([]);
    }
  } finally {
    server.closeAllConnections();
    server.close();
    for (const p of profiles) {
      await rm(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    }
  }
}, 2 * launchTimeout + 30_000);
