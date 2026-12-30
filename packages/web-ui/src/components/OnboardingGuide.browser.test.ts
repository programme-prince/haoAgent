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

async function runFixture(fixture: string, windowSize = "1280,900") {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:onboarding-guide-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "onboarding-guide-fixture",
        resolveId(id) {
          return id === entry ? join(root, "onboarding-guide-fixture.js") : undefined;
        },
        load(id) {
          return id.replaceAll("\\", "/") === join(root, "onboarding-guide-fixture.js").replaceAll("\\", "/")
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
        '<!doctype html><meta charset=utf-8><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><body style="margin:0;"><div id="app" style="height:100vh;display:flex;"></div><pre style="display:none"></pre><script type="module" src="/app.js"></script>'
      );
    }
  });
  const profile = await mkdtemp(join(tmpdir(), "hao-onboarding-guide-"));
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
      "--virtual-time-budget=8000",
      "--dump-dom",
      `http://127.0.0.1:${address.port}`,
    ];
    const { stdout } = await promisify(execFile)(chrome!, args, {
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 4_000_000,
      windowsHide: true,
    });
    const raw = stdout.match(/<pre[^>]*>([^<]+)<\/pre>/)?.[1];
    if (!raw) throw new Error("Missing fixture result");
    return JSON.parse(raw);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true });
  }
}

it("opens the guide hub, filters modules, invokes quickStart and tour callbacks, and returns to chat", async (context) => {
  if (!chrome) return context.skip("Chromium not found; set CHROME_BIN to run this browser test.");
  const fixture = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { i18n, initI18n } from "./src/i18n/index.ts";
    import { OnboardingHubView } from "./src/components/OnboardingHubView.tsx";

    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    (async () => {
      initI18n();
      await i18n.changeLanguage("zh-CN");
      const events = [];
      const root = createRoot(document.getElementById("app"));
      flushSync(() => root.render(React.createElement(OnboardingHubView, {
        settings: {
          onboardingCompletedAt: "2026-12-30T10:00:00.000Z",
          onboarding: { progress: undefined, guide: { progress: { teamCollaboration: { lastStepId: "orchestrator" } } } },
        },
        onClose: () => events.push("close"),
        onStartQuickStart: () => events.push("quickStart"),
        onOpenTourModule: (mod) => events.push("tour:" + mod.id),
      })));

      const initialCards = document.querySelectorAll(".onboarding-guide-card").length;
      const desktopColumns = getComputedStyle(document.querySelector(".onboarding-guide-grid")).gridTemplateColumns.split(" ").length;
      const completedStatus = document.querySelector('[data-module-id="quickStart"]')?.getAttribute("data-status");
      const continueStatus = document.querySelector('[data-module-id="teamCollaboration"]')?.getAttribute("data-status");

      flushSync(() => document.querySelector('[data-module-id="quickStart"]')?.click());
      flushSync(() => document.querySelector('[data-module-id="browserTakeover"]')?.click());
      // Category filter to settings only (2 modules: enginesAndBots, skillsAndMcp)
      const filterBtns = Array.from(document.querySelectorAll(".onboarding-hub-filter-btn"));
      const settingsTabBtn = filterBtns.find((b) => b.textContent?.includes("设置"));
      flushSync(() => settingsTabBtn?.click());
      const settingsFilteredCards = document.querySelectorAll(".onboarding-guide-card").length;

      // Close / return button (top right last button)
      const closeBtn = document.querySelector(".onboarding-hub-actions button[aria-label]");
      flushSync(() => closeBtn?.click());

      document.querySelector("pre").textContent = JSON.stringify({
        initialCards,
        desktopColumns,
        completedStatus,
        continueStatus,
        settingsFilteredCards,
        events,
      });
      flushSync(() => root.unmount());
    })().catch((err) => {
      document.querySelector("pre").textContent = JSON.stringify({ error: String(err) });
    });
  `;
  const result = await runFixture(fixture);
  expect(result.error).toBeUndefined();
  expect(result).toEqual({
    initialCards: 10,
    desktopColumns: 2,
    completedStatus: "completed",
    continueStatus: "inProgress",
    settingsFilteredCards: 2,
    events: ["quickStart", "tour:browserTakeover", "close"],
  });
}, 40_000);

it("uses a single-column layout on narrow viewports without horizontal overflow in English", async (context) => {
  if (!chrome) return context.skip("Chromium not found; set CHROME_BIN to run this browser test.");
  const fixture = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { i18n, initI18n } from "./src/i18n/index.ts";
    import { OnboardingHubView } from "./src/components/OnboardingHubView.tsx";

    (async () => {
      initI18n();
      await i18n.changeLanguage("en-US");
      const root = createRoot(document.getElementById("app"));
      flushSync(() => root.render(React.createElement(OnboardingHubView, {
        settings: {},
        onClose: () => {},
        onStartQuickStart: () => {},
        onOpenTourModule: () => {},
      })));
      await new Promise((r) => setTimeout(r, 100));
      const hub = document.querySelector(".onboarding-hub");
      const grid = document.querySelector(".onboarding-guide-grid");
      document.querySelector("pre").textContent = JSON.stringify({
        columns: getComputedStyle(grid).gridTemplateColumns.split(" ").length,
        overflow: hub.scrollWidth - hub.clientWidth,
        cards: document.querySelectorAll(".onboarding-guide-card").length,
      });
    })().catch((err) => {
      document.querySelector("pre").textContent = JSON.stringify({ error: String(err) });
    });
  `;
  const result = await runFixture(fixture, "760,900");
  expect(result).toEqual({ columns: 1, overflow: 0, cards: 10 });
}, 40_000);
