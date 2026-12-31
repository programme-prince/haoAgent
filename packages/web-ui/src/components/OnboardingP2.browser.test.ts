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

async function runFixture(fixture: string, windowSize = "1280,720") {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:onboarding-p2-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "onboarding-p2-fixture",
        resolveId(id) {
          return id === entry ? join(root, "onboarding-p2-fixture.js") : undefined;
        },
        load(id) {
          return id.replaceAll("\\", "/") === join(root, "onboarding-p2-fixture.js").replaceAll("\\", "/")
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
    readFile(join(root, "src", "components", "side-chat.css"), "utf8"),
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
  const profile = await mkdtemp(join(tmpdir(), "hao-onboarding-p2-"));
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
      "--virtual-time-budget=15000",
      "--dump-dom",
      `http://127.0.0.1:${address.port}`,
    ];
    // A clean exit without a fixture result means the virtual-time budget
    // expired before the fixture wrote its report under heavy runner load.
    // Retry once (with --in-process-gpu) before surfacing the failure.
    let stdout = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      const attemptArgs = [...args];
      if (attempt === 2) attemptArgs.splice(attemptArgs.indexOf("--dump-dom"), 0, "--in-process-gpu");
      ({ stdout } = await promisify(execFile)(chrome!, attemptArgs, {
        encoding: "utf8",
        timeout: 60_000,
        maxBuffer: 6_000_000,
        windowsHide: true,
      }));
      const attemptRaw = stdout.match(/<pre[^>]*>([^<]+)<\/pre>/)?.[1];
      if (attemptRaw) return JSON.parse(attemptRaw);
      process.stderr.write(`Chromium exited without a fixture result (attempt ${attempt}/2)\n`);
    }
    throw new Error("Missing fixture result: " + stdout.slice(0, 500));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true });
  }
}

it("renders step-specific contextual fallbacks, recovers to real anchors, and never breaks on offline/persistence failure", async (context) => {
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
    // Condition wait: poll until read() is truthy (real timers, but capped).
    // Fixed sleeps race under runner load because React commits, layout and
    // measurement happen on the real clock, not the virtual one.
    const waitFor = async (read, label) => {
      for (let i = 0; i < 100; i++) {
        const v = read();
        if (v) return v;
        await wait(50);
      }
      throw new Error("Timed out waiting for " + label);
    };
    const out = {};

    (async () => {
      initI18n();
      await i18n.changeLanguage("zh-CN");

      function Page() {
        const [mod] = useState(getGuideModuleById("browserTakeover"));
        const tour = useOnboardingTour({
          guide: undefined,
          navigationState: { showSettings: false, settingsTab: "runtimes", workspaceView: "chat" },
          onNavigateTarget: () => {},
          // Simulate completely broken persistence (offline / quota error / sync throw)
          onScheduleProgress: () => { throw new Error("offline persistence failed"); },
          onFlushProgress: () => Promise.reject(new Error("offline flush failed")),
          onReturnToHub: () => {},
        });
        window.__tour = tour;
        return React.createElement(
          "div",
          { style: { height: "100vh", position: "relative" } },
          React.createElement("div", { "data-onboarding-anchor": "browser-address-bar", style: { width: 240, height: 36 } }, "Address bar"),
          React.createElement(OnboardingTourOverlay, { tour })
        );
      }

      const root = createRoot(document.getElementById("app"));
      root.render(React.createElement(Page));
      await waitFor(() => document.querySelector('[data-onboarding-anchor="browser-address-bar"]'), "address bar anchor");

      // 1. Open browserTakeover and step to loginTakeover (missing browser-takeover-card)
      const tour = window.__tour;
      flushSync(() => tour.openModule(getGuideModuleById("browserTakeover")));
      await waitFor(() => Array.from(document.querySelectorAll(".onboarding-tour-tool-btn")).length > 0, "tour tool buttons");
      // Go to step 1 (loginTakeover) via catalog to skip flaky timer state
      const catalogBtn = Array.from(document.querySelectorAll(".onboarding-tour-tool-btn"))[0];
      flushSync(() => catalogBtn.click());
      const items = document.querySelectorAll(".onboarding-tour-catalog-item");
      flushSync(() => items[1].click());
      // loginTakeover anchor is intentionally absent: wait out the 450ms missing-
      // anchor grace period (real clock) until the fallback state commits.
      await waitFor(() => document.querySelector('[data-testid="onboarding-tour-overlay"]')?.getAttribute("data-target-missing") === "true"
        && document.querySelector('[data-testid="onboarding-tour-fallback-text"]'), "login fallback state");
      out.loginMissingShown = document.querySelector('[data-testid="onboarding-tour-overlay"]')?.getAttribute("data-target-missing") === "true";
      out.loginFallbackText = document.querySelector('[data-testid="onboarding-tour-fallback-text"]')?.textContent || "";
      out.hasGenericFallback = out.loginFallbackText.includes("当前页面暂未显示该区域");
      out.nextEnabledWhileMissing = !document.querySelector('[data-testid="onboarding-tour-next"]').disabled;

      // Next -> captchaHandback should show a DIFFERENT fallback text (or finish via finish button)
      flushSync(() => document.querySelector('[data-testid="onboarding-tour-next"]').click());
      await waitFor(() => {
        const text = document.querySelector('[data-testid="onboarding-tour-fallback-text"]')?.textContent || "";
        return text && text !== out.loginFallbackText ? text : null;
      }, "captcha fallback text");
      out.captchaFallbackText = document.querySelector('[data-testid="onboarding-tour-fallback-text"]')?.textContent || "";

      // Go to step 0 (browser-address-bar exists) via catalog and verify focus ring recovers
      flushSync(() => Array.from(document.querySelectorAll(".onboarding-tour-tool-btn"))[0].click());
      flushSync(() => document.querySelectorAll(".onboarding-tour-catalog-item")[0].click());
      await waitFor(() => document.querySelector('[data-testid="onboarding-tour-focus-ring"]'), "recovered focus ring");
      out.recoveredToAnchor = document.querySelector('[data-testid="onboarding-tour-overlay"]')?.getAttribute("data-target-missing") === "false"
        && Boolean(document.querySelector('[data-testid="onboarding-tour-focus-ring"]'));

      // Esc exits even with throwing persistence callbacks
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await waitFor(() => !document.querySelector('[data-testid="onboarding-tour-overlay"]'), "overlay close after Escape");
      out.escExitedDespiteThrow = !document.querySelector('[data-testid="onboarding-tour-overlay"]');

      // Test approvals approvalCard fallback text (targetMissing when no approval card exists)
      flushSync(() => tour.openModule(getGuideModuleById("notificationsAndApprovals")));
      await waitFor(() => Array.from(document.querySelectorAll(".onboarding-tour-tool-btn")).length > 0, "approvals tool buttons");
      flushSync(() => Array.from(document.querySelectorAll(".onboarding-tour-tool-btn"))[0].click());
      flushSync(() => document.querySelectorAll(".onboarding-tour-catalog-item")[1].click());
      await waitFor(() => (document.querySelector('[data-testid="onboarding-tour-fallback-text"]')?.textContent || "").includes("没有待审批事项"), "approvals fallback text");
      out.approvalFallbackText = document.querySelector('[data-testid="onboarding-tour-fallback-text"]')?.textContent || "";
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await waitFor(() => !document.querySelector('[data-testid="onboarding-tour-overlay"]'), "second overlay close");
      out.secondEscExited = !document.querySelector('[data-testid="onboarding-tour-overlay"]');

      document.querySelector("pre").textContent = JSON.stringify(out);
      flushSync(() => root.unmount());
    })().catch((err) => {
      document.querySelector("pre").textContent = JSON.stringify({ error: String(err && err.stack || err) });
    });
  `;
  const result = await runFixture(fixture, "1280,720");
  expect(result.error).toBeUndefined();
  expect(result.loginMissingShown).toBe(true);
  expect(result.loginFallbackText).toContain("当前没有 Bot 正在控制浏览器");
  expect(result.hasGenericFallback).toBe(false);
  expect(result.nextEnabledWhileMissing).toBe(true);
  expect(result.captchaFallbackText).toContain("人工交回入口只在");
  expect(result.captchaFallbackText).not.toBe(result.loginFallbackText);
  expect(result.recoveredToAnchor).toBe(true);
  expect(result.escExitedDespiteThrow).toBe(true);
  expect(result.approvalFallbackText).toContain("没有待审批事项");
  expect(result.secondEscExited).toBe(true);
}, 90_000);

it("keeps StarterMissionCards clickable outside tour, highlights them during tour without auto-click, and clamps narrow/dark viewport", async (context) => {
  if (!chrome) return context.skip("Chromium not found; set CHROME_BIN to run this browser test.");
  const fixture = `
    import React, { useState } from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { i18n, initI18n } from "./src/i18n/index.ts";
    import { OnboardingTourOverlay } from "./src/components/OnboardingTourOverlay.tsx";
    import { StarterMissionCards } from "./src/components/StarterMissionCards.tsx";
    import { useOnboardingTour } from "./src/components/useOnboardingTour.ts";
    import { getGuideModuleById } from "./src/components/onboarding-guide-registry.ts";

    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    // Condition wait: poll until read() is truthy (real timers, but capped).
    // Fixed sleeps race under runner load because React commits, layout and
    // measurement happen on the real clock, not the virtual one.
    const waitFor = async (read, label) => {
      for (let i = 0; i < 100; i++) {
        const v = read();
        if (v) return v;
        await wait(50);
      }
      throw new Error("Timed out waiting for " + label);
    };
    const out = {};

    (async () => {
      initI18n();
      await i18n.changeLanguage("en-US");
      const picks = [];
      const mod = getGuideModuleById("teamCollaboration");
      const starterIdx = mod.steps.findIndex((s) => s.id === "starterMissions");

      function App() {
        const [draft, setDraft] = useState("");
        const tour = useOnboardingTour({
          guide: { progress: { teamCollaboration: { lastStepId: "starterMissions", completedStepIds: ["orchestrator"] } } },
          navigationState: { showSettings: false, settingsTab: "runtimes", workspaceView: "chat" },
          onNavigateTarget: () => {},
          onScheduleProgress: () => {},
          onFlushProgress: () => {},
          onReturnToHub: () => {},
        });
        window.__startTour = () => flushSync(() => tour.openModule(mod));
        window.__goStarter = () => flushSync(() => tour.goToStep(starterIdx));
        return React.createElement(
          "div",
          { style: { padding: 20 } },
          React.createElement(StarterMissionCards, {
            channelType: "group",
            hasProject: true,
            onPickPrompt: (p) => { picks.push(p); setDraft(p); },
          }),
          React.createElement("input", { id: "draft-input", value: draft, onChange: (e) => setDraft(e.target.value), style: { position: "fixed", bottom: 8, left: 8, width: 220 } }),
          React.createElement(OnboardingTourOverlay, { tour })
        );
      }

      // Inject dark theme token overrides for dark-mode contrast sanity check
      const dark = document.createElement("style");
      dark.textContent = \`
        body { background: #141413; }
        :root.dark-check {
          --color-surface-elevated: #242422;
          --color-text: #f4f3ef;
          --text: #f4f3ef;
          --color-muted: #b5b0ac;
          --color-border: rgba(255,255,255,0.12);
          --color-border-strong: rgba(255,255,255,0.25);
          --color-backdrop: rgba(0,0,0,0.55);
          --color-surface-hover: rgba(255,255,255,0.08);
          --color-warning: #fbbf24;
          --color-warning-soft: rgba(251,191,36,0.16);
        }
      \`;
      document.head.appendChild(dark);
      document.documentElement.classList.add("dark-check");

      const root = createRoot(document.getElementById("app"));
      root.render(React.createElement(App));
      await waitFor(() => document.querySelector(".starter-mission-card"), "starter mission cards");

      // 1. Outside tour: clicking card fills input normally
      const firstCard = document.querySelector(".starter-mission-card");
      flushSync(() => firstCard.click());
      out.clickFillsDraft = picks.length === 1 && document.getElementById("draft-input").value.length > 0;

      // 2. Open tour resumed from starterMissions; must NOT click card again
      flushSync(() => window.__startTour());
      await waitFor(() => document.querySelector('[data-testid="onboarding-tour-focus-ring"]')
        && document.querySelector('[data-onboarding-anchor="starter-mission-cards"]'), "tour focus ring on starter missions");
      out.resumedAtStarterStep = document.querySelector('[data-testid="onboarding-tour-counter"]')?.textContent || "";
      out.tourDidNotAutoClickCard = picks.length === 1;
      out.ringVisible = Boolean(document.querySelector('[data-testid="onboarding-tour-focus-ring"]'));
      out.anchorAttrPresent = Boolean(document.querySelector('[data-onboarding-anchor="starter-mission-cards"]'));

      // 3. Measure popover bounds in narrow-ish viewport — give the tour
      // controller's clamped position a moment to commit (it re-measures on
      // rAF and delayed passes up to ~420ms; measuring too early reads a
      // pre-clamp rect), then record whatever the final rect is.
      const pop = await waitFor(() => {
        const p = document.querySelector(".onboarding-tour-popover");
        if (!p) return null;
        const r = p.getBoundingClientRect();
        const ok = r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth + 1 && r.bottom <= window.innerHeight + 1;
        return ok ? p : null;
      }, "clamped popover bounds");
      const rect = pop.getBoundingClientRect();
      const cs = getComputedStyle(pop);
      out.popoverWithinViewport = rect.left >= 0 && rect.top >= 0 && rect.right <= window.innerWidth + 1 && rect.bottom <= window.innerHeight + 1;
      out.popoverUsesDarkTokenSurface = cs.backgroundColor !== "rgb(255, 255, 255)";

      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await waitFor(() => !document.querySelector('[data-testid="onboarding-tour-overlay"]'), "overlay to close on Escape");
      out.escClosedCleanly = !document.querySelector('[data-testid="onboarding-tour-overlay"]');

      document.querySelector("pre").textContent = JSON.stringify(out);
      flushSync(() => root.unmount());
    })().catch((err) => {
      document.querySelector("pre").textContent = JSON.stringify({ error: String(err && err.stack || err) });
    });
  `;
  const result = await runFixture(fixture, "720,520");
  expect(result.error).toBeUndefined();
  expect(result.clickFillsDraft).toBe(true);
  expect(result.resumedAtStarterStep).toContain("of");
  expect(result.tourDidNotAutoClickCard).toBe(true);
  expect(result.ringVisible).toBe(true);
  expect(result.anchorAttrPresent).toBe(true);
  expect(result.popoverWithinViewport).toBe(true);
  expect(result.popoverUsesDarkTokenSurface).toBe(true);
  expect(result.escClosedCleanly).toBe(true);
}, 90_000);

it("keeps workspace controls reachable, preserves SideChat state, and clears tour-owned forms", async (context) => {
  if (!chrome) return context.skip("Chromium not found; set CHROME_BIN to run this browser test.");
  const result = await runFixture(`
    import React, { useRef, useState } from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { api } from "./src/api.ts";
    import { i18n, initI18n } from "./src/i18n/index.ts";
    import { AutomationsPanel } from "./src/components/AutomationsPanel.tsx";
    import { ConversationPrompts } from "./src/components/ConversationPrompts.tsx";
    import { NotificationCenter } from "./src/components/NotificationCenter.tsx";
    import { SideChatPanel } from "./src/components/SideChatPanel.tsx";
    import { OnboardingTourOverlay } from "./src/components/OnboardingTourOverlay.tsx";
    import { planTourTargetNavigation } from "./src/components/onboarding-tour-controller.ts";
    import { getGuideModuleById } from "./src/components/onboarding-guide-registry.ts";
    import { useOnboardingTour } from "./src/components/useOnboardingTour.ts";

    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const noop = () => {};
    const out = {};
    const decisions = [];
    let automationWrites = 0;
    let sideLoads = 0;
    const sideSource = { parent: "ch" };
    const sideChat = {
      id: "side-1", parentSessionId: "ch", sourceMessageId: "msg-1",
      sourceTime: "2026-12-30T00:00:00.000Z", workspaceRoot: "", quote: "Source message",
      draft: "", revision: 1, turns: [],
    };
    api.sideChats = async () => { sideLoads++; return { chats: [sideChat] }; };
    api.sideChat = async (_parent, request) => ({
      chat: { ...sideChat, draft: request.draft, revision: 2 },
    });
    api.listNeedsYou = async () => ({ asks: [] });
    api.listAutomations = async () => ({ automations: [] });
    api.createAutomation = async () => { automationWrites++; };
    api.decideApproval = async (...args) => { decisions.push(args); };
    const approval = {
      id: "approval-1", channelId: "ch", botId: "bot", actionType: "tool_call", status: "pending",
      summary: "Pick an option", createdAt: "2026-12-30T00:00:00.000Z",
      detail: { toolName: "Read", input: {}, options: ["First", "Second"] },
    };

    function App() {
      const bellRef = useRef(null);
      const [notifications, setNotifications] = useState(false);
      const [schedule, setSchedule] = useState(false);
      const tour = useOnboardingTour({
        navigationState: { showSettings: false, settingsTab: "", workspaceView: "chat" },
        onNavigateTarget(target) {
          const plan = planTourTargetNavigation(target);
          setNotifications(plan.showNotifications);
          setSchedule(plan.openAutomationsCreate);
        },
        onScheduleProgress: noop,
        onFlushProgress: noop,
        onReturnToHub: noop,
        onLeaveTarget: () => { setNotifications(false); setSchedule(false); },
      });
      window.start = (id) => flushSync(() => tour.openModule(getGuideModuleById(id)));
      window.go = (step) => flushSync(() => tour.goToStep(step));
      return React.createElement(React.Fragment, null,
        React.createElement("button", {
          ref: bellRef, id: "fixture-bell", onClick: () => setNotifications(!notifications),
          style: { position: "fixed", top: 20, left: 20 }
        }, "Bell"),
        React.createElement("div", {
          className: "composer-outer", style: { position: "fixed", bottom: 12, left: 12, width: 340 },
        }, React.createElement(ConversationPrompts, {
          channelId: "ch", approvals: [approval], offers: [], botMap: new Map(), mcpNames: new Set(),
          refreshSignal: 0, selectedId: "approval-1", onSelect: noop, onApprovalResolved: noop,
          onOfferResolved: noop, onOpenFullEditor: noop, onOpenSession: noop,
        })),
        React.createElement("div", { style: { position: "fixed", top: 16, right: 16, width: 300 } },
          React.createElement(AutomationsPanel, { activeChannel: null, bots: [], tourCreateOpen: schedule, onToast: noop })),
        React.createElement(NotificationCenter, {
          open: notifications, anchorRef: bellRef, notifications: [], bots: [], mutedChannelIds: [],
          onClose: () => setNotifications(false), onOpenNotification: noop, onOpenSettings: noop, showToast: noop,
        }),
        React.createElement("div", { style: { position: "fixed", right: 0, bottom: 0, width: 280 } },
          React.createElement(SideChatPanel, {
            source: sideSource, name: "Chat", hidden: tour.currentStep?.target.kind === "memory",
            runtimeLabels: {}, onClose: noop, onReturn: noop, onLocate: noop,
          })),
        React.createElement(OnboardingTourOverlay, { tour }),
      );
    }

    const get = (selector) => document.querySelector(selector);
    const hitTarget = (element) => {
      const rect = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    };
    const dismiss = () => flushSync(() => window.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true,
    })));

    (async () => {
      initI18n();
      await i18n.changeLanguage("en-US");
      const root = createRoot(document.getElementById("app"));
      flushSync(() => root.render(React.createElement(App)));
      window.start("notificationsAndApprovals");
      await wait(550);
      const exit = get(".onboarding-tour-exit-btn");
      const filter = get(".notif-tab");
      out.exitReachable = hitTarget(exit);
      out.notificationTabReachable = hitTarget(filter);
      flushSync(() => filter.click());
      out.canChangeNotificationFilter = filter.getAttribute("aria-selected") === "true";
      flushSync(() => get("#fixture-bell").click());
      await wait(550);
      out.notificationStaysClosed = !get(".notif-popover") && Boolean(get('[data-target-missing="true"]'));

      window.go(1);
      await wait(550);
      const card = get('[data-onboarding-anchor="chat-approval-card"]');
      const form = card.querySelector(":scope > .user-question-form");
      const option = form.querySelectorAll('input[type="radio"]')[1];
      const submit = form.querySelector('button[type="submit"]');
      out.approvalControlsReachable = hitTarget(option.closest("label")) && hitTarget(submit);
      out.noAutomaticDecision = decisions.length === 0;
      const arrow = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
      submit.focus();
      submit.dispatchEvent(arrow);
      out.approvalKeyboardUntouched = !arrow.defaultPrevented && get("[data-step-index]").dataset.stepIndex === "1";
      flushSync(() => option.click());
      flushSync(() => form.requestSubmit(submit));
      await wait(50);
      out.submission = decisions;
      window.go(2);
      await wait(500);
      dismiss();
      out.notificationClearedOnEscape = !get(".notif-popover") && !get(".onboarding-tour-popover");

      const toggle = get('[data-onboarding-anchor="automations-create-toggle"]');
      const hasSchedule = () => Boolean(get('[data-onboarding-anchor="automations-schedule"]'));
      window.start("automations");
      window.go(1);
      out.scheduleAutoOpened = hasSchedule();
      flushSync(() => toggle.click());
      await wait(550);
      out.scheduleStaysClosed = !hasSchedule();
      dismiss();
      window.start("automations");
      window.go(1);
      dismiss();
      out.scheduleClearedOnEscape = !hasSchedule();
      flushSync(() => toggle.click());
      window.start("automations");
      window.go(1);
      dismiss();
      out.manualFormStaysOpen = hasSchedule();
      out.automationWrites = automationWrites;

      const sideDraft = get(".side-chat textarea");
      const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      flushSync(() => {
        setValue.call(sideDraft, "Draft during the tour");
        sideDraft.dispatchEvent(new Event("input", { bubbles: true }));
      });
      window.start("memoryAndPrivacy");
      await wait(50);
      out.sideChatHidden = getComputedStyle(get(".side-chat")).display === "none";
      dismiss();
      out.sideDraftPreserved = get(".side-chat textarea") === sideDraft &&
        sideDraft.value === "Draft during the tour" && sideLoads === 1;
      get("pre").textContent = JSON.stringify(out);
      flushSync(() => root.unmount());
    })().catch((err) => { get("pre").textContent = JSON.stringify({ error: String(err.stack || err), out }); });
  `, "720,520");
  expect(result).toEqual({
    exitReachable: true,
    notificationTabReachable: true,
    canChangeNotificationFilter: true,
    notificationStaysClosed: true,
    approvalControlsReachable: true,
    noAutomaticDecision: true,
    approvalKeyboardUntouched: true,
    submission: [["approval-1", "allow", "Second"]],
    notificationClearedOnEscape: true,
    scheduleAutoOpened: true,
    scheduleStaysClosed: true,
    scheduleClearedOnEscape: true,
    manualFormStaysOpen: true,
    automationWrites: 0,
    sideChatHidden: true,
    sideDraftPreserved: true,
  });
}, 90_000);
