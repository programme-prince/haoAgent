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
  "/usr/bin/chromium", "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find(isExecutable);

const launchTimeout = 25_000;
const resultElement = /<pre>([^<]+)<\/pre>/;
const startupCrash = /GPU process isn't usable|GPU process (?:exited unexpectedly|launch failed)|no usable sandbox|running as root without --no-sandbox|failed to (?:initialize|move to new) namespace|(?:FATAL|ERROR):[^\n]*sandbox[^\n]*(?:denied|failed)/i;

async function runChromeFixture(
  root: string,
  code: string,
  windowSize: string,
  skip: (reason: string) => never
) {
  const entry = "virtual:integrations-browser-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [{
      name: "integrations-browser-fixture",
      resolveId(id) { if (id === entry) return join(root, "im-fixture.js"); },
      load(id) {
        const normalized = id.replaceAll("\\", "/");
        const expected = join(root, "im-fixture.js").replaceAll("\\", "/");
        if (normalized !== expected) return;
        return code;
      },
    }],
    build: { write: false, rollupOptions: { input: entry } },
  });
  if (Array.isArray(output) || !("output" in output)) throw new Error("Expected a single browser bundle");
  const bundle = output.output.find((chunk): chunk is Extract<typeof chunk, { type: "chunk" }> =>
    chunk.type === "chunk" && chunk.isEntry);
  if (!bundle) throw new Error("Missing browser bundle");
  const styles = await Promise.all(["tokens.css", "settings-panels.css", "styles.css"].map(file => readFile(join(root, "src", file), "utf8")));
  const html = '<!doctype html><meta charset=utf-8><link rel=stylesheet href=/style.css><body style="margin:0"><div id=app></div><pre></pre><script type=module src=/app.js></script></body>';
  const server = createServer((req, res) => {
    if (req.url === "/app.js") { res.setHeader("Content-Type", "text/javascript"); res.end(bundle.code); }
    else if (req.url === "/style.css") { res.setHeader("Content-Type", "text/css"); res.end(styles.join("\n")); }
    else res.end(html);
  });
  const profiles: string[] = [];
  const crashedProfiles = new Set<string>();
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing browser fixture port");
    let stdout = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      const profile = await mkdtemp(join(tmpdir(), "hao-im-settings-"));
      profiles.push(profile);
      const args = [
        "--headless=new", "--disable-gpu", "--disable-features=Vulkan", "--disable-dev-shm-usage",
        "--no-first-run", "--disable-background-networking", "--user-data-dir=" + profile,
        `--window-size=${windowSize}`, "--virtual-time-budget=4500",
      ];
      if (process.getuid?.() === 0 || attempt === 2) args.push("--no-sandbox");
      if (attempt === 2) args.push("--in-process-gpu");
      args.push("--dump-dom", "http://127.0.0.1:" + address.port);
      try {
        ({ stdout } = await promisify(execFile)(chrome!, args, {
          timeout: launchTimeout, encoding: "utf8", maxBuffer: 8_000_000, windowsHide: true,
        }));
        break;
      } catch (error) {
        const failure = error as ExecFileException & { stdout?: string; stderr?: string };
        const diagnostic = failure.stderr?.split(/\r?\n/).find(line => startupCrash.test(line));
        const abnormalExit = (typeof failure.code === "number" && failure.code !== 0) ||
          (failure.code == null && Boolean(failure.signal));
        if (!abnormalExit || !diagnostic || resultElement.test(failure.stdout ?? "")) throw error;
        crashedProfiles.add(profile);
        const reason = `Chromium startup failed (${attempt}/2): ${diagnostic.trim()}`;
        process.stderr.write(reason + "\n");
        if (attempt === 2) return skip(reason);
      }
    }
    const raw = stdout.match(resultElement)?.[1];
    if (!raw) throw new Error(`No browser fixture output on port ${address.port}`);
    return JSON.parse(raw);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.all(profiles.filter(p => !crashedProfiles.has(p)).map(p => rm(p, { recursive: true, force: true })));
    await Promise.all([...crashedProfiles].map(p => rm(p, { recursive: true, force: true }).catch(() => {})));
  }
}

it("preserves cross-view edits, enforces validation, guards Feishu chat races, and avoids overflow", async context => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the integrations browser test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const fixtureCode = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import i18n from "i18next";
    import "./src/test-setup.ts";
    import { api } from "./src/api.ts";
    import { IntegrationsSettings } from "./src/components/IntegrationsSettings.tsx";

    const setInputValue = (el, value) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };

    const tick = () => new Promise(r => setTimeout(r, 25));

    const toasts = [];
    let saveCalls = 0;
    const resolvers = {};
    api.getImGatewaysStatus = async () => ({
      outbox: { pending: 5, retrying: 2, failed: 1, recentError: "Provider unreachable" },
      platforms: [
        { platform: "telegram", running: true },
        {
          platform: "feishu",
          running: true,
          accounts: [
            { accountId: "fs_a", name: "App A", appId: "cli_a", running: true },
            { accountId: "fs_b", name: "App B", appId: "cli_b", running: true, lastError: "Secret invalid" },
          ],
        },
      ],
    });
    api.listImMappings = async () => ({
      mappings: [
        { id: "m1", platform: "telegram", externalId: "12345", botId: "b1", channelId: "c1" },
        { id: "m2", platform: "feishu", accountId: "fs_a", externalId: "oc_a", botId: "b1", channelId: "c1" },
      ],
    });
    api.listFeishuChats = (accountId) => new Promise(resolve => {
      resolvers[accountId] = resolve;
    });

    const prefs = {
      telegram: { enabled: true, hasBotToken: true },
      feishuApps: [
        { id: "fs_a", name: "App A", enabled: true, appId: "cli_a", hasAppSecret: true },
        { id: "fs_b", name: "App B", enabled: true, appId: "cli_b", hasAppSecret: false },
      ],
      notifyOnBotReply: true,
      notifyOnDispatch: true,
      notifyOnApproval: true,
    };

    (async () => {
      await i18n.changeLanguage("en-US");
      flushSync(() => {
        createRoot(document.querySelector("#app")).render(
          React.createElement("div", { className: "settings-body", style: { height: "100vh" } },
            React.createElement("div", { className: "settings-nav" }),
            React.createElement("div", { className: "settings-content" },
              React.createElement(IntegrationsSettings, {
                preferences: prefs,
                bots: [{ id: "b1", name: "Helper" }],
                channels: [{ id: "c1", name: "General", archived: false }],
                onSave: async () => { saveCalls += 1; },
                onToast: (msg) => toasts.push(msg),
              })
            )
          )
        );
      });
      await tick();

      // Overview shows Feishu error pill.
      const outboxStatus = document.querySelector('[role="status"] .im-error-banner')?.parentElement?.textContent;
      const fsOverviewErrorPill = Boolean(document.querySelector('.im-platform-card[data-platform="feishu"] .status-pill.error'));

      // Enter Telegram detail, toggle enable and enter external ID.
      flushSync(() => document.querySelector('.im-platform-card[data-platform="telegram"]').click());
      await tick();
      const tgExt = document.querySelector('input[id^="im-mapping-external-telegram-"]');
      flushSync(() => setInputValue(tgExt, "999:7"));
      const tgToggle = document.querySelector('.im-detail-hero input[type="checkbox"]');
      flushSync(() => tgToggle.click());

      // Back to overview: Telegram card should be marked unsaved.
      flushSync(() => document.querySelector(".bot-detail-back-btn").click());
      await tick();
      const tgOverviewUnsaved = Boolean(document.querySelector('.im-platform-card[data-platform="telegram"] .status-pill.warn'));

      // Enter Feishu detail: hero has error pill, mapping input is isolated.
      flushSync(() => document.querySelector('.im-platform-card[data-platform="feishu"]').click());
      await tick();
      const fsHeroErrorPill = Boolean(document.querySelector(".im-detail-hero .status-pill.error"));
      const fsAppErrorPill = document.querySelectorAll(".im-feishu-app-card .status-pill.error").length;
      const fsExt = document.querySelector('input[id^="im-mapping-external-feishu-"]');
      const fsExtInitial = fsExt.value;
      flushSync(() => setInputValue(fsExt, "oc_custom"));

      // Resolve account B BEFORE stale account A to verify race guard.
      const appSelect = document.querySelector('.im-feishu-discover-controls .ins-compact-select');
      flushSync(() => appSelect.click());
      await tick();
      const optB = [...document.querySelectorAll('[role="option"]')].find(el => el.textContent.includes("App B"));
      flushSync(() => optB.click());
      await tick();
      resolvers["fs_b"]?.({ chats: [{ chatId: "oc_from_b", name: "B Chat", kind: "group" }] });
      await tick();
      resolvers["fs_a"]?.({ chats: [{ chatId: "oc_stale_a", name: "Stale A", kind: "group" }] });
      await tick();
      const discoverSelects = [...document.querySelectorAll(".im-feishu-discover-controls .ins-compact-select")];
      const chatOptionsAfterRace = (() => {
        const btn = discoverSelects[1];
        if (!btn) return [];
        flushSync(() => btn.click());
        const labels = [...document.querySelectorAll('[role="option"]')].map(el => el.textContent);
        flushSync(() => btn.click());
        return labels;
      })();

      // Layout measurements at 1100px window.
      const discoverTops = discoverSelects.map(el => Math.round(el.getBoundingClientRect().top));
      const mappingHeights = [...document.querySelectorAll(".im-mapping-fields input, .im-mapping-fields .ins-compact-select, .im-mapping-fields > .btn")]
        .map(el => Math.round(el.getBoundingClientRect().height));
      const wideContent = document.querySelector(".settings-content");
      const wideOverflow = wideContent.scrollWidth > wideContent.clientWidth + 1;

      // Add new Feishu app: should show warn unsaved pill.
      flushSync(() => document.querySelector(".im-detail-hero-actions button").click());
      await tick();
      const newAppWarnPill = Boolean([...document.querySelectorAll(".im-feishu-app-card")]
        .pop()?.querySelector(".status-pill.warn"));

      // Delete protection on referenced App A.
      const deleteBtns = document.querySelectorAll('.im-feishu-app-actions button');
      flushSync(() => deleteBtns[0].click());
      const deleteInUseToast = toasts.at(-1) || "";

      // Pending removal + Undo on unreferenced App B.
      flushSync(() => deleteBtns[1].click());
      const pendingVisible = Boolean(document.querySelector(".im-pending-removal"));
      flushSync(() => document.querySelector(".im-pending-removal button").click());
      const pendingAfterUndo = Boolean(document.querySelector(".im-pending-removal"));

      // Duplicate App ID blocks save.
      const appIdInputs = [...document.querySelectorAll('input[id^="im-fs-appid-"]')];
      flushSync(() => setInputValue(appIdInputs[2], "cli_a"));
      flushSync(() => document.querySelector(".im-save-actions .btn.primary").click());
      await tick();
      const dupToast = toasts.at(-1) || "";

      // Back to Telegram: unsaved external ID should be preserved.
      flushSync(() => document.querySelector(".bot-detail-back-btn").click());
      flushSync(() => document.querySelector('.im-platform-card[data-platform="telegram"]').click());
      await tick();
      const tgExtAfterRoundTrip = document.querySelector('input[id^="im-mapping-external-telegram-"]').value;

      document.querySelector("body > pre").textContent = JSON.stringify({
        fsOverviewErrorPill,
        outboxStatus,
        tgOverviewUnsaved,
        fsHeroErrorPill,
        fsAppErrorPill,
        fsExtInitial,
        chatOptionsAfterRace,
        discoverTops,
        mappingHeights,
        wideOverflow,
        newAppWarnPill,
        deleteInUseToast,
        pendingVisible,
        pendingAfterUndo,
        dupToast,
        saveCalls,
        tgExtAfterRoundTrip,
      });
    })();
  `;
  const result = await runChromeFixture(root, fixtureCode, "1100,900", context.skip);
  expect(result.fsOverviewErrorPill).toBe(true);
  expect(result.outboxStatus).toContain("IM delivery pending 5, retrying 2, failed 1");
  expect(result.outboxStatus).toContain("Latest delivery error: Provider unreachable");
  expect(result.tgOverviewUnsaved).toBe(true);
  expect(result.fsHeroErrorPill).toBe(true);
  expect(result.fsAppErrorPill).toBe(1);
  expect(result.fsExtInitial).toBe("");
  expect(result.chatOptionsAfterRace.some((l: string) => l.includes("oc_from_b"))).toBe(true);
  expect(result.chatOptionsAfterRace.some((l: string) => l.includes("oc_stale_a"))).toBe(false);
  expect(result.discoverTops.length).toBe(2);
  expect(Math.abs(result.discoverTops[0] - result.discoverTops[1])).toBeLessThanOrEqual(2);
  expect(new Set(result.mappingHeights).size).toBe(1);
  expect(result.wideOverflow).toBe(false);
  expect(result.newAppWarnPill).toBe(true);
  expect(result.deleteInUseToast).toContain("1");
  expect(result.pendingVisible).toBe(true);
  expect(result.pendingAfterUndo).toBe(false);
  expect(result.dupToast).toContain("cli_a");
  expect(result.saveCalls).toBe(0);
  expect(result.tgExtAfterRoundTrip).toBe("999:7");

  // Also verify zero horizontal overflow at narrow 800px window in en-US.
  const narrowCode = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import i18n from "i18next";
    import "./src/test-setup.ts";
    import { api } from "./src/api.ts";
    import { IntegrationsSettings } from "./src/components/IntegrationsSettings.tsx";

    api.getImGatewaysStatus = async () => ({ platforms: [{ platform: "feishu", running: true, accounts: [{ accountId: "fs_a", name: "App A", appId: "cli_a", running: true }] }] });
    api.listImMappings = async () => ({ mappings: [] });
    api.listFeishuChats = async () => ({ chats: [] });

    (async () => {
      await i18n.changeLanguage("en-US");
      flushSync(() => {
        createRoot(document.querySelector("#app")).render(
          React.createElement("div", { className: "settings-body", style: { height: "100vh" } },
            React.createElement("div", { className: "settings-nav" }),
            React.createElement("div", { className: "settings-content" },
              React.createElement(IntegrationsSettings, {
                preferences: {
                  telegram: { enabled: false, hasBotToken: false },
                  feishuApps: [{ id: "fs_a", name: "App A", enabled: true, appId: "cli_a", hasAppSecret: true }],
                  notifyOnBotReply: true, notifyOnDispatch: true, notifyOnApproval: true,
                },
                bots: [{ id: "b1", name: "Helper" }],
                channels: [{ id: "c1", name: "General", archived: false }],
                onSave: async () => {},
                onToast: () => {},
                initialPlatform: "feishu",
              })
            )
          )
        );
      });
      await new Promise(r => setTimeout(r, 80));
      const content = document.querySelector(".settings-content");
      const cards = [...document.querySelectorAll(".settings-card, .im-mapping-fields")];
      document.querySelector("body > pre").textContent = JSON.stringify({
        contentOverflow: content.scrollWidth > content.clientWidth + 1,
        cardOverflow: cards.some(c => c.scrollWidth > c.clientWidth + 1),
      });
    })();
  `;
  const narrowResult = await runChromeFixture(root, narrowCode, "800,900", context.skip);
  expect(narrowResult.contentOverflow).toBe(false);
  expect(narrowResult.cardOverflow).toBe(false);
}, 120_000);

it("discovers a chat automatically while preserving an API error and cancels waiting on stop, timeout, or exit", async context => {
  if (!chrome) return context.skip("Chromium not found; set CHROME_BIN to run the integrations browser test.");
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const fixture = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import i18n from "i18next";
    import "./src/test-setup.ts";
    import { api } from "./src/api.ts";
    import { IntegrationsSettings } from "./src/components/IntegrationsSettings.tsx";
    import { FEISHU_DISCOVERY_INTERVAL_MS as interval, FEISHU_DISCOVERY_TIMEOUT_MS as timeout } from "./src/components/FeishuChatDiscovery.tsx";

    const nativeTimeout = window.setTimeout.bind(window);
    const nativeClear = window.clearTimeout.bind(window);
    const scheduled = new Map();
    let nextId = 0;
    window.setTimeout = (callback, delay, ...args) => {
      if (delay !== interval && delay !== timeout) return nativeTimeout(callback, delay, ...args);
      scheduled.set(--nextId, { delay, run: () => callback(...args) });
      return nextId;
    };
    window.clearTimeout = (id) => {
      if (id < 0) scheduled.delete(id);
      else nativeClear(id);
    };
    const tick = () => new Promise(resolve => nativeTimeout(resolve, 25));
    const fire = async delay => {
      const entry = [...scheduled].find(([, timer]) => timer.delay === delay);
      if (!entry) throw new Error("No discovery timer for " + delay);
      const [id, timer] = entry;
      scheduled.delete(id);
      timer.run();
      await tick();
    };
    const click = el => flushSync(() => el.click());
    const box = () => document.querySelector(".im-feishu-discover-box");
    const controls = () => box().querySelector(".im-feishu-discover-controls");
    const status = () => box().querySelector('[role="status"]')?.textContent;
    const error = () => box().querySelector(".im-error-banner")?.textContent;
    const chatSelect = () => controls().querySelectorAll(".ins-compact-select")[1];
    const tr = (key, options) => i18n.t("integrations." + key, { ns: "settings", ...options });
    const refreshLabel = () => ({ refresh: tr("refreshFeishuChats") });
    const refreshChats = () => click(controls().querySelector(".btn"));

    const account = { id: "fs_a", name: "App A", enabled: true, appId: "cli_a", hasAppSecret: true };
    let preferences = { telegram: { enabled: false }, feishuApps: [account] };
    let selectedId = account.id;
    const permissionError = "Feishu listChats error: permission denied";
    const chat = { chatId: "oc_from_message", kind: "p2p" };
    let running = false;
    let fullCalls = 0;
    let localCalls = 0;
    let onPoll = async () => ({ chats: [] });
    api.getImGatewaysStatus = async () => ({
      platforms: [{ platform: "feishu", accounts: [{ accountId: selectedId, running }] }],
    });
    api.listImMappings = async () => ({ mappings: [] });
    api.listFeishuChats = async (accountId, options) => {
      if (accountId !== selectedId) throw new Error("Unexpected account " + accountId);
      if (options?.discoveredOnly) {
        localCalls++;
        return onPoll(options.signal);
      }
      fullCalls++;
      return { chats: [], error: permissionError };
    };

    (async () => {
      await i18n.changeLanguage("en-US");
      const root = createRoot(document.querySelector("#app"));
      const render = () => root.render(React.createElement(IntegrationsSettings, {
        preferences, bots: [], channels: [], initialPlatform: "feishu",
        onSave: async patch => {
          const saved = patch.feishuApps.upsert.at(-1);
          selectedId = saved.id;
          preferences = { ...preferences, feishuApps: [...preferences.feishuApps, {
            id: saved.id, appId: saved.appId, enabled: saved.enabled, hasAppSecret: Boolean(saved.appSecret),
          }] };
          render();
        },
        onToast: () => {},
      }));
      flushSync(render);
      await tick();
      const offlineIsIdle = !status() && fullCalls === 0 && localCalls === 0;
      click(document.querySelector(".im-detail-hero-actions button"));
      const setInput = (selector, value) => {
        const input = [...document.querySelectorAll(selector)].at(-1);
        flushSync(() => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
      };
      setInput('input[id^="im-fs-appid-"]', "cli_b");
      setInput('input[id^="im-fs-secret-"]', "test-secret");
      click(document.querySelector(".im-save-actions .btn.primary"));
      await tick();
      const newlySavedSelected = selectedId !== account.id &&
        controls().querySelector(".ins-compact-select").textContent.includes("cli_b") &&
        !status() && localCalls === 0;
      running = true;
      await fire(interval);
      const startedOnRunning = status() === tr("feishuWaiting") && fullCalls === 1;
      await fire(interval);
      const emptyKeepsWaiting = status() === tr("feishuWaiting") && error() === permissionError && localCalls === 1;

      click(box().querySelector(".im-feishu-discover-wait .btn"));
      const stopped = status() === tr("feishuWaitStopped", refreshLabel()) && scheduled.size === 0;

      let pending;
      let inFlight;
      onPoll = signal => new Promise(resolve => { pending = resolve; inFlight = signal; });
      refreshChats();
      await tick();
      await fire(interval);
      const serialized = localCalls === 2 && [...scheduled.values()].every(timer => timer.delay !== interval);
      await fire(timeout);
      pending({ chats: [chat] });
      await tick();
      const timedOut = status() === tr("feishuWaitTimedOut", refreshLabel()) &&
        inFlight.aborted && !chatSelect() && error() === permissionError && scheduled.size === 0;

      onPoll = async () => ({ chats: [chat] });
      refreshChats();
      await tick();
      await fire(interval);
      const discovered = Boolean(chatSelect()) && !status() && error() === permissionError && scheduled.size === 0;
      click(chatSelect());
      click([...document.querySelectorAll('[role="option"]')].find(el => el.textContent.includes(chat.chatId)));
      const filledChatId = document.querySelector('input[id^="im-mapping-external-feishu-"]').value;

      click(document.querySelector(".bot-detail-back-btn"));
      click(document.querySelector('.im-platform-card[data-platform="feishu"]'));
      await tick();
      onPoll = signal => new Promise(resolve => { pending = resolve; inFlight = signal; });
      await fire(interval);
      click(document.querySelector(".bot-detail-back-btn"));
      pending({ chats: [chat] });
      await tick();
      const exitCancelled = inFlight.aborted && scheduled.size === 0 && !box();
      document.querySelector("body > pre").textContent = JSON.stringify({
        offlineIsIdle, newlySavedSelected, startedOnRunning, emptyKeepsWaiting, stopped, serialized, timedOut, discovered,
        filledChatId, exitCancelled, fullCalls, localCalls,
      });
    })().catch(error => {
      document.querySelector("body > pre").textContent = JSON.stringify({ fixtureError: error.message });
    });
  `;
  const result = await runChromeFixture(root, fixture, "1000,850", context.skip);
  expect(result).toEqual({
    offlineIsIdle: true,
    newlySavedSelected: true,
    startedOnRunning: true,
    emptyKeepsWaiting: true,
    stopped: true,
    serialized: true,
    timedOut: true,
    discovered: true,
    filledChatId: "oc_from_message",
    exitCancelled: true,
    fullCalls: 4,
    localCalls: 4,
  });
}, 60_000);
