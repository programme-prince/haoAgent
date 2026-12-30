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

async function runFixture(fixture: string, windowSize = "1280,800") {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:onboarding-studio-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "onboarding-studio-fixture",
        resolveId(id) {
          return id === entry ? join(root, "onboarding-studio-fixture.js") : undefined;
        },
        load(id) {
          return id.replaceAll("\\\\", "/") === join(root, "onboarding-studio-fixture.js").replaceAll("\\\\", "/")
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
    readFile(join(root, "src", "components", "onboarding.css"), "utf8"),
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
        '<!doctype html><meta charset=utf-8><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><body style="margin:0;"><div id="app"></div><pre></pre></body><script type="module" src="/app.js"></script>'
      );
    }
  });
  const profile = await mkdtemp(join(tmpdir(), "hao-onboarding-studio-"));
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
      "--dump-dom",
      `http://127.0.0.1:${address.port}`,
    ];
    const { stdout } = await promisify(execFile)(chrome!, args, {
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 4_000_000,
      windowsHide: true,
    });
    const raw = stdout.match(/<pre>([^<]+)<\/pre>/)?.[1];
    if (!raw) throw new Error("Missing fixture result");
    return JSON.parse(raw);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true });
  }
}

it("expands demo BotDispatchCapsule with zero network calls, advances browser PromptCard takeover, and fills StarterMissionCards without submitting", async (context) => {
  if (!chrome) return context.skip("Chromium not found; set CHROME_BIN to run this browser test.");
  const fixture = `
    import React, { useState } from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { i18n, initI18n } from "./src/i18n/index.ts";
    import { OnboardingShowcase } from "./src/components/OnboardingShowcase.tsx";
    import { StarterMissionCards } from "./src/components/StarterMissionCards.tsx";

    let fetchCalls = 0;
    window.fetch = async (...args) => {
      fetchCalls += 1;
      throw new Error("Unexpected fetch in onboarding demo: " + String(args[0]));
    };

    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    function Harness() {
      const [scenario, setScenario] = useState("parallelDev");
      return React.createElement(
        "div",
        { className: "onboarding-dialog", style: { width: "1040px", height: "660px", padding: "20px", boxSizing: "border-box" } },
        React.createElement(OnboardingShowcase, {
          scenario,
          onScenarioChange: setScenario,
          readyEngineCount: 2,
        })
      );
    }

    (async () => {
      initI18n();
      await i18n.changeLanguage("en-US");
      const root = createRoot(document.getElementById("app"));

      // 1. Parallel dev: capsules render, click expands locally, 0 fetch calls
      flushSync(() => root.render(React.createElement(Harness)));
      await wait(6500);
      const firstCapsuleBtn = document.querySelector(".dispatch-capsule-main");
      const beforeExpanded = firstCapsuleBtn?.getAttribute("aria-expanded");
      flushSync(() => firstCapsuleBtn?.click());
      const afterExpanded = firstCapsuleBtn?.getAttribute("aria-expanded");
      const capsuleBodyText = document.querySelector(".dispatch-capsule-body")?.textContent || "";
      const dialog = document.querySelector(".onboarding-dialog");
      const enOverflow = dialog ? dialog.scrollWidth - dialog.clientWidth : 999;

      // 2. Browser takeover: wait for PromptCard, click Confirm -> result table renders
      const browserBtn = document.querySelector('[data-scenario-id="browserTakeover"]');
      flushSync(() => browserBtn?.click());
      await wait(2200);
      const confirmBtn = document.querySelector('[data-testid="showcase-takeover-confirm"]');
      const sawTakeoverCard = Boolean(document.querySelector('[data-testid="showcase-takeover-card"]'));
      flushSync(() => confirmBtn?.click());
      const sawBrowserResult = Boolean(document.querySelector('[data-testid="showcase-browser-result"]'));
      const resultHasTable = Boolean(document.querySelector('[data-testid="showcase-browser-result"] table'));

      // 3. StarterMissionCards: clicking fills prompt and never submits surrounding form
      let pickedPrompt = "";
      let formSubmits = 0;
      flushSync(() =>
        root.render(
          React.createElement(
            "form",
            { onSubmit: (e) => { e.preventDefault(); formSubmits += 1; } },
            React.createElement(StarterMissionCards, {
              channelType: "group",
              hasProject: true,
              onPickPrompt: (p) => { pickedPrompt = p; },
            })
          )
        )
      );
      const missionBtn = document.querySelector('[data-mission-id="relayDemo"]');
      flushSync(() => missionBtn?.click());

      // Unmount to verify cleanup runs without throwing
      flushSync(() => root.unmount());

      document.querySelector("pre").textContent = JSON.stringify({
        fetchCalls,
        beforeExpanded,
        afterExpanded,
        capsuleHasPrompt: capsuleBodyText.length > 10,
        enOverflow,
        sawTakeoverCard,
        sawBrowserResult,
        resultHasTable,
        pickedPromptLen: pickedPrompt.length,
        formSubmits,
      });
    })().catch((err) => {
      document.querySelector("pre").textContent = JSON.stringify({ error: String(err) });
    });
  `;
  const result = await runFixture(fixture);
  expect(result).toEqual({
    fetchCalls: 0,
    beforeExpanded: "false",
    afterExpanded: "true",
    capsuleHasPrompt: true,
    enOverflow: 0,
    sawTakeoverCard: true,
    sawBrowserResult: true,
    resultHasTable: true,
    pickedPromptLen: expect.any(Number),
    formSubmits: 0,
  });
  expect(result.pickedPromptLen).toBeGreaterThan(20);
}, 40_000);
