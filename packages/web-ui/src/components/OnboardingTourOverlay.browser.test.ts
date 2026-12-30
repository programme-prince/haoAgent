import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "vite";
import { expect, it } from "vitest";

function executable(file: string | undefined): file is string {
  if (!file) return false;
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

const chrome =
  process.env.CHROME_BIN && executable(process.env.CHROME_BIN)
    ? process.env.CHROME_BIN
    : [
        process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
        process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe"),
        "/usr/bin/chromium",
        "/usr/bin/google-chrome",
      ].find(executable);

async function runFixture(fixture: string, windowSize = "1280,720", extraArgs: string[] = []) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:onboarding-tour-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "onboarding-tour-fixture",
        resolveId(id) {
          return id === entry ? join(root, "onboarding-tour-fixture.js") : undefined;
        },
        load(id) {
          return id.replaceAll("\\", "/") === join(root, "onboarding-tour-fixture.js").replaceAll("\\", "/")
            ? fixture
            : undefined;
        },
      },
    ],
    build: { write: false, rollupOptions: { input: entry } },
  });
  if (Array.isArray(output) || !("output" in output)) throw new Error("Expected browser bundle");
  const bundle = output.output.find((chunk) => chunk.type === "chunk" && chunk.isEntry);
  if (!bundle || bundle.type !== "chunk") throw new Error("Missing browser bundle");
  const styles = await Promise.all([
    readFile(join(root, "src", "tokens.css"), "utf8"),
    readFile(join(root, "src", "styles.css"), "utf8"),
    readFile(join(root, "src", "claude-theme.css"), "utf8"),
    readFile(join(root, "src", "components", "onboarding-guide.css"), "utf8"),
  ]);
  const server = createServer((req, res) => {
    if (req.url === "/app.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(bundle.code);
    } else if (req.url === "/style.css") {
      res.setHeader("Content-Type", "text/css");
      res.end(styles.join("\n"));
    } else {
      res.end(
        '<!doctype html><meta charset=utf-8><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><body style="margin:0;"><div id="app" style="height:100vh;"></div><pre style="display:none"></pre><script type="module" src="/app.js"></script>'
      );
    }
  });
  const profile = await mkdtemp(join(tmpdir(), "hao-onboarding-tour-"));
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing browser port");
    const args = [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--disable-dev-shm-usage",
      "--no-sandbox",
      `--window-size=${windowSize}`,
      `--user-data-dir=${profile}`,
      "--virtual-time-budget=12000",
      ...extraArgs,
      "--dump-dom",
      `http://127.0.0.1:${address.port}`,
    ];
    const { stdout } = await promisify(execFile)(chrome!, args, {
      encoding: "utf8",
      timeout: 45_000,
      maxBuffer: 6_000_000,
      windowsHide: true,
    });
    const raw = stdout.match(/<pre[^>]*>([^<]+)<\/pre>/)?.[1];
    if (!raw) throw new Error("Missing fixture result: " + stdout.slice(0, 500));
    return JSON.parse(raw);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true });
  }
}

it("runs real-page tour: navigation, next/prev, catalog jump, exit-unmount, progress resume, completion", async (context) => {
  if (!chrome) return context.skip("Chromium not found; set CHROME_BIN to run this browser test.");
  const fixture = `
    import React, { useState } from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { i18n, initI18n } from "./src/i18n/index.ts";
    import { OnboardingHubView } from "./src/components/OnboardingHubView.tsx";
    import { OnboardingTourOverlay } from "./src/components/OnboardingTourOverlay.tsx";
    import { useOnboardingTour } from "./src/components/useOnboardingTour.ts";
    import { getGuideModuleById, isGuideModuleCompleted } from "./src/components/onboarding-guide-registry.ts";

    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const out = {};

    (async () => {
      initI18n();
      await i18n.changeLanguage("zh-CN");

      let view = "onboarding";
      let tab = "runtimes";
      const listeners = new Set();
      const rerender = () => listeners.forEach((fn) => fn());
      const progress = {};
      const patches = [];
      const completedCalls = [];
      let settingsPageClicks = 0;
      let pendingFlushCount = 0;

      function Harness() {
        const [, force] = useState(0);
        React.useEffect(() => {
          const fn = () => force((x) => x + 1);
          listeners.add(fn);
          return () => listeners.delete(fn);
        }, []);

        const schedule = (patch) => {
          patches.push(patch);
          if (patch.lastModuleId) out.lastModuleSeen = patch.lastModuleId;
          for (const [k, v] of Object.entries(patch.progress || {})) {
            progress[k] = { ...(progress[k] || {}), ...(v || {}) };
          }
          out.scheduleCount = (out.scheduleCount || 0) + 1;
        };
        const flush = () => { pendingFlushCount += 1; out.flushCount = pendingFlushCount; };
        const tour = useOnboardingTour({
          guide: { progress },
          navigationState: { showSettings: view === "settings", settingsTab: tab, workspaceView: view },
          onNavigateTarget: (target) => {
            if (target.kind === "settings") { view = "settings"; tab = target.tab; }
            else if (target.kind === "workspace") view = target.view;
            rerender();
          },
          onScheduleProgress: schedule,
          onFlushProgress: flush,
          onModuleCompleted: (mod) => completedCalls.push(mod.id),
          onReturnToHub: () => { view = "onboarding"; rerender(); },
        });
        window.__tour = tour;

        return React.createElement(React.Fragment, null,
          view === "onboarding"
            ? React.createElement(OnboardingHubView, {
                settings: { onboarding: { progress: undefined, guide: { progress } } },
                onClose: () => { view = "chat"; rerender(); },
                onStartQuickStart: () => {},
                onOpenTourModule: (mod) => tour.openModule(mod),
              })
            : view === "tasks"
              ? React.createElement("div", { style: { padding: "30px" } },
                  React.createElement("button", {
                    id: "page-create",
                    "data-onboarding-anchor": "tasks-hub-new",
                    style: { position: "fixed", left: "80px", top: "120px", width: "140px", height: "32px" },
                    onClick: () => { settingsPageClicks += 1; window.__pageClicks = settingsPageClicks; },
                  }, "新建工作项"),
                  React.createElement("div", {
                    "data-onboarding-anchor": "tasks-hub-filter",
                    style: { position: "fixed", left: "80px", top: "200px", width: "260px", height: "40px" },
                  }, "筛选栏"),
                  React.createElement("div", {
                    "data-onboarding-anchor": "tasks-hub-list",
                    style: { position: "fixed", left: "80px", top: "280px", width: "500px", height: "180px" },
                  }, "工作项列表")
                )
              : view === "settings"
                ? React.createElement("div", null,
                    React.createElement("div", { "data-onboarding-anchor": "settings-mcp-servers", style: { width: 200, height: 40 } }, "MCP"))
                : React.createElement("div", null, "chat"),
          React.createElement(OnboardingTourOverlay, { tour })
        );
      }

      const root = createRoot(document.getElementById("app"));
      flushSync(() => root.render(React.createElement(Harness)));

      // 1. Click tasksAndWorkItems card in hub -> switches to tasks page and focuses anchor
      flushSync(() => document.querySelector('[data-module-id="tasksAndWorkItems"]').click());
      await wait(250);
      out.openedOnTasksPage = Boolean(document.querySelector('[data-onboarding-anchor="tasks-hub-new"]'));
      out.initialCounter = document.querySelector('[data-testid="onboarding-tour-counter"]')?.textContent;
      out.shieldPointerEvents = getComputedStyle(document.querySelector(".onboarding-tour-shield")).pointerEvents;
      out.shieldIsHitTarget = document.elementFromPoint(100, 130)?.classList.contains("onboarding-tour-shield");

      // 2. Next step -> moves to filter anchor, focus ring updates
      flushSync(() => document.querySelector('[data-testid="onboarding-tour-next"]').click());
      await wait(200);
      out.afterNextCounter = document.querySelector('[data-testid="onboarding-tour-counter"]')?.textContent;
      const ring = document.querySelector('[data-testid="onboarding-tour-focus-ring"]').getBoundingClientRect();
      const target = document.querySelector('[data-onboarding-anchor="tasks-hub-filter"]').getBoundingClientRect();
      out.ringFollowsTarget = Math.abs(ring.left - (target.left - 4)) < 2 && Math.abs(ring.top - (target.top - 4)) < 2;

      // 3. Catalog jump to step 3
      const catalogBtn = Array.from(document.querySelectorAll(".onboarding-tour-tool-btn"))[0];
      flushSync(() => catalogBtn.click());
      await wait(50);
      const items = document.querySelectorAll(".onboarding-tour-catalog-item");
      out.catalogItems = items.length;
      flushSync(() => items[2].click());
      await wait(150);
      out.afterCatalogJump = document.querySelector('[data-testid="onboarding-tour-counter"]')?.textContent;

      // 4. Exit via Exit button -> overlay unmounted, underlying page clickable again
      const exitBtn = document.querySelector(".onboarding-tour-exit-btn");
      flushSync(() => exitBtn.click());
      await wait(80);
      out.overlayUnmountedAfterExit = !document.querySelector('[data-testid="onboarding-tour-overlay"]');
      flushSync(() => document.getElementById("page-create").click());
      out.underlyingPageClickable = window.__pageClicks === 1;
      out.lastStepSavedOnExit = progress.tasksAndWorkItems?.lastStepId;
      out.hasCompletedStepPickCreate = progress.tasksAndWorkItems?.completedStepIds?.includes("createItem");

      // 5. Return to hub and reopen -> resumes from lastStepId ("locateAndClose", step 3)
      view = "onboarding"; rerender();
      await wait(50);
      flushSync(() => document.querySelector('[data-module-id="tasksAndWorkItems"]').click());
      await wait(200);
      out.resumedCounter = document.querySelector('[data-testid="onboarding-tour-counter"]')?.textContent;

      // 6. Finish module -> completion feedback + completedAt + completed callback
      flushSync(() => document.querySelector('[data-testid="onboarding-tour-next"]').click());
      await wait(100);
      out.showCompletionScreen = Boolean(document.querySelector('[data-testid="onboarding-tour-completion"]'));
      out.completedAtSaved = Boolean(progress.tasksAndWorkItems?.completedAt);
      out.completedCallback = completedCalls.slice();

      // 7. Return to hub -> card shows completed
      const backBtns = Array.from(document.querySelectorAll('[data-testid="onboarding-tour-completion"] button'));
      flushSync(() => backBtns[backBtns.length - 1].click());
      await wait(80);
      out.hubStatusAfterComplete = document.querySelector('[data-module-id="tasksAndWorkItems"]')?.getAttribute("data-status");

      // 8. Missing target fallback: open a module with anchor not rendered in current test harness
      // temporarily render settings automations module where automations-templates is NOT in DOM
      view = "automations"; rerender();
      await wait(30);
      flushSync(() => window.__tour.openModule(getGuideModuleById("automations")));
      await wait(900);
      out.fallbackVisible = Boolean(document.querySelector('[data-testid="onboarding-tour-fallback"]'));
      out.overlayPresentOnMissing = Boolean(document.querySelector('[data-testid="onboarding-tour-overlay"]'));
      // Skip button works when target is missing
      const skipBtn = document.querySelector(".onboarding-tour-fallback button");
      flushSync(() => skipBtn.click());
      await wait(100);
      out.afterSkipOnMissingCounter = document.querySelector('[data-testid="onboarding-tour-counter"]')?.textContent;
      flushSync(() => window.__tour.closeTour());

      document.querySelector("pre").textContent = JSON.stringify(out);
      flushSync(() => root.unmount());
    })().catch((err) => {
      document.querySelector("pre").textContent = JSON.stringify({ error: String(err && err.stack || err), partial: out });
    });
  `;
  const result = await runFixture(fixture);
  expect(result.error).toBeUndefined();
  expect(result).toMatchObject({
    openedOnTasksPage: true,
    initialCounter: "步骤 1 / 3",
    shieldPointerEvents: "auto",
    shieldIsHitTarget: true,
    afterNextCounter: "步骤 2 / 3",
    ringFollowsTarget: true,
    catalogItems: 3,
    afterCatalogJump: "步骤 3 / 3",
    overlayUnmountedAfterExit: true,
    underlyingPageClickable: true,
    lastStepSavedOnExit: "locateAndClose",
    hasCompletedStepPickCreate: true,
    resumedCounter: "步骤 3 / 3",
    showCompletionScreen: true,
    completedAtSaved: true,
    completedCallback: ["tasksAndWorkItems"],
    hubStatusAfterComplete: "completed",
    fallbackVisible: true,
    overlayPresentOnMissing: true,
    afterSkipOnMissingCounter: "步骤 2 / 3",
  });
}, 60_000);

it("supports Esc, ArrowLeft/ArrowRight, input-field safety, and keeps English bubble inside 1280x720 viewport", async (context) => {
  if (!chrome) return context.skip("Chromium not found; set CHROME_BIN to run this browser test.");
  const fixture = `
    import React, { useState } from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { i18n, initI18n } from "./src/i18n/index.ts";
    import { OnboardingTourOverlay } from "./src/components/OnboardingTourOverlay.tsx";
    import { useOnboardingTour } from "./src/components/useOnboardingTour.ts";
    import { getGuideModuleById } from "./src/components/onboarding-guide-registry.ts";

    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const out = {};

    (async () => {
      initI18n();
      await i18n.changeLanguage("en-US");
      let tab = "runtimes";
      const listeners = new Set();
      const rerender = () => listeners.forEach((fn) => fn());
      const progress = {};

      function App() {
        const [, force] = useState(0);
        React.useEffect(() => {
          const fn = () => force((x) => x + 1);
          listeners.add(fn);
          return () => listeners.delete(fn);
        }, []);
        const tour = useOnboardingTour({
          guide: { progress },
          navigationState: { showSettings: true, settingsTab: tab, workspaceView: "chat" },
          onNavigateTarget: (target) => {
            if (target.kind === "settings") tab = target.tab;
            rerender();
          },
          onScheduleProgress: (patch) => {
            for (const [k, v] of Object.entries(patch.progress || {})) {
              progress[k] = { ...(progress[k] || {}), ...(v || {}) };
            }
          },
          onFlushProgress: () => {},
          onReturnToHub: () => {},
        });
        window.__tour = tour;
        return React.createElement(React.Fragment, null,
          tab === "runtimes" && React.createElement("div", {
            "data-onboarding-anchor": "settings-runtimes-list",
            style: { position: "fixed", left: "900px", top: "560px", width: "340px", height: "140px" },
          }, "Engines list"),
          tab === "runtimes" && React.createElement("div", {
            "data-onboarding-anchor": "settings-runtime-auth",
            style: { position: "fixed", left: "1000px", top: "620px", width: "200px", height: "24px" },
          }, "Auth"),
          tab === "bots" && React.createElement("div", {
            "data-onboarding-anchor": "settings-bots-list",
            style: { position: "fixed", left: "60px", top: "300px", width: "360px", height: "200px" },
          }, "Bots list"),
          React.createElement("input", { id: "test-input", type: "text", placeholder: "type here" }),
          React.createElement(OnboardingTourOverlay, { tour })
        );
      }

      const root = createRoot(document.getElementById("app"));
      flushSync(() => root.render(React.createElement(App)));
      flushSync(() => window.__tour.openModule(getGuideModuleById("enginesAndBots")));
      await wait(700);

      // Check English popover stays inside 1280x720 viewport even with target near bottom-right
      const box = document.querySelector(".onboarding-tour-popover").getBoundingClientRect();
      out.popoverFitsViewport = box.left >= 0 && box.top >= 0 && box.right <= window.innerWidth && box.bottom <= window.innerHeight;
      out.viewport = [window.innerWidth, window.innerHeight];

      // ArrowRight on window advances from step 1 to 2 (cross-tab stays runtimes)
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
      await wait(200);
      out.afterArrowRight = document.querySelector('[data-testid="onboarding-tour-counter"]')?.textContent;

      // ArrowLeft goes back to 1
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
      await wait(150);
      out.afterArrowLeft = document.querySelector('[data-testid="onboarding-tour-counter"]')?.textContent;

      // Typing ArrowRight inside input must NOT advance
      const input = document.getElementById("test-input");
      flushSync(() => input.focus());
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
      await wait(100);
      out.insideInputIgnored = document.querySelector('[data-testid="onboarding-tour-counter"]')?.textContent === "Step 1 of 3";

      // Esc exits and unmounts overlay
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await wait(100);
      out.escExited = !document.querySelector('[data-testid="onboarding-tour-overlay"]');

      document.querySelector("pre").textContent = JSON.stringify(out);
      flushSync(() => root.unmount());
    })().catch((err) => {
      document.querySelector("pre").textContent = JSON.stringify({ error: String(err && err.stack || err) });
    });
  `;
  const result = await runFixture(fixture, "1280,720");
  expect(result.error).toBeUndefined();
  expect(result).toMatchObject({
    popoverFitsViewport: true,
    afterArrowRight: "Step 2 of 3",
    afterArrowLeft: "Step 1 of 3",
    insideInputIgnored: true,
    escExited: true,
  });
}, 60_000);
