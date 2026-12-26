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

/**
 * Bilingual (zh-CN + en-US) layout regression suite across narrow (480px),
 * medium (900px), and wide (1280px) containers for key interactive views:
 * SettingsPage, TerminalCheatsheet, NotificationCenter, BrowserDataImportModal,
 * SubsessionCard, and AgentHistoryPanel.
 */
it("renders key views cleanly in both zh-CN and en-US across narrow/medium/wide viewports without overflow or Chinese leakage", async (context) => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the bilingual layout test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../", import.meta.url));
  const entry = "virtual:bilingual-layout-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "bilingual-layout-fixture",
        resolveId(id: string) {
          if (id === entry) return join(root, "fixture-bilingual.js");
        },
        load(id: string) {
          if (
            id !== join(root, "fixture-bilingual.js").replaceAll("\\", "/") &&
            id !== join(root, "fixture-bilingual.js")
          ) {
            return;
          }
          return `
            import React from "react";
            import { createRoot } from "react-dom/client";
            import { flushSync } from "react-dom";
            import "./src/test-setup.ts";
            import { i18n } from "./src/i18n/index.ts";
            import { SettingsPage } from "./src/components/SettingsPage.tsx";
            import { TerminalCheatsheet } from "./src/components/TerminalCheatsheet.tsx";
            import { NotificationCenter } from "./src/components/NotificationCenter.tsx";
            import { BrowserDataImportModal } from "./src/components/BrowserDataImportModal.tsx";
            import { SubsessionCard } from "./src/components/SubsessionCard.tsx";
            import { AgentHistoryPanel } from "./src/components/AgentHistoryPanel.tsx";

            const h = React.createElement;
            const noop = () => {};
            const asyncNoop = async () => {};
            const host = document.querySelector("#app");
            const reactRoot = createRoot(host);

            // Stub fetch so AgentHistoryPanel / SettingsPage stay deterministic offline.
            window.fetch = async (input) => {
              const url = String(input);
              if (url.includes("/agent-history")) {
                return new Response(JSON.stringify({
                  sessions: [
                    {
                      id: "ext_1",
                      agent: "codex",
                      providerSessionId: "sess_abc",
                      projectId: "proj_1",
                      cwd: "/home/dev/demo-project",
                      title: "Investigate bilingual layout overflow",
                      updatedAt: "2026-12-26T04:00:00.000Z",
                      messageCount: 12,
                      sourceState: "readable",
                      supportsNativeResume: true,
                      importedChannelId: null,
                    },
                  ],
                  nextCursor: null,
                  scan: { status: "idle", scannedAt: "2026-12-26T04:00:00.000Z", discovered: 1 },
                  remote: false,
                }), { status: 200, headers: { "Content-Type": "application/json" } });
              }
              return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
            };

            window.__HAOAGENT_BROWSER__ = {
              supported: true,
              listImportProfiles: async () => [
                {
                  key: "chrome:Default",
                  sourceId: "chrome",
                  sourceLabel: "Google Chrome",
                  profileName: "Default",
                  profileDir: "/mock/chrome/Default",
                  available: { cookies: true, history: true, passwords: true },
                },
              ],
              listImportCookieSites: async () => [],
              importBrowserData: async () => ({
                ok: true,
                cookiesImported: 0,
                cookiesSkippedV20: 0,
                historyImported: 0,
                passwordsImported: 0,
                passwordsSkippedV20: 0,
              }),
            };

            const sampleRuntimes = [
              {
                type: "claude-sdk",
                displayName: "Claude Code",
                description: "Anthropic Claude CLI",
                available: true,
                version: "2.1.0",
                authStatus: "authenticated",
                authLabel: "已登录",
                authLabelCode: "runtime.auth.signedIn",
                authDetail: "官方账号已登录（dev@example.com）",
                authDetailCode: "runtime.auth.detail.officialSignedInWith",
                authDetailParams: { account: "dev@example.com" },
                models: [],
              },
              {
                type: "opencode",
                displayName: "OpenCode",
                description: "OpenCode CLI",
                available: true,
                version: "1.0.0",
                authStatus: "free",
                authLabel: "免费可用",
                authLabelCode: "runtime.auth.free",
                authDetail: "未配置付费凭证，可直接使用 OpenCode 内置免费模型",
                authDetailCode: "runtime.auth.detail.openCodeFreeOnly",
                models: [],
              },
            ];

            const sampleNotifications = [
              {
                id: "n1",
                kind: "turn_completed",
                channelId: "ch1",
                botId: "bot1",
                title: "Task finished",
                body: "Build passed with zero errors",
                read: false,
                createdAt: new Date().toISOString(),
                meta: {},
              },
            ];

            const sampleProject = {
              id: "proj_1",
              name: "haoAgent",
              root: "/home/dev/demo-project",
              hostId: null,
              createdAt: "2026-12-26T00:00:00.000Z",
              updatedAt: "2026-12-26T00:00:00.000Z",
            };

            const sampleSubsessionBlock = {
              type: "subsession",
              kind: "report",
              sessionId: "ch_sub_1",
              title: "Verify bilingual narrow container wrapping",
              runtimeType: "claude-sdk",
              model: "claude-sonnet-4-6",
              reasoningEffort: "medium",
              summary: "Checked layout metrics across 480px, 900px, and 1280px viewports.",
              state: "done",
            };

            function measureOverflow(selector) {
              const el = selector ? document.querySelector(selector) : host;
              if (!el) return { found: false, overflowX: 0, width: 0 };
              return {
                found: true,
                overflowX: Math.max(0, Math.round(el.scrollWidth - el.clientWidth)),
                width: Math.round(el.getBoundingClientRect().width),
              };
            }

            // Strip known allowed Chinese endonym ("简体中文") before checking en-US leakage.
            function findUnexpectedHan(el) {
              const text = (el?.textContent || "").replace(/简体中文/g, "");
              const match = text.match(/[\\u4e00-\\u9fff]+/g);
              return match ? match.slice(0, 5) : [];
            }

            async function run() {
              const report = {};
              const anchorBtn = document.createElement("button");
              anchorBtn.style.cssText = "position:fixed;left:12px;top:12px;width:28px;height:28px;";
              document.body.appendChild(anchorBtn);
              const anchorRef = { current: anchorBtn };

              for (const locale of ["zh-CN", "en-US"]) {
                await i18n.changeLanguage(locale);
                const locReport = {};

                // 1. SettingsPage (medium 900px & wide 1280px) across runtimes & appearance tabs
                for (const width of [900, 1280]) {
                  host.style.width = width + "px";
                  host.style.height = "700px";
                  flushSync(() =>
                    reactRoot.render(
                      h(SettingsPage, {
                        activeTab: "runtimes",
                        onTabChange: noop,
                        onClose: noop,
                        systemInfo: null,
                        runtimes: sampleRuntimes,
                        mcpServers: [],
                        remoteHosts: [],
                        onRemoteHostsChange: asyncNoop,
                        remoteReady: false,
                        onRemoteRetry: noop,
                        bots: [],
                        channels: [],
                        milestones: null,
                        onRefresh: asyncNoop,
                        onOpenCreateBot: noop,
                      })
                    )
                  );
                  const bar = document.querySelector(".settings-topbar");
                  const closeBtn = bar?.querySelector(".icon-btn");
                  const barRect = bar?.getBoundingClientRect();
                  const closeRect = closeBtn?.getBoundingClientRect();
                  locReport["settingsRuntimes_" + width] = {
                    closeInsideBar: Boolean(
                      barRect && closeRect && closeRect.right <= barRect.right + 1 && closeRect.left >= barRect.left - 1
                    ),
                    topbarOverflowX: measureOverflow(".settings-topbar").overflowX,
                    bodyOverflowX: measureOverflow(".settings-main").overflowX,
                    unexpectedHan: locale === "en-US" ? findUnexpectedHan(host) : [],
                  };
                }

                // 2. SubsessionCard across narrow (480), medium (900), wide (1280)
                for (const width of [480, 900, 1280]) {
                  host.style.width = width + "px";
                  host.style.height = "300px";
                  flushSync(() =>
                    reactRoot.render(
                      h("div", { style: { width: "100%", padding: "12px", boxSizing: "border-box" } },
                        h(SubsessionCard, {
                          block: sampleSubsessionBlock,
                          fullText: "All checks passed cleanly.",
                        })
                      )
                    )
                  );
                  locReport["subsessionCard_" + width] = {
                    cardOverflowX: measureOverflow(".subsession-card").overflowX,
                    hostOverflowX: measureOverflow(null).overflowX,
                    unexpectedHan: locale === "en-US" ? findUnexpectedHan(host) : [],
                  };
                }

                // 3. TerminalCheatsheet at narrow (480) and medium (900)
                for (const width of [480, 900]) {
                  host.style.width = width + "px";
                  host.style.height = "520px";
                  flushSync(() =>
                    reactRoot.render(
                      h(TerminalCheatsheet, {
                        target: {
                          id: "t1",
                          channelId: "c1",
                          cwd: "/home/dev/demo",
                          title: "Terminal 1",
                          pid: 1234,
                          shell: "bash",
                          status: "running",
                          controlOwner: "user",
                        },
                        dismiss: noop,
                        focusPane: noop,
                      })
                    )
                  );
                  locReport["terminalCheatsheet_" + width] = {
                    bodyOverflowX: measureOverflow(".term-dialog-body").overflowX,
                    unexpectedHan: locale === "en-US" ? findUnexpectedHan(host) : [],
                  };
                }

                // 4. NotificationCenter at 480px and 900px
                host.style.width = "480px";
                host.style.height = "600px";
                flushSync(() =>
                  reactRoot.render(
                    h(NotificationCenter, {
                      open: true,
                      anchorRef,
                      notifications: sampleNotifications,
                      offers: [],
                      bots: [],
                      mutedChannelIds: [],
                      onClose: noop,
                      onOpenNotification: noop,
                      onOpenSettings: noop,
                      showToast: noop,
                    })
                  )
                );
                locReport.notificationCenter = {
                  panelOverflowX: measureOverflow(".notif-popover").overflowX,
                  unexpectedHan: locale === "en-US" ? findUnexpectedHan(document.querySelector(".notif-popover")) : [],
                };

                // 5. BrowserDataImportModal at 900px
                host.style.width = "900px";
                host.style.height = "680px";
                flushSync(() =>
                  reactRoot.render(
                    h(BrowserDataImportModal, {
                      partition: "persist:test",
                      profileLabel: "Default",
                      onClose: noop,
                      onHistoryImported: noop,
                      onToast: noop,
                    })
                  )
                );
                await new Promise((r) => setTimeout(r, 50));
                locReport.browserImport = {
                  modalOverflowX: measureOverflow(".browser-import-modal").overflowX,
                  unexpectedHan: locale === "en-US" ? findUnexpectedHan(host) : [],
                };

                // 6. AgentHistoryPanel at narrow (480) and medium (900)
                for (const width of [480, 900]) {
                  host.style.width = width + "px";
                  host.style.height = "560px";
                  flushSync(() =>
                    reactRoot.render(
                      h(AgentHistoryPanel, {
                        project: sampleProject,
                        onOpenChannel: asyncNoop,
                        onRestored: noop,
                        onToast: noop,
                      })
                    )
                  );
                  await new Promise((r) => setTimeout(r, 50));
                  locReport["agentHistory_" + width] = {
                    panelOverflowX: measureOverflow(".ah-panel").overflowX,
                    unexpectedHan: locale === "en-US" ? findUnexpectedHan(host) : [],
                  };
                }

                report[locale] = locReport;
              }

              document.querySelector("body > pre").textContent = JSON.stringify(report);
            }

            run().catch((err) => {
              document.querySelector("body > pre").textContent = JSON.stringify({ error: String(err?.stack || err) });
            });
          `;
        },
      },
    ],
    build: { write: false, rollupOptions: { input: entry } },
  });

  if (Array.isArray(output) || !("output" in output)) throw new Error("Expected a single browser bundle");
  const bundle = output.output.find(
    (chunk): chunk is Extract<typeof chunk, { type: "chunk" }> => chunk.type === "chunk" && chunk.isEntry
  );
  if (!bundle) throw new Error("Missing browser bundle");

  const styles = await Promise.all(
    ["tokens.css", "styles.css", "components/agent-history.css"].map((file) =>
      readFile(join(root, "src", file), "utf8")
    )
  );
  const html =
    '<!doctype html><meta charset=utf-8><link rel=stylesheet href=/style.css><div id=app style="width:1280px;height:700px;display:flex"></div><pre></pre><script type=module src=/app.js></script>';
  const server = createServer((req, res) => {
    if (req.url === "/app.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(bundle.code);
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
      const profile = await mkdtemp(join(tmpdir(), "hao-bilingual-layout-"));
      profiles.push(profile);
      const args = [
        "--headless=new",
        "--disable-gpu",
        "--disable-features=Vulkan",
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--disable-background-networking",
        "--user-data-dir=" + profile,
        "--virtual-time-budget=6000",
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
    expect(result, "Missing bilingual layout report").toBeTruthy();
    expect(result.error).toBeUndefined();

    for (const locale of ["zh-CN", "en-US"] as const) {
      const r = result[locale];
      expect(r, `Missing report for ${locale}`).toBeTruthy();

      for (const width of [900, 1280]) {
        const s = r[`settingsRuntimes_${width}`];
        expect(s.closeInsideBar, `${locale} SettingsPage@${width} close button inside bar`).toBe(true);
        expect(s.topbarOverflowX, `${locale} SettingsPage@${width} topbar overflow`).toBeLessThanOrEqual(2);
        expect(s.bodyOverflowX, `${locale} SettingsPage@${width} main overflow`).toBeLessThanOrEqual(2);
        if (locale === "en-US") {
          expect(s.unexpectedHan, `en-US SettingsPage@${width} Han leakage`).toEqual([]);
        }
      }

      for (const width of [480, 900, 1280]) {
        const c = r[`subsessionCard_${width}`];
        expect(c.cardOverflowX, `${locale} SubsessionCard@${width} overflow`).toBeLessThanOrEqual(2);
        expect(c.hostOverflowX, `${locale} SubsessionCard@${width} host overflow`).toBeLessThanOrEqual(2);
        if (locale === "en-US") {
          expect(c.unexpectedHan, `en-US SubsessionCard@${width} Han leakage`).toEqual([]);
        }
      }

      for (const width of [480, 900]) {
        const t = r[`terminalCheatsheet_${width}`];
        expect(t.bodyOverflowX, `${locale} TerminalCheatsheet@${width} overflow`).toBeLessThanOrEqual(2);
        if (locale === "en-US") {
          expect(t.unexpectedHan, `en-US TerminalCheatsheet@${width} Han leakage`).toEqual([]);
        }
      }

      expect(r.notificationCenter.panelOverflowX, `${locale} NotificationCenter overflow`).toBeLessThanOrEqual(2);
      expect(r.browserImport.modalOverflowX, `${locale} BrowserDataImportModal overflow`).toBeLessThanOrEqual(2);
      if (locale === "en-US") {
        expect(r.notificationCenter.unexpectedHan, "en-US NotificationCenter Han leakage").toEqual([]);
        expect(r.browserImport.unexpectedHan, "en-US BrowserDataImportModal Han leakage").toEqual([]);
      }

      for (const width of [480, 900]) {
        const ah = r[`agentHistory_${width}`];
        expect(ah.panelOverflowX, `${locale} AgentHistoryPanel@${width} overflow`).toBeLessThanOrEqual(2);
        if (locale === "en-US") {
          expect(ah.unexpectedHan, `en-US AgentHistoryPanel@${width} Han leakage`).toEqual([]);
        }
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
