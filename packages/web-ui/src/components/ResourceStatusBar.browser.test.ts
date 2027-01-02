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

it("polls only while open, stops on close, renders breakdown/groups/states, and avoids overflow in zh-CN & en-US", async (context) => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the resource status bar browser test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }

  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:resource-status-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "resource-status-fixture",
        resolveId(id) {
          if (id === entry) return join(root, "resource-fixture.js");
        },
        load(id) {
          if (id !== join(root, "resource-fixture.js").replaceAll("\\", "/") && id !== join(root, "resource-fixture.js")) {
            return;
          }
          return `
            import React from "react";
            import i18n from "i18next";
            import "./src/test-setup.ts";
            import { createRoot } from "react-dom/client";
            import { ResourceStatusBar } from "./src/components/ResourceStatusBar.tsx";

            let mode = "normal";
            let fetchCalls = 0;

            const makeNormal = (cpuPercent) => ({
              sampledAt: "2027-01-02T00:00:00.000Z",
              host: {
                cpuPercent,
                cpuCoreCount: 8,
                loadAverage1m: 1.25,
                usedMemoryBytes: 8 * 1024 * 1024 * 1024,
                totalMemoryBytes: 16 * 1024 * 1024 * 1024,
                availableMemorySource: "win32_os",
              },
              haoagent: {
                main: 120 * 1024 * 1024,
                daemon: 90 * 1024 * 1024,
                renderers: [{ pid: 200, memoryBytes: 210 * 1024 * 1024 }],
                utility: 80 * 1024 * 1024,
                totalMemoryBytes: 500 * 1024 * 1024,
                desktopMetricsAvailable: true,
              },
              agents: [
                {
                  sessionId: "ch_1:jiejie",
                  label: "jiejie · haoAgent Project Workspace Long Name",
                  workspaceId: "p1",
                  workspaceName: "haoAgent",
                  workspacePath: "D:/haoAgent",
                  pid: 800,
                  cpuPercent: 14.2,
                  memoryBytes: 320 * 1024 * 1024,
                },
              ],
              terminals: [
                {
                  sessionId: "t1",
                  label: "PowerShell",
                  shell: "powershell",
                  workspaceId: "p1",
                  workspaceName: "haoAgent",
                  pid: 900,
                  cpuPercent: 2.1,
                  memoryBytes: 64 * 1024 * 1024,
                },
                {
                  sessionId: "t2",
                  label: "Unmeasured Shell",
                  shell: "cmd",
                  workspaceId: "w1",
                  workspaceName: "haohao-resource-panel-b1",
                  cpuPercent: null,
                  memoryBytes: null,
                },
              ],
              browsers: [
                { label: "localhost:5173", webContentsId: 5, pid: 1100, memoryBytes: 110 * 1024 * 1024 },
              ],
              breakdown: {
                haoagentBytes: 500 * 1024 * 1024,
                agentsBytes: 320 * 1024 * 1024,
                terminalsBytes: 64 * 1024 * 1024,
                browsersBytes: 110 * 1024 * 1024,
                trackedBytes: 994 * 1024 * 1024,
                otherBytes: 8 * 1024 * 1024 * 1024 - 994 * 1024 * 1024,
              },
              unmeasuredTerminalCount: 1,
            });

            const fetchMetrics = async () => {
              fetchCalls += 1;
              if (mode === "error") {
                throw new Error("daemon unreachable");
              }
              if (mode === "unsupported") {
                return {
                  ...makeNormal(null),
                  agents: [],
                  terminals: [],
                  browsers: [],
                  unmeasuredTerminalCount: 0,
                  error: "Unsupported platform",
                  errorCode: "unsupported_platform",
                };
              }
              if (mode === "empty") {
                return {
                  ...makeNormal(18.0),
                  agents: [],
                  terminals: [],
                  browsers: [],
                  unmeasuredTerminalCount: 0,
                };
              }
              return makeNormal(fetchCalls === 1 ? null : 36.4);
            };

            const host = document.createElement("div");
            host.style.cssText = "position:fixed;left:0;right:0;bottom:0;height:26px;display:flex;justify-content:flex-end;align-items:center;padding:0 12px;";
            document.body.appendChild(host);

            createRoot(host).render(
              React.createElement(ResourceStatusBar, {
                fetchMetrics,
                pollIntervalMs: 250,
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
              // Must NOT poll before opening.
              await sleep(400);
              const callsBeforeOpen = fetchCalls;

              const trigger = document.querySelector("[data-resource-trigger]");
              trigger.click();
              await waitFor(() => document.querySelector(".resource-popover"), "popover open");
              await waitFor(() => fetchCalls >= 2, "open poll triggered");

              const pop = document.querySelector(".resource-popover");
              const popRect = pop.getBoundingClientRect();
              const triggerRect = trigger.getBoundingClientRect();
              const segmentCount = pop.querySelectorAll("[data-segment]").length;
              const groups = Array.from(pop.querySelectorAll("[data-workspace-group]")).map((el) =>
                el.getAttribute("data-workspace-group")
              );
              const hasUnmeasuredSummary = Boolean(pop.querySelector("[data-unmeasured-summary]"));
              const zhNoOverflow = pop.scrollWidth <= pop.clientWidth + 1;

              // Switch to en-US and verify zero horizontal overflow.
              await i18n.changeLanguage("en-US");
              await waitFor(() => pop.textContent.includes("Resource Manager"), "en-US rendered");
              const enNoOverflow = pop.scrollWidth <= pop.clientWidth + 1;
              const enLocalOnly = pop.textContent.includes("Local only");

              // Test empty state
              mode = "empty";
              pop.querySelector('button[aria-label="Refresh resources"]').click();
              await waitFor(() => Boolean(pop.querySelector('[data-resource-state="empty"]')), "empty state");
              const sawEmpty = true;

              // Test unsupported platform state
              mode = "unsupported";
              pop.querySelector('button[aria-label="Refresh resources"]').click();
              await waitFor(() => Boolean(pop.querySelector('[data-resource-state="unsupported"]')), "unsupported state");
              const sawUnsupportedAlert = Boolean(pop.querySelector('[role="alert"]'));

              // Test error state
              mode = "error";
              pop.querySelector('button[aria-label="Refresh resources"]').click();
              await waitFor(
                () => Boolean(pop.querySelector('[role="alert"]')?.textContent?.includes("daemon unreachable")),
                "error alert"
              );
              const sawErrorAlert = true;

              // Escape inside an open modal must NOT close the popover.
              const modal = document.createElement("div");
              modal.setAttribute("aria-modal", "true");
              const modalInput = document.createElement("input");
              modal.appendChild(modalInput);
              document.body.appendChild(modal);
              modalInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
              const stayedOpenDuringModal = Boolean(document.querySelector(".resource-popover"));
              modal.remove();

              // Escape closes popover and returns focus to trigger.
              document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
              await waitFor(() => !document.querySelector(".resource-popover"), "popover closed on Escape");
              const focusedBack = document.activeElement === trigger;

              // Polling MUST stop after closing.
              const callsRightAfterClose = fetchCalls;
              await sleep(650);
              const callsAfterClosedWait = fetchCalls;

              const report = {
                callsBeforeOpen,
                aboveTrigger: popRect.bottom <= triggerRect.top + 1,
                insideViewport:
                  popRect.left >= 0 &&
                  popRect.right <= document.documentElement.clientWidth + 1 &&
                  popRect.top >= 0,
                popoverWidthOk: popRect.width <= 441,
                segmentCount,
                groups,
                hasUnmeasuredSummary,
                zhNoOverflow,
                enNoOverflow,
                enLocalOnly,
                sawEmpty,
                sawUnsupportedAlert,
                sawErrorAlert,
                stayedOpenDuringModal,
                focusedBack,
                stoppedPollingAfterClose: callsAfterClosedWait === callsRightAfterClose,
                callsRightAfterClose,
                callsAfterClosedWait,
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
  const extraCss = cssAssets
    .map((asset) => String("source" in asset ? asset.source : ""))
    .join("\n");
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${tokensCss}\n${extraCss}</style></head><body><script type="module" src="/fixture.js"></script></body></html>`;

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
      const profile = await mkdtemp(join(tmpdir(), "haoagent-resource-browser-"));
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

    if (!parsed) throw new Error(`ResourceStatusBar browser test failed: ${lastError}`);
    expect(parsed.error).toBeUndefined();
    expect(parsed.callsBeforeOpen).toBe(0);
    expect(parsed.aboveTrigger).toBe(true);
    expect(parsed.insideViewport).toBe(true);
    expect(parsed.popoverWidthOk).toBe(true);
    expect(parsed.segmentCount).toBe(5);
    expect(parsed.groups).toEqual(["haoAgent", "haohao-resource-panel-b1"]);
    expect(parsed.hasUnmeasuredSummary).toBe(true);
    expect(parsed.zhNoOverflow).toBe(true);
    expect(parsed.enNoOverflow).toBe(true);
    expect(parsed.enLocalOnly).toBe(true);
    expect(parsed.sawEmpty).toBe(true);
    expect(parsed.sawUnsupportedAlert).toBe(true);
    expect(parsed.sawErrorAlert).toBe(true);
    expect(parsed.stayedOpenDuringModal).toBe(true);
    expect(parsed.focusedBack).toBe(true);
    expect(parsed.stoppedPollingAfterClose).toBe(true);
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
