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
if (configuredChrome !== undefined && !isExecutable(configuredChrome)) {
  throw new Error(`CHROME_BIN does not point to an executable file: ${JSON.stringify(configuredChrome)}`);
}
const chrome = configuredChrome ?? [
  process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
  process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe"),
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find(isExecutable);

const launchTimeout = 30_000;
const resultElement = /<pre>([^<]+)<\/pre>/;
const startupCrash =
  /GPU process isn't usable|GPU process (?:exited unexpectedly|launch failed)|no usable sandbox|running as root without --no-sandbox|failed to (?:initialize|move to new) namespace|(?:FATAL|ERROR):[^\n]*sandbox[^\n]*(?:denied|failed)/i;

it("supports tab switching, keyboard navigation, itemTarget locating, and responsive zh/en layout in TasksHubView", async (context) => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the TasksHubView browser test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:tasks-hub-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "tasks-hub-fixture",
        resolveId(id: string) {
          if (id === entry) return join(root, "fixture-tasks-hub.js");
        },
        load(id: string) {
          if (
            id !== join(root, "fixture-tasks-hub.js").replaceAll("\\", "/") &&
            id !== join(root, "fixture-tasks-hub.js")
          ) {
            return;
          }
          return `
            import React, { useState } from "react";
            import { createRoot } from "react-dom/client";
            import { flushSync } from "react-dom";
            import "./src/test-setup.ts";
            import { i18n } from "./src/i18n/index.ts";
            import { TasksHubView } from "./src/components/TasksHubView.tsx";
            import { PlanWeaveView } from "./src/components/PlanWeaveView.tsx";

            const h = React.createElement;
            const host = document.querySelector("#app");
            const reactRoot = createRoot(host);

            const targetItem = {
              id: "itm_target_closed",
              channelId: "ch_demo",
              ownerBotId: "bot_1",
              title: "Target archived work item",
              description: "Closed item targeted via deep link",
              doneMeans: "Verified in TasksHubView",
              status: "done",
              version: 2,
              questions: [],
              linkedUrls: [],
              comments: [],
              createdAt: "2026-12-20T00:00:00.000Z",
              updatedAt: "2026-12-21T00:00:00.000Z",
              closedAt: "2026-12-21T00:00:00.000Z",
              closeReason: "Completed",
            };

            const longWorkspaceRoot = "D:\\\\Desktop\\\\Agent\\\\haoAgent\\\\.haoagent\\\\worktrees\\\\haohao-plan-weave-toolbar-extra-long";
            let mockPlanResponse = null;
            const listRequests = [];
            window.fetch = async (input) => {
              const url = String(input);
              if (url.includes("/work-items") || url.includes("/items")) {
                listRequests.push(url);
                const includeClosed = url.includes("includeClosed=true") || url.includes("includeClosed=1");
                return new Response(JSON.stringify({
                  items: includeClosed ? [targetItem] : [],
                }), { headers: { "content-type": "application/json" } });
              }
              if (url.includes("/boards")) {
                if (url.includes("/cards")) {
                  return new Response(JSON.stringify({
                    cards: [
                      { id: "c1", boardId: "b1", title: "Ship Tasks Hub", column: "doing", position: 0, needsYou: false, createdAt: "", updatedAt: "" },
                    ],
                  }), { headers: { "content-type": "application/json" } });
                }
                return new Response(JSON.stringify({
                  boards: [
                    { id: "b1", name: "Main Board", parallel: 1, workspaceRoot: "/repo/demo", createdAt: "", updatedAt: "" },
                  ],
                }), { headers: { "content-type": "application/json" } });
              }
              if (url.includes("/projects")) {
                return new Response(JSON.stringify({
                  projects: [{ id: "p1", name: "Demo", root: longWorkspaceRoot }],
                }), { headers: { "content-type": "application/json" } });
              }
              if (url.includes("/channels")) {
                return new Response(JSON.stringify({
                  channels: [{ id: "ch_demo", name: "Demo", type: "dm", memberBotIds: ["bot_1"], workspaceRoot: longWorkspaceRoot }],
                }), { headers: { "content-type": "application/json" } });
              }
              if (url.includes("/plan-weave")) {
                return new Response(JSON.stringify({ plan: mockPlanResponse }), { headers: { "content-type": "application/json" } });
              }
              return new Response(JSON.stringify({}), { headers: { "content-type": "application/json" } });
            };

            const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
            const flushFrames = () => waitMs(16);

            function Harness({ initialTab = "items", initialTarget }) {
              const [tab, setTab] = useState(initialTab);
              const [target, setTarget] = useState(initialTarget);
              const [locatedCount, setLocatedCount] = useState(0);
              return h("div", {
                style: { display: "flex", flexDirection: "column", height: "640px", width: "100%" },
                "data-active-tab": tab,
                "data-located-count": String(locatedCount),
              },
                h(TasksHubView, {
                  activeTab: tab,
                  onTabChange: setTab,
                  activeChannelId: "ch_demo",
                  activeChannel: {
                    id: "ch_demo",
                    name: "Demo",
                    type: "dm",
                    memberBotIds: ["bot_1"],
                    workspaceRoot: "/repo/demo",
                  },
                  bots: [{ id: "bot_1", name: "Bot One", role: "Dev", runtimeType: "codex-app", enabled: true }],
                  channels: [{ id: "ch_demo", name: "Demo", type: "dm", memberBotIds: ["bot_1"], workspaceRoot: "/repo/demo" }],
                  onOpenChannel: () => {},
                  itemTarget: target,
                  onItemLocated: () => {
                    setLocatedCount((c) => c + 1);
                    setTarget(undefined);
                  },
                  workspaceRoot: longWorkspaceRoot,
                  onOpenSession: () => {},
                  onToast: () => {},
                })
              );
            }

            function measurePlanToolbar(barSelector) {
              const bar = host.querySelector(barSelector);
              const actions = bar?.querySelector(".plan-weave-actions");
              const select = actions?.querySelector(".ins-compact-select");
              const selectText = select?.querySelector(".ins-compact-select-text");
              const refreshBtn = actions?.querySelector(".plan-weave-refresh-btn");
              const primaryBtn = actions?.querySelector(".btn.primary");
              if (!bar || !actions || !select || !refreshBtn || !primaryBtn) return null;
              const barRect = bar.getBoundingClientRect();
              const barStyle = getComputedStyle(bar);
              const barContentRight = barRect.right - parseFloat(barStyle.paddingRight || "0");
              const sRect = select.getBoundingClientRect();
              const rRect = refreshBtn.getBoundingClientRect();
              const pRect = primaryBtn.getBoundingClientRect();
              return {
                sameRow: Math.abs(sRect.top - rRect.top) <= 1 && Math.abs(rRect.top - pRect.top) <= 1,
                heights: [Math.round(sRect.height * 10) / 10, Math.round(rRect.height * 10) / 10, Math.round(pRect.height * 10) / 10],
                selectWidth: Math.round(sRect.width * 10) / 10,
                selectTruncated: selectText ? selectText.scrollWidth > selectText.clientWidth : false,
                gap1: Math.round((rRect.left - sRect.right) * 10) / 10,
                gap2: Math.round((pRect.left - rRect.right) * 10) / 10,
                rightOffset: Math.round((barContentRight - pRect.right) * 10) / 10,
                barOverflowX: Math.ceil(bar.scrollWidth - bar.clientWidth),
                actionsOverflowX: Math.ceil(actions.scrollWidth - actions.clientWidth),
                refreshAria: refreshBtn.getAttribute("aria-label") || "",
                refreshTitle: refreshBtn.getAttribute("title") || "",
                primaryText: (primaryBtn.textContent || "").trim(),
              };
            }

            async function run() {
              const report = {};
              const dispatchKey = (el, key) => {
                el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
              };

              // 1. Interaction test: click + keyboard navigation
              await i18n.changeLanguage("en-US");
              host.style.width = "1024px";
              flushSync(() => reactRoot.render(h(Harness, { initialTab: "items" })));
              await flushFrames();

              const tabs = () => Array.from(host.querySelectorAll('[role="tab"]'));
              const activePanel = () => host.querySelector('[role="tabpanel"]');

              const initialTabs = tabs();
              report.tabCount = initialTabs.length;
              report.initialPanelId = activePanel()?.id;

              // Click boards tab
              flushSync(() => initialTabs[1].click());
              await flushFrames();
              report.afterClickBoardsPanel = activePanel()?.id;

              // ArrowRight -> plan, focus moves to plan tab
              initialTabs[1].focus();
              flushSync(() => dispatchKey(initialTabs[1], "ArrowRight"));
              await flushFrames();
              report.afterArrowRightPanel = activePanel()?.id;
              report.afterArrowRightFocus = document.activeElement?.id;

              // ArrowRight wraps -> items
              flushSync(() => dispatchKey(document.activeElement, "ArrowRight"));
              await flushFrames();
              report.afterWrapRightPanel = activePanel()?.id;

              // ArrowLeft wraps -> plan
              flushSync(() => dispatchKey(document.activeElement, "ArrowLeft"));
              await flushFrames();
              report.afterWrapLeftPanel = activePanel()?.id;

              // Home -> items
              flushSync(() => dispatchKey(document.activeElement, "Home"));
              await flushFrames();
              report.afterHomePanel = activePanel()?.id;

              // End -> plan
              flushSync(() => dispatchKey(document.activeElement, "End"));
              await flushFrames();
              report.afterEndPanel = activePanel()?.id;

              // 2. itemTarget deep-link test
              flushSync(() => reactRoot.render(h("div")));
              await flushFrames();
              flushSync(() => reactRoot.render(h(Harness, {
                initialTab: "items",
                initialTarget: { id: targetItem.id, closed: true },
              })));
              await waitMs(150);
              await flushFrames();
              const wrapper = host.querySelector("[data-located-count]");
              report.itemTargetLocatedCount = Number(wrapper?.getAttribute("data-located-count") || "0");
              report.itemTargetRendered = host.textContent?.includes(targetItem.title) ?? false;
              report.requestedClosed = listRequests.some((u) => u.includes("includeClosed=true") || u.includes("includeClosed=1"));

              // 3. Layout & bilingual checks at 800px and 1280px across all 3 tabs
              report.layout = {};
              report.planToolbar = {};
              const hanRe = /[\\u4e00-\\u9fff]/;
              for (const locale of ["zh-CN", "en-US"]) {
                await i18n.changeLanguage(locale);
                report.layout[locale] = {};
                report.planToolbar[locale] = {};
                for (const width of [800, 1280]) {
                  host.style.width = width + "px";
                  for (const tab of ["items", "boards", "plan"]) {
                    flushSync(() => reactRoot.render(h(Harness, { key: tab, initialTab: tab })));
                    await waitMs(60);
                    await flushFrames();
                    const hub = host.querySelector(".tasks-hub");
                    const head = host.querySelector(".tasks-hub-head");
                    const tablist = host.querySelector(".tasks-hub-tabs");
                    const panel = host.querySelector('[role="tabpanel"]');
                    const headerText = (head?.textContent || "").trim();
                    report.layout[locale][tab + "_" + width] = {
                      hubOverflowX: hub ? Math.ceil(hub.scrollWidth - hub.clientWidth) : -1,
                      headOverflowX: head ? Math.ceil(head.scrollWidth - head.clientWidth) : -1,
                      tablistOverflowX: tablist ? Math.ceil(tablist.scrollWidth - tablist.clientWidth) : -1,
                      hasPanel: Boolean(panel),
                      headerHanLeak: locale === "en-US" && hanRe.test(headerText),
                    };
                    if (tab === "plan") {
                      report.planToolbar[locale]["embedded_" + width] = measurePlanToolbar(".plan-weave-embedded-bar");
                    }
                  }
                }
                // Narrow embedded check (480px)
                host.style.width = "480px";
                flushSync(() => reactRoot.render(h(Harness, { key: "plan-narrow", initialTab: "plan" })));
                await waitMs(60);
                await flushFrames();
                report.planToolbar[locale].embedded_480 = measurePlanToolbar(".plan-weave-embedded-bar");

                // Short workspace path check (1280px) — guards against flex-basis wrapping when text < 240px
                host.style.width = "1280px";
                flushSync(() => reactRoot.render(h(PlanWeaveView, {
                  key: "short-ws-" + locale,
                  embedded: true,
                  initialWorkspaceRoot: "D:\\\\Desktop\\\\Agent\\\\haoAgent",
                  onToast: () => {},
                })));
                await waitMs(80);
                await flushFrames();
                report.planToolbar[locale].embedded_short_1280 = measurePlanToolbar(".plan-weave-embedded-bar");

                // Standalone (non-embedded) checks with existing plan (Replace plan button)
                mockPlanResponse = {
                  plan: { title: "Demo Plan", maxReviewCycles: 2, blocks: [] },
                  state: { blocks: {} },
                  activeBlockId: null,
                };
                host.style.width = "1024px";
                flushSync(() => reactRoot.render(h(PlanWeaveView, {
                  key: "standalone-1024-" + locale,
                  initialWorkspaceRoot: longWorkspaceRoot,
                  onToast: () => {},
                })));
                await waitMs(80);
                await flushFrames();
                report.planToolbar[locale].standalone_1024 = measurePlanToolbar(".plan-weave-head");

                // Narrow standalone (480px) with Replace plan — verifies select shrinks before wrapping
                host.style.width = "480px";
                flushSync(() => reactRoot.render(h(PlanWeaveView, {
                  key: "standalone-480-" + locale,
                  initialWorkspaceRoot: longWorkspaceRoot,
                  onToast: () => {},
                })));
                await waitMs(80);
                await flushFrames();
                report.planToolbar[locale].standalone_replace_480 = measurePlanToolbar(".plan-weave-head");
                mockPlanResponse = null;
              }

              document.querySelector("body > pre").textContent = JSON.stringify(report);
            }

            window.addEventListener("error", (ev) => {
              document.querySelector("body > pre").textContent = JSON.stringify({ error: "window.error: " + (ev.message || String(ev.error)) });
            });
            window.addEventListener("unhandledrejection", (ev) => {
              document.querySelector("body > pre").textContent = JSON.stringify({ error: "unhandledrejection: " + String(ev.reason?.stack || ev.reason) });
            });

            run().catch((err) => {
              document.querySelector("body > pre").textContent = JSON.stringify({ error: String(err && err.stack || err) });
            });
          `;
        },
      },
    ],
    build: {
      write: false,
      target: "es2022",
      rollupOptions: { input: entry },
    },
  });

  const chunks = Array.isArray(output) ? output[0].output : "output" in output ? output.output : [];
  const js = chunks.find((item) => item.type === "chunk" && item.isEntry);
  if (!js || js.type !== "chunk") throw new Error("Missing fixture bundle");
  const styles = await Promise.all(
    ["tokens.css", "claude-theme.css", "styles.css", "components/work-items.css"].map((file) =>
      readFile(join(root, "src", file), "utf8")
    )
  );
  const html = `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/style.css"></head><body><div id="app" style="width:1280px;height:700px;display:flex"></div><pre></pre><script type="module" src="/app.js"></script></body></html>`;
  const server = createServer((req, res) => {
    if (req.url === "/app.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(js.code);
    } else if (req.url === "/style.css") {
      res.setHeader("Content-Type", "text/css");
      res.end(styles.join("\n"));
    } else {
      res.end(html);
    }
  });

  const profiles: string[] = [];
  const crashedProfiles = new Set<string>();
  try {
    await new Promise<void>((resolve, reject) =>
      server.once("error", reject).listen(0, "127.0.0.1", resolve)
    );
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing browser fixture port");
    let stdout = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      const profile = await mkdtemp(join(tmpdir(), "hao-tasks-hub-"));
      profiles.push(profile);
      const args = [
        "--headless=new",
        "--disable-gpu",
        "--disable-features=Vulkan",
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--disable-background-networking",
        "--user-data-dir=" + profile,
        "--virtual-time-budget=15000",
      ];
      if (process.getuid?.() === 0 || attempt === 2) args.push("--no-sandbox");
      if (attempt === 2) args.push("--in-process-gpu");
      args.push("--dump-dom", "http://127.0.0.1:" + address.port);
      try {
        ({ stdout } = await promisify(execFile)(chrome, args, {
          timeout: launchTimeout,
          encoding: "utf8",
          maxBuffer: 8_000_000,
          windowsHide: true,
        }));
        break;
      } catch (error) {
        const failure = error as ExecFileException & { stdout?: string; stderr?: string };
        const diagnostic = failure.stderr?.split(/\r?\n/).find((line) => startupCrash.test(line));
        const abnormalExit =
          (typeof failure.code === "number" && failure.code !== 0) ||
          (failure.code == null && Boolean(failure.signal));
        if (!abnormalExit || !diagnostic || resultElement.test(failure.stdout ?? "")) throw error;
        crashedProfiles.add(profile);
        const reason = `Chromium startup failed (${attempt}/2): ${diagnostic.trim()}`;
        process.stderr.write(reason + "\n");
        if (attempt === 2) return context.skip(reason);
      }
    }

    const result = JSON.parse(stdout.match(resultElement)?.[1] ?? "null");
    expect(result, `Missing TasksHubView browser report. stdout snippet: ${stdout.slice(0, 1200)}`).toBeTruthy();
    expect(result.error).toBeUndefined();

    expect(result.tabCount).toBe(3);
    expect(result.initialPanelId).toBe("tasks-panel-items");
    expect(result.afterClickBoardsPanel).toBe("tasks-panel-boards");
    expect(result.afterArrowRightPanel).toBe("tasks-panel-plan");
    expect(result.afterArrowRightFocus).toBe("tasks-tab-plan");
    expect(result.afterWrapRightPanel).toBe("tasks-panel-items");
    expect(result.afterWrapLeftPanel).toBe("tasks-panel-plan");
    expect(result.afterHomePanel).toBe("tasks-panel-items");
    expect(result.afterEndPanel).toBe("tasks-panel-plan");

    expect(result.requestedClosed).toBe(true);
    expect(result.itemTargetRendered).toBe(true);
    expect(result.itemTargetLocatedCount).toBeGreaterThanOrEqual(1);

    for (const locale of ["zh-CN", "en-US"] as const) {
      const expectedRefresh = locale === "zh-CN" ? "刷新" : "Refresh";
      for (const width of [800, 1280]) {
        for (const tab of ["items", "boards", "plan"]) {
          const entryReport = result.layout[locale][`${tab}_${width}`];
          expect(entryReport.hasPanel, `${locale} ${tab}@${width} has panel`).toBe(true);
          expect(entryReport.hubOverflowX, `${locale} ${tab}@${width} hub overflow`).toBeLessThanOrEqual(2);
          expect(entryReport.headOverflowX, `${locale} ${tab}@${width} head overflow`).toBeLessThanOrEqual(2);
          expect(entryReport.tablistOverflowX, `${locale} ${tab}@${width} tablist overflow`).toBeLessThanOrEqual(2);
          expect(entryReport.headerHanLeak, `${locale} ${tab}@${width} header Han leak`).toBe(false);
        }
      }
      for (const key of ["embedded_800", "embedded_1280", "embedded_480", "embedded_short_1280", "standalone_1024", "standalone_replace_480"] as const) {
        const tb = result.planToolbar[locale][key];
        expect(tb, `${locale} ${key} toolbar`).toBeTruthy();
        expect(tb.sameRow, `${locale} ${key} same row`).toBe(true);
        expect(tb.heights, `${locale} ${key} equal heights`).toEqual([32, 32, 32]);
        expect(tb.selectWidth, `${locale} ${key} select min width`).toBeGreaterThanOrEqual(160);
        expect(tb.selectWidth, `${locale} ${key} select max width`).toBeLessThanOrEqual(241);
        if (key !== "embedded_short_1280") {
          expect(tb.selectTruncated, `${locale} ${key} long path truncated`).toBe(true);
        }
        expect(Math.abs(tb.gap1 - 8), `${locale} ${key} gap1`).toBeLessThanOrEqual(1);
        expect(Math.abs(tb.gap2 - 8), `${locale} ${key} gap2`).toBeLessThanOrEqual(1);
        expect(Math.abs(tb.rightOffset), `${locale} ${key} right-aligned`).toBeLessThanOrEqual(2);
        expect(tb.barOverflowX, `${locale} ${key} bar overflow`).toBeLessThanOrEqual(2);
        expect(tb.actionsOverflowX, `${locale} ${key} actions overflow`).toBeLessThanOrEqual(2);
        expect(tb.refreshAria, `${locale} ${key} refresh aria-label`).toBe(expectedRefresh);
        expect(tb.refreshTitle, `${locale} ${key} refresh title`).toBe(expectedRefresh);
      }
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await Promise.all(
      profiles.filter((p) => !crashedProfiles.has(p)).map((p) => rm(p, { recursive: true, force: true }))
    );
    await Promise.all(
      [...crashedProfiles].map((p) => rm(p, { recursive: true, force: true }).catch(() => {}))
    );
  }
}, 120_000);
