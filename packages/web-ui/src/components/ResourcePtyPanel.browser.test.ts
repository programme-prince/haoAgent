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

const launchTimeout = 20_000;
const resultElement = /<pre>([^<]+)<\/pre>/;
const startupCrash = /GPU process isn't usable|GPU process (?:exited unexpectedly|launch failed)|no usable sandbox|running as root without --no-sandbox|failed to (?:initialize|move to new) namespace|(?:FATAL|ERROR):[^\n]*sandbox[^\n]*(?:denied|failed)/i;

it("supports PTY tab inventory, orphan banner, refusal notices, busy double-click End All PromptCard, restartDaemon, and bilingual layout", async (context) => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the ResourcePtyPanel browser test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }

  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:resource-pty-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "resource-pty-fixture",
        resolveId(id) {
          if (id === entry) return join(root, "resource-pty-fixture.js");
        },
        load(id) {
          if (id !== join(root, "resource-pty-fixture.js").replaceAll("\\", "/") && id !== join(root, "resource-pty-fixture.js")) {
            return;
          }
          return `
            import React from "react";
            import i18n from "i18next";
            import "./src/test-setup.ts";
            import { createRoot } from "react-dom/client";
            import { ResourceStatusBar } from "./src/components/ResourceStatusBar.tsx";

            const ORPHAN_ID = "11111111-1111-1111-1111-111111111111";
            const BUSY_ID = "22222222-2222-2222-2222-222222222222";
            const ATTACHED_ID = "33333333-3333-3333-3333-333333333333";

            let sessions = [
              {
                id: ORPHAN_ID,
                cwd: "D:/workspace/very/long/path/to/verify/no/horizontal/overflow/in/popover",
                shell: "powershell",
                cols: 80,
                rows: 24,
                pid: 4100,
                status: "running",
                bufferTruncated: false,
                updatedAt: Date.now() - 3000,
                startedAt: 1000,
                attachedClientCount: 0,
                boundTabCount: 0,
                agentOwnership: "absent",
                isOrphan: true,
              },
              {
                id: BUSY_ID,
                cwd: "D:/workspace/haoAgent",
                shell: "shell",
                cols: 80,
                rows: 24,
                pid: 4200,
                status: "running",
                bufferTruncated: false,
                updatedAt: Date.now() - 1000,
                startedAt: 2000,
                attachedClientCount: 0,
                boundTabCount: 0,
                agentOwnership: "present",
                agentLaunch: { agent: "codex", mode: "new" },
                isOrphan: false,
              },
              {
                id: ATTACHED_ID,
                cwd: "D:/workspace/haoAgent",
                shell: "cmd",
                cols: 80,
                rows: 24,
                pid: 4300,
                status: "running",
                bufferTruncated: false,
                updatedAt: Date.now(),
                startedAt: 3000,
                attachedClientCount: 1,
                boundTabCount: 1,
                agentOwnership: "absent",
                isOrphan: false,
              },
            ];
            let bindings = {
              [ORPHAN_ID]: { tabOpen: false, attached: false },
              [BUSY_ID]: { tabOpen: false, attached: false },
              [ATTACHED_ID]: { tabOpen: true, attached: true },
            };
            const killCalls = [];
            let restartCalls = 0;

            const ptyAdapter = {
              listSessions: async () => ({ persistent: true, sessions: [...sessions] }),
              getBindings: async () => ({ ...bindings }),
              killSessions: async (req) => {
                killCalls.push(req);
                if (req.ids.length === 1 && req.ids[0] === ATTACHED_ID && !req.force) {
                  return {
                    ok: false,
                    results: [{ id: ATTACHED_ID, outcome: "refused", reason: "attached" }],
                    killedCount: 0,
                    alreadyExitedCount: 0,
                    refusedCount: 1,
                    unverifiableCount: 0,
                  };
                }
                if (req.force) {
                  sessions = [];
                  bindings = {};
                }
                return {
                  ok: true,
                  results: req.ids.map((id) => ({ id, outcome: "killed" })),
                  killedCount: req.ids.length,
                  alreadyExitedCount: 0,
                  refusedCount: 0,
                  unverifiableCount: 0,
                };
              },
              restartDaemon: async () => {
                restartCalls += 1;
                return { ok: true, pid: 9988 };
              },
            };

            const fetchMetrics = async () => ({
              sampledAt: "2027-01-02T00:00:00.000Z",
              host: {
                cpuPercent: 22.5,
                cpuCoreCount: 8,
                loadAverage1m: 0.8,
                usedMemoryBytes: 4 * 1024 * 1024 * 1024,
                totalMemoryBytes: 16 * 1024 * 1024 * 1024,
                availableMemorySource: "win32_os",
              },
              haoagent: {
                main: 100 * 1024 * 1024,
                renderers: [],
                totalMemoryBytes: 100 * 1024 * 1024,
                desktopMetricsAvailable: true,
              },
              agents: [],
              terminals: [],
              browsers: [],
              breakdown: {
                haoagentBytes: 100 * 1024 * 1024,
                agentsBytes: 0,
                terminalsBytes: 0,
                browsersBytes: 0,
                trackedBytes: 100 * 1024 * 1024,
                otherBytes: 3900 * 1024 * 1024,
              },
              unmeasuredTerminalCount: 0,
            });

            const host = document.createElement("div");
            host.style.cssText = "position:fixed;left:0;right:0;bottom:0;height:26px;display:flex;justify-content:flex-end;align-items:center;padding:0 12px;";
            document.body.appendChild(host);

            createRoot(host).render(
              React.createElement(ResourceStatusBar, {
                fetchMetrics,
                ptyAdapter,
                pollIntervalMs: 60000,
              })
            );

            const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
            const waitFor = async (check, label, timeoutMs = 4000) => {
              const start = Date.now();
              while (Date.now() - start < timeoutMs) {
                if (check()) return;
                await sleep(20);
              }
              throw new Error("Timed out waiting for: " + label);
            };

            async function run() {
              await waitFor(() => document.querySelector("[data-resource-trigger]"), "trigger");
              document.querySelector("[data-resource-trigger]").click();
              await waitFor(() => document.querySelector('[data-resources-orphan-banner="true"]'), "resources orphan banner");

              // Switch to PTY tab
              document.querySelector('[data-resource-tab="ptys"]').click();
              await waitFor(() => document.querySelector('[data-pty-panel="true"]'), "pty panel");
              await waitFor(() => document.querySelector('[data-pty-orphan-banner="true"]'), "pty orphan banner");

              const pop = document.querySelector(".resource-popover");
              const zhNoOverflow = pop.scrollWidth <= pop.clientWidth + 1;
              const orphanBadgeCount = pop.querySelectorAll('[data-pty-orphan-badge="true"]').length;

              // Single kill on attached session must show refusal notice
              pop.querySelector('[data-pty-end-id="' + ATTACHED_ID + '"]').click();
              await waitFor(() => pop.querySelector('[data-pty-notice="warning"]'), "refused notice");
              const sawAttachedRefusal = pop.querySelector('[data-pty-notice="warning"]').textContent.includes("连接");

              // Open End All confirmation (PromptCard)
              pop.querySelector('[data-pty-end-all="true"]').click();
              await waitFor(() => pop.querySelector('[data-pty-confirm="end_all"] .user-question-form'), "end all prompt card");
              const hasBusyWarning = Boolean(pop.querySelector('[data-pty-busy-warning="true"]'));

              // Escape should cancel PromptCard WITHOUT closing popover
              document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
              await waitFor(() => !pop.querySelector('[data-pty-confirm="end_all"]'), "prompt card dismissed on Escape");
              const popoverStayedOpenAfterEsc = Boolean(document.querySelector(".resource-popover"));

              // Reopen End All: FIRST click while busy must arm double-confirmation and NOT call killSessions!
              const killCallsBeforeFirstClick = killCalls.length;
              pop.querySelector('[data-pty-end-all="true"]').click();
              await waitFor(() => pop.querySelector('[data-pty-confirm-end-all="true"]'), "end all confirm btn");
              pop.querySelector('[data-pty-confirm-end-all="true"]').click();
              await waitFor(() => pop.querySelector('[data-pty-work-started="true"]'), "workStarted warning");
              const armedAfterFirstClick = pop.querySelector('[data-pty-confirm-end-all="true"]').getAttribute("data-armed-busy") === "true";
              const didNotKillOnFirstClick = killCalls.length === killCallsBeforeFirstClick;

              // Switch to en-US while armed PromptCard is open and check zero overflow
              await i18n.changeLanguage("en-US");
              await waitFor(() => pop.textContent.includes("End all terminals?"), "en-US prompt rendered");
              const enNoOverflow = pop.scrollWidth <= pop.clientWidth + 1;

              // SECOND click MUST execute killSessions with force: true
              pop.querySelector('[data-pty-confirm-end-all="true"]').click();
              await waitFor(() => killCalls.length === killCallsBeforeFirstClick + 1, "kill called on second click");
              const secondClickReq = killCalls[killCalls.length - 1];
              const executedForceKill = Boolean(secondClickReq.force) && secondClickReq.ids.length === 3;

              // Restart daemon PromptCard
              await waitFor(() => pop.querySelector('[data-pty-state="empty"]'), "empty after kill all");
              pop.querySelector('[data-pty-restart-daemon="true"]').click();
              await waitFor(() => pop.querySelector('[data-pty-confirm-restart="true"]'), "restart confirm btn");
              pop.querySelector('[data-pty-confirm-restart="true"]').click();
              await waitFor(() => restartCalls === 1, "restartDaemon called");
              await waitFor(() => pop.textContent.includes("9988"), "restart pid feedback");

              const report = {
                zhNoOverflow,
                enNoOverflow,
                orphanBadgeCount,
                sawAttachedRefusal,
                hasBusyWarning,
                popoverStayedOpenAfterEsc,
                armedAfterFirstClick,
                didNotKillOnFirstClick,
                executedForceKill,
                restartCalls,
              };
              const pre = document.createElement("pre");
              pre.textContent = JSON.stringify(report);
              document.body.appendChild(pre);
            }

            run().catch((err) => {
              const pre = document.createElement("pre");
              pre.textContent = JSON.stringify({ error: String(err) });
              document.body.appendChild(pre);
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

  const bundle = Array.isArray(output) ? output[0] : output;
  const jsAsset = "output" in bundle ? bundle.output.find((item) => item.type === "chunk") : undefined;
  const cssAssets =
    "output" in bundle
      ? bundle.output.filter((item) => item.type === "asset" && item.fileName.endsWith(".css"))
      : [];
  if (!jsAsset) throw new Error("Fixture bundle missing JS chunk");

  const tokensCss = await readFile(join(root, "src/tokens.css"), "utf8");
  const stylesCss = await readFile(join(root, "src/styles.css"), "utf8");
  const extraCss = cssAssets
    .map((asset) => String("source" in asset ? asset.source : ""))
    .join("\n");
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${tokensCss}\n${stylesCss}\n${extraCss}</style></head><body><script type="module" src="/fixture.js"></script></body></html>`;

  const server = createServer((req, res) => {
    if (req.url === "/fixture.js") {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      res.end(jsAsset.code);
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });

  const profiles: string[] = [];
  const crashedProfiles = new Set<string>();
  const exec = promisify(execFile);

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Failed to bind fixture server");
    const url = `http://127.0.0.1:${address.port}/`;

    let lastError = "";
    let parsed: Record<string, unknown> | null = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const profile = await mkdtemp(join(tmpdir(), "haoagent-pty-browser-"));
      profiles.push(profile);
      try {
        const { stdout } = await exec(
          chrome,
          [
            "--headless=new",
            "--disable-gpu",
            "--no-sandbox",
            "--disable-dev-shm-usage",
            "--window-size=900,680",
            `--user-data-dir=${profile}`,
            "--dump-dom",
            "--virtual-time-budget=12000",
            url,
          ],
          { timeout: launchTimeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true }
        );
        const match = stdout.match(resultElement);
        if (!match) {
          lastError = `Attempt ${attempt}: missing <pre> report`;
          continue;
        }
        const htmlEntities: Record<string, string> = {
          "&quot;": "\"",
          "&lt;": "<",
          "&gt;": ">",
          "&amp;": "&",
        };
        const decoded = match[1].replace(/&(?:quot|lt|gt|amp);/g, (entity) => htmlEntities[entity] ?? entity);
        parsed = JSON.parse(decoded) as Record<string, unknown>;
        break;
      } catch (err) {
        const e = err as ExecFileException & { stderr?: string };
        lastError = `Attempt ${attempt}: ${e.message} ${e.stderr ?? ""}`;
        if (startupCrash.test(e.stderr ?? "")) {
          crashedProfiles.add(profile);
        }
      }
    }

    if (!parsed) throw new Error(`ResourcePtyPanel browser test failed: ${lastError}`);
    expect(parsed.error).toBeUndefined();
    expect(parsed.zhNoOverflow).toBe(true);
    expect(parsed.enNoOverflow).toBe(true);
    expect(parsed.orphanBadgeCount).toBe(1);
    expect(parsed.sawAttachedRefusal).toBe(true);
    expect(parsed.hasBusyWarning).toBe(true);
    expect(parsed.popoverStayedOpenAfterEsc).toBe(true);
    expect(parsed.armedAfterFirstClick).toBe(true);
    expect(parsed.didNotKillOnFirstClick).toBe(true);
    expect(parsed.executedForceKill).toBe(true);
    expect(parsed.restartCalls).toBe(1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await Promise.all(
      profiles
        .filter((p) => !crashedProfiles.has(p))
        .map((p) => rm(p, { recursive: true, force: true }))
    );
    await Promise.all(
      [...crashedProfiles].map((p) => rm(p, { recursive: true, force: true }).catch(() => {}))
    );
  }
}, 120_000);
