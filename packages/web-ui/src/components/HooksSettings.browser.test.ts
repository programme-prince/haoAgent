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
  try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; }
}

const chrome = process.env.CHROME_BIN && executable(process.env.CHROME_BIN)
  ? process.env.CHROME_BIN
  : [
      process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
      process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe"),
      "/usr/bin/chromium", "/usr/bin/google-chrome",
    ].find(executable);

async function runBrowserFixture(fixture: string, windowSize = "1280,900") {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:hooks-settings-fixture";
  const output = await build({
    root, configFile: false, logLevel: "silent",
    plugins: [{
      name: "hooks-fixture",
      resolveId(id) { return id === entry ? join(root, "hooks-fixture.js") : undefined; },
      load(id) { return id.replaceAll("\\\\", "/") === join(root, "hooks-fixture.js").replaceAll("\\\\", "/") ? fixture : undefined; },
    }],
    build: { write: false, rollupOptions: { input: entry } },
  });
  if (Array.isArray(output) || !("output" in output)) throw new Error("Expected browser bundle");
  const bundle = output.output.find((chunk) => chunk.type === "chunk" && chunk.isEntry);
  if (!bundle || bundle.type !== "chunk") throw new Error("Missing browser bundle");
  const styles = await Promise.all(
    ["tokens.css", "settings-panels.css", "styles.css", "claude-theme.css", "components/hooks-settings.css"]
      .map((file) => readFile(join(root, "src", file), "utf8")),
  );
  const server = createServer((req, res) => {
    if (req.url === "/app.js") { res.setHeader("Content-Type", "text/javascript"); res.end(bundle.code); }
    else if (req.url === "/style.css") { res.setHeader("Content-Type", "text/css"); res.end(styles.join("\n")); }
    else res.end('<!doctype html><meta charset=utf-8><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><body style="margin:0;padding:16px;box-sizing:border-box;"><div id="app"></div><pre></pre></body><script type="module" src="/app.js"></script>');
  });
  const profile = await mkdtemp(join(tmpdir(), "hao-hooks-browser-"));
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing browser port");
    const args = [
      "--headless=new", "--disable-gpu", "--no-first-run", "--disable-dev-shm-usage", "--no-sandbox",
      `--window-size=${windowSize}`,
      `--user-data-dir=${profile}`, "--virtual-time-budget=4000", "--dump-dom",
      `http://127.0.0.1:${address.port}`,
    ];
    const { stdout } = await promisify(execFile)(chrome!, args, { encoding: "utf8", timeout: 25_000, maxBuffer: 4_000_000, windowsHide: true });
    const raw = stdout.match(/<pre>([^<]+)<\/pre>/)?.[1];
    if (!raw) throw new Error("Missing fixture result");
    return JSON.parse(raw);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true });
  }
}

it("renders redesigned hooks cards with collapsed commands, merged global actions, proposals, audit restore, and logs", async (context) => {
  if (!chrome) return context.skip("Chromium not found; set CHROME_BIN to run the hooks browser test.");
  const fixture = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import i18n from "i18next";
    import "./src/test-setup.ts";
    import { api } from "./src/api.ts";
    import { HooksSettings } from "./src/components/HooksSettings.tsx";

    const offerCalls = [];
    const actionCalls = [];
    const copiedTexts = [];
    const toasts = [];
    let refreshes = 0;
    let trusted = false;
    let trustedList = ["/tmp/legacy-unregistered"];
    let finishUntrust;
    let delayUntrust = false;
    const workspaceLoads = [];
    const inlineSecretToken = "INLINE_PAYLOAD_MARKER_FOR_COLLAPSE_CHECK";
    const longScript = "const fs=require('fs');/* " + inlineSecretToken + " " + "x".repeat(260) + " */process.exit(0);";
    const hook = {
      id: "h1",
      event: "dispatch.before",
      command: "node",
      args: ["-e", longScript],
      timeoutMs: 30000,
      enabled: true,
      scope: "global",
      createdBy: "bot-main",
      createdAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
      revision: 1,
      riskLevel: "medium",
    };
    const hook2 = {
      id: "h2",
      event: "turn.completed",
      command: "node",
      args: ["scripts/check.js", "-p", "8080"],
      timeoutMs: 1500,
      enabled: true,
      scope: "global",
      createdBy: "bot-helper",
      createdAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
      revision: 3,
      riskLevel: "low",
    };
    const wsRule = {
      id: "w1",
      event: "worktree.created",
      command: "bash",
      args: ["/usr/local/bin/bootstrap.sh"],
      timeoutMs: 1500,
      enabled: true,
      scope: "workspace",
      workspaceRoot: "/tmp/project",
      source: "workspace",
      createdBy: "workspace",
      createdAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
      revision: 1,
      riskLevel: "low",
    };
    const offer = {
      id: "offer-h1", channelId: "c1", botId: "bot-main", kind: "hook_change",
      title: "Enable notifier", summary: "Run the completion notifier",
      payload: { action: "enable", scope: "global", rule: { event: "dispatch.before", command: "node", args: ["script with spaces.js"], timeoutMs: 1500 }, riskLevel: "medium" },
      status: "pending", decisionNote: "", result: {}, createdAt: "2026-12-29T00:00:00.000Z", decidedAt: "",
    };
    const other = { ...offer, id: "offer-h2", title: "Delete notifier", payload: { ...offer.payload, action: "delete" } };
    const offers = [offer, other];
    let hooksState = [hook, hook2];

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text) => { copiedTexts.push(text); } },
    });

    api.listHooks = async (workspaceRoot) => {
      refreshes++;
      workspaceLoads.push(workspaceRoot);
      const workspaceTrusted = trusted && workspaceRoot === "/tmp/project";
      return {
        events: ["dispatch.before", "turn.completed", "subsession.completed", "worktree.created", "approval.requested", "board.card_moved"],
        rules: [...hooksState.map((h) => ({ ...h, source: "global" })), ...(workspaceTrusted ? [wsRule] : [])],
        hooks: [...hooksState, ...(workspaceTrusted ? [wsRule] : [])],
        trustedWorkspaces: [...trustedList],
        workspaces: [{ root: "/tmp/project", trusted }, { root: "/tmp/Project", trusted: false }],
        workspaceTrusted,
      };
    };
    api.getHooksLog = async () => ({
      entries: [{
        at: "2026-12-29T00:01:00.000Z", event: "dispatch.before", command: "node", commandArgs: ["-e", longScript],
        hookId: "h1", scope: "global", ok: false, exitCode: 17, error: "Exit code 17 - probe offline",
      }],
    });
    api.getHooksAudit = async () => ({
      entries: [
        {
          id: "a1", hookId: "h1", action: "update", actor: "bot-main", at: "2026-12-29T00:00:00.000Z",
          scope: "global", revision: 2,
          before: { ...hook, args: ["old-probe.js"] },
          after: hook,
        },
        {
          id: "a2", action: "migrate", actor: "system", at: "2026-12-29T00:00:00.000Z",
          scope: "workspace", workspaceRoot: "/tmp/project",
        },
      ],
    });
    api.listOffers = async () => ({ offers: offers.filter((item) => item.status === "pending") });
    api.decideOffer = async (id, decision) => {
      offerCalls.push([id, decision]);
      offers.find((item) => item.id === id).status = decision === "accept" ? "accepted" : "rejected";
    };
    api.setGlobalHookEnabled = async (target, enabled) => {
      actionCalls.push(["toggle", target.id, enabled]);
      hooksState = hooksState.map((h) => h.id === target.id ? { ...h, enabled } : h);
      return { hook: hooksState[0] };
    };
    api.deleteGlobalHook = async (target) => {
      actionCalls.push(["delete", target.id, target.revision]);
      hooksState = hooksState.filter((h) => h.id !== target.id);
      return { ok: true };
    };
    api.createGlobalHook = async (rule) => {
      actionCalls.push(["create", rule.event, rule.command, rule.args ?? []]);
      return { hook };
    };
    api.restoreHook = async (auditId) => {
      actionCalls.push(["restore", auditId]);
      return { hook };
    };
    api.reloadHooks = async () => ({ count: 1 });
    api.trustHookWorkspace = async (ws, next) => {
      actionCalls.push(["trust", ws, next]);
      if (delayUntrust && ws === "/tmp/project" && !next) {
        await new Promise((resolve) => { finishUntrust = resolve; });
      }
      if (ws === "/tmp/project") trusted = next;
      trustedList = next ? [...new Set([...trustedList, ws])] : trustedList.filter((item) => item !== ws);
      return { ok: true, trusted: next };
    };

    function waitFor(check) {
      return new Promise((resolve, reject) => {
        const observer = new MutationObserver(test);
        const timeout = setTimeout(() => {
          observer.disconnect();
          reject(new Error("Timed out waiting for " + check));
        }, 2000);
        function test() {
          const result = check();
          if (result) { clearTimeout(timeout); observer.disconnect(); resolve(result); }
        }
        observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
        test();
      });
    }

    const cards = () => Array.from(document.querySelectorAll(".user-question-form"));
    const buttonByText = (text, root = document) => Array.from(root.querySelectorAll("button")).find((b) => b.innerText.includes(text));

    (async () => {
      await i18n.changeLanguage("en-US");
      flushSync(() => createRoot(document.querySelector("#app")).render(React.createElement(HooksSettings, { onToast: (m) => toasts.push(m) })));
      await waitFor(() => cards().length === 2);

      const beforeOfferText = cards()[0].innerText;
      const cardDisplay = getComputedStyle(cards()[0]).display;
      const refreshBefore = refreshes;

      // Accept first offer, reject second offer
      cards()[0].querySelector("button[type=submit]").click();
      await waitFor(() => cards().length === 1);
      cards()[0].querySelector("button[type=button]").click();
      await waitFor(() => cards().length === 0);

      // Merged list check: only ONE global hook card exists
      const globalCards = document.querySelectorAll('.hooks-item[data-scope="global"]');
      const collapsedText = document.body.innerText;
      const overflowDesktop = document.documentElement.scrollWidth > document.documentElement.clientWidth;

      // Toggle command detail open, copy full command, verify visible, then collapse again
      const detailToggle = globalCards[0].querySelector(".hooks-detail-toggle");
      const expandedBefore = detailToggle.getAttribute("aria-expanded");
      detailToggle.click();
      await waitFor(() => detailToggle.getAttribute("aria-expanded") === "true");
      const expandedText = globalCards[0].innerText;
      buttonByText("Copy command", globalCards[0]).click();
      await waitFor(() => copiedTexts.length === 1);
      detailToggle.click();
      await waitFor(() => detailToggle.getAttribute("aria-expanded") === "false");
      const recollapsedText = globalCards[0].innerText;

      // Second global card should NOT be misclassified as inline script, and shows 1.5s timeout
      const secondCard = document.querySelector('.hooks-item[data-hook-id="h2"]');
      const secondCardSummary = secondCard.querySelector(".hooks-command-summary").innerText;
      secondCard.querySelector(".hooks-detail-toggle").click();
      await waitFor(() => secondCard.querySelector(".hooks-detail-toggle").getAttribute("aria-expanded") === "true");
      const secondCardExpandedText = secondCard.innerText;

      // Delete second global card and ensure h2 (rev 3) is deleted, not h1
      secondCard.querySelector(".hooks-delete-btn").click();
      await waitFor(() => document.querySelectorAll('.hooks-item[data-scope="global"]').length === 1);

      // Toggle enable switch on merged card
      const switchBtn = globalCards[0].querySelector('button[role="switch"]');
      const checkedBefore = switchBtn.getAttribute("aria-checked");
      switchBtn.click();
      await waitFor(() => switchBtn.getAttribute("aria-checked") === "false");

      // Expand Add Hook panel, submit a new hook
      const addToggle = buttonByText("Add hook");
      const addExpandedBefore = addToggle.getAttribute("aria-expanded");
      addToggle.click();
      await waitFor(() => addToggle.getAttribute("aria-expanded") === "true");
      const cmdInput = document.querySelector(".hooks-add-panel input[type=text]");
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      nativeSetter.call(cmdInput, "node");
      cmdInput.dispatchEvent(new Event("input", { bubbles: true }));
      const argsArea = document.querySelector(".hooks-add-panel textarea");
      const areaSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      areaSetter.call(argsArea, "notify.js\\n--quiet");
      argsArea.dispatchEvent(new Event("input", { bubbles: true }));
      await waitFor(() => !document.querySelector('.hooks-add-panel button[type=submit]').disabled);
      document.querySelector('.hooks-add-panel button[type=submit]').click();
      await waitFor(() => addToggle.getAttribute("aria-expanded") === "false");

      // Expand Audit accordion and trigger Restore confirmation
      const auditTrigger = Array.from(document.querySelectorAll(".hooks-accordion-trigger"))[0];
      const auditExpandedBefore = auditTrigger.getAttribute("aria-expanded");
      auditTrigger.click();
      await waitFor(() => auditTrigger.getAttribute("aria-expanded") === "true");
      const auditText = document.body.innerText;
      // Expand workspace-only audit row (no command) and verify it does NOT render a Copy command button
      const auditRows = document.querySelectorAll(".hooks-accordion-head")[0].parentElement.querySelectorAll(".hooks-row");
      auditRows[1].querySelector(".hooks-detail-toggle").click();
      await waitFor(() => auditRows[1].querySelector(".hooks-detail-toggle").getAttribute("aria-expanded") === "true");
      const wsAuditDetailHasCopy = Boolean(buttonByText("Copy command", auditRows[1]));
      const wsAuditDetailText = auditRows[1].querySelector(".hooks-detail-panel").innerText;
      buttonByText("Restore hook").click();
      await waitFor(() => cards().length === 1);
      const restoreCardText = cards()[0].innerText;
      cards()[0].querySelector("button[type=button]").click();
      await waitFor(() => cards().length === 0);

      // Expand Execution log accordion and expand row details
      const logTrigger = Array.from(document.querySelectorAll(".hooks-accordion-trigger"))[1];
      const logExpandedBefore = logTrigger.getAttribute("aria-expanded");
      logTrigger.click();
      await waitFor(() => logTrigger.getAttribute("aria-expanded") === "true");
      const logTextCollapsedCmd = document.querySelectorAll(".hooks-accordion-head")[1].parentElement.innerText;
      const logDetailBtn = document.querySelectorAll(".hooks-accordion-head")[1].parentElement.querySelector(".hooks-detail-toggle");
      logDetailBtn.click();
      await waitFor(() => logDetailBtn.getAttribute("aria-expanded") === "true");
      const logTextExpandedCmd = document.querySelectorAll(".hooks-accordion-head")[1].parentElement.innerText;

      // Trusted workspaces list initially shows the unregistered legacy workspace
      const trustedSection = document.querySelector('[data-testid="hooks-trusted-section"]');
      const initialTrustedText = trustedSection.innerText;
      const initialTrustedCount = trustedSection.querySelectorAll(".hooks-trusted-item").length;
      const legacyUntrustBtn = trustedSection.querySelector('.hooks-trusted-item[data-workspace-root="/tmp/legacy-unregistered"] button');
      legacyUntrustBtn.click();
      await waitFor(() => document.querySelectorAll('[data-testid="hooks-trusted-section"] .hooks-trusted-item').length === 0);
      const trustedEmptyAfterLegacy = trustedSection.innerText;

      // Trust workspace and verify read-only workspace card renders with POSIX path summary & 1.5s timeout
      buttonByText("Trust workspace").click();
      await waitFor(() => document.querySelectorAll('.hooks-item[data-scope="workspace"]').length === 1);
      const wsScopeFilterVisible = Boolean(document.querySelector(".hooks-filter-bar"));
      const wsCardSummary = document.querySelector('.hooks-item[data-scope="workspace"] .hooks-command-summary').innerText;
      const trustedItemForProject = Boolean(trustedSection.querySelector('.hooks-trusted-item[data-workspace-root="/tmp/project"]'));
      const dropdownBarHasManageHint = document.querySelector(".hooks-workspace-bar").innerText.includes("Manage trust in the list above");

      // Filter to Workspace, then Untrust from the trusted list -> must reset filter so global card stays visible
      buttonByText("Workspace", document.querySelector(".hooks-filter-bar")).click();
      await waitFor(() => document.querySelectorAll('.hooks-item[data-scope="global"]').length === 0);
      delayUntrust = true;
      trustedSection.querySelector('.hooks-trusted-item[data-workspace-root="/tmp/project"] button').click();
      await waitFor(() => Boolean(finishUntrust));
      const workspaceSelect = document.querySelector(".hooks-workspace-bar .ins-compact-select");
      const workspaceOption = (root) => [...document.querySelectorAll('[role="option"]')].find((option) => option.textContent.includes(root));
      workspaceSelect.click();
      await waitFor(() => Boolean(workspaceOption("/tmp/Project")));
      const alternateWorkspaceBadge = workspaceOption("/tmp/Project").querySelector(".ins-pop-opt-badge").textContent;
      const trustedWorkspaceBadge = workspaceOption("/tmp/project").querySelector(".ins-pop-opt-badge").textContent;
      workspaceOption("/tmp/Project").click();
      await waitFor(() => workspaceLoads.at(-1) === "/tmp/Project");
      finishUntrust();
      await waitFor(() => trustedSection.querySelectorAll(".hooks-trusted-item").length === 0);
      await waitFor(() => !document.querySelector(".hooks-filter-bar"));
      const globalCardsAfterUntrust = document.querySelectorAll('.hooks-item[data-scope="global"]').length;
      const workspaceReloadAfterUntrust = workspaceLoads.at(-1);

      // Re-trust to verify zh-CN rendering with filter bar
      workspaceSelect.click();
      await waitFor(() => Boolean(workspaceOption("/tmp/project")));
      flushSync(() => workspaceOption("/tmp/project").click());
      await waitFor(() => !buttonByText("Trust workspace").disabled);
      buttonByText("Trust workspace").click();
      await waitFor(() => document.querySelectorAll('.hooks-item[data-scope="workspace"]').length === 1);

      // Switch to zh-CN
      await i18n.changeLanguage("zh-CN");
      await waitFor(() => document.body.innerText.includes("派活前（拦截）"));
      const zhText = document.body.innerText;
      const zhTrustedSectionText = trustedSection.innerText;

      document.querySelector("pre").textContent = JSON.stringify({
        beforeOfferText,
        cardDisplay,
        globalCardCount: globalCards.length,
        collapsedText,
        overflowDesktop,
        expandedBefore,
        expandedHasSecret: expandedText.includes(inlineSecretToken),
        recollapsedHasSecret: recollapsedText.includes(inlineSecretToken),
        copiedTexts,
        toasts,
        secondCardSummary,
        secondCardExpandedText,
        checkedBefore,
        addExpandedBefore,
        auditExpandedBefore,
        auditText,
        wsAuditDetailHasCopy,
        wsAuditDetailText,
        restoreCardText,
        logExpandedBefore,
        logCollapsedHasSecret: logTextCollapsedCmd.includes(inlineSecretToken),
        logExpandedHasSecret: logTextExpandedCmd.includes(inlineSecretToken),
        wsScopeFilterVisible,
        wsCardSummary,
        globalCardsAfterUntrust,
        alternateWorkspaceBadge,
        trustedWorkspaceBadge,
        workspaceReloadAfterUntrust,
        initialTrustedText,
        initialTrustedCount,
        trustedEmptyAfterLegacy,
        trustedItemForProject,
        dropdownBarHasManageHint,
        zhTrustedSectionText,
        zhText,
        offerCalls,
        actionCalls,
        refreshes: refreshes - refreshBefore,
      });
    })().catch((error) => {
      document.querySelector("pre").textContent = JSON.stringify({ error: String(error) });
    });
  `;

  const result = await runBrowserFixture(fixture);
  expect(result.error).toBeUndefined();
  expect(result.cardDisplay).toBe("flex");
  expect(result.beforeOfferText).toContain("script with spaces.js");
  expect(result.beforeOfferText).toContain("Medium risk");
  expect(result.beforeOfferText).toContain("1.5");
  expect(result.globalCardCount).toBe(2);
  expect(result.overflowDesktop).toBe(false);
  expect(result.collapsedText).toContain("No pending hook suggestions");
  expect(result.collapsedText).toContain("Before dispatch (blocking)");
  expect(result.collapsedText).toContain("Node.js inline script");
  expect(result.collapsedText).toContain("Created by bot-main");
  expect(result.collapsedText).toContain("Last result: Failed");
  expect(result.collapsedText).toContain("1 failed");
  // Raw inline script and collapsed Audit actor are hidden by default
  expect(result.collapsedText).not.toContain("INLINE_PAYLOAD_MARKER_FOR_COLLAPSE_CHECK");
  expect(result.collapsedText).not.toContain("Actor: bot-main");
  // Command disclosure toggles properly & copy preserves argument quoting
  expect(result.expandedBefore).toBe("false");
  expect(result.expandedHasSecret).toBe(true);
  expect(result.recollapsedHasSecret).toBe(false);
  expect(result.copiedTexts).toHaveLength(1);
  expect(result.copiedTexts[0]).toMatch(/^node -e "const fs=require\('fs'\);/);
  expect(result.toasts).toContain("Full command copied");
  // Script followed by -p flag is NOT mislabeled as inline script; 1500ms renders as 1.5s
  expect(result.secondCardSummary).toBe("Node.js · check.js");
  expect(result.secondCardExpandedText).toContain("1.5s");
  // Switch toggled on merged card
  expect(result.checkedBefore).toBe("true");
  expect(result.addExpandedBefore).toBe("false");
  // Audit starts collapsed, opens, handles command-less row cleanly, and triggers restore confirmation
  expect(result.auditExpandedBefore).toBe("false");
  expect(result.auditText).toContain("Actor: bot-main");
  expect(result.wsAuditDetailHasCopy).toBe(false);
  expect(result.wsAuditDetailText).toContain("/tmp/project");
  expect(result.restoreCardText).toContain("old-probe.js");
  // Log starts collapsed, opens with collapsed command, then reveals command
  expect(result.logExpandedBefore).toBe("false");
  expect(result.logCollapsedHasSecret).toBe(false);
  expect(result.logExpandedHasSecret).toBe(true);
  expect(result.wsScopeFilterVisible).toBe(true);
  // POSIX absolute shell path is recognized accurately
  expect(result.wsCardSummary).toBe("Bash · bootstrap.sh");
  // Untrusting from the trusted list while filtered to Workspace resets filter so global hook stays visible
  expect(result.globalCardsAfterUntrust).toBe(1);
  expect(result.alternateWorkspaceBadge).toBe("Untrusted");
  expect(result.trustedWorkspaceBadge).toBe("Trusted");
  expect(result.workspaceReloadAfterUntrust).toBe("/tmp/Project");
  expect(result.initialTrustedCount).toBe(1);
  expect(result.initialTrustedText).toContain("Trusted workspaces");
  expect(result.initialTrustedText).toContain("/tmp/legacy-unregistered");
  expect(result.trustedEmptyAfterLegacy).toContain("No trusted workspaces.");
  expect(result.trustedItemForProject).toBe(true);
  expect(result.dropdownBarHasManageHint).toBe(true);
  // Chinese localization check
  expect(result.zhText).toContain("派活前（拦截）");
  expect(result.zhText).toContain("生效中的 Hooks");
  expect(result.zhText).toContain("工作区 Hooks");
  expect(result.zhText).toContain("审计记录");
  expect(result.zhText).toContain("执行日志");
  expect(result.zhText).toContain("Node.js 内联脚本");
  expect(result.zhTrustedSectionText).toContain("已信任的工作区");
  expect(result.zhTrustedSectionText).toContain("取消信任");
  expect(result.zhTrustedSectionText).toContain("/tmp/project");
  expect(result.refreshes).toBeGreaterThanOrEqual(2);
  expect(result.offerCalls).toEqual([["offer-h1", "accept"], ["offer-h2", "reject"]]);
  expect(result.actionCalls).toEqual([
    ["delete", "h2", 3],
    ["toggle", "h1", false],
    ["create", "turn.completed", "node", ["notify.js", "--quiet"]],
    ["trust", "/tmp/legacy-unregistered", false],
    ["trust", "/tmp/project", true],
    ["trust", "/tmp/project", false],
    ["trust", "/tmp/project", true],
  ]);
}, 40_000);

it("shows clean empty states when no hooks, logs, or audit records exist", async (context) => {
  if (!chrome) return context.skip("Chromium not found; set CHROME_BIN to run the hooks browser test.");
  const fixture = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import i18n from "i18next";
    import "./src/test-setup.ts";
    import { api } from "./src/api.ts";
    import { HooksSettings } from "./src/components/HooksSettings.tsx";

    api.listHooks = async () => ({
      events: ["dispatch.before", "turn.completed", "subsession.completed", "worktree.created", "approval.requested", "board.card_moved"],
      rules: [], hooks: [], trustedWorkspaces: [], workspaceTrusted: false, workspaces: [],
    });
    api.getHooksLog = async () => ({ entries: [] });
    api.getHooksAudit = async () => ({ entries: [] });
    api.listOffers = async () => ({ offers: [] });

    (async () => {
      await i18n.changeLanguage("zh-CN");
      flushSync(() => createRoot(document.querySelector("#app")).render(React.createElement(HooksSettings, { onToast: (m) => toasts.push(m) })));
      await new Promise((r) => setTimeout(r, 80));
      document.querySelector("pre").textContent = JSON.stringify({
        text: document.body.innerText,
        addButtons: document.querySelectorAll('button[aria-expanded="false"]').length,
        hasEmptyBox: Boolean(document.querySelector(".hooks-state-box")),
      });
    })().catch((error) => {
      document.querySelector("pre").textContent = JSON.stringify({ error: String(error) });
    });
  `;
  const result = await runBrowserFixture(fixture);
  expect(result.error).toBeUndefined();
  expect(result.hasEmptyBox).toBe(true);
  expect(result.text).toContain("暂无待确认的 Hook 建议");
  expect(result.text).toContain("暂无生效中的 Hook");
  expect(result.text).toContain("暂无已注册项目或工作区");
  expect(result.addButtons).toBeGreaterThanOrEqual(3);
}, 30_000);

it("keeps narrow-screen hook card metadata compact without vertical gap or overflow", async (context) => {
  if (!chrome) return context.skip("Chromium not found; set CHROME_BIN to run the hooks browser test.");
  const fixture = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import i18n from "i18next";
    import "./src/test-setup.ts";
    import { api } from "./src/api.ts";
    import { HooksSettings } from "./src/components/HooksSettings.tsx";

    api.listHooks = async () => ({
      events: ["dispatch.before", "turn.completed", "subsession.completed", "worktree.created", "approval.requested", "board.card_moved"],
      rules: [],
      hooks: [{
        id: "h1", event: "dispatch.before", command: "node", args: ["-e", "process.exit(0);"],
        timeoutMs: 10000, enabled: true, scope: "global", createdBy: "haohao",
        createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-29T00:00:00.000Z", revision: 1, riskLevel: "medium",
      }],
      trustedWorkspaces: ["/tmp/a-very-long-unregistered-workspace-path-that-should-wrap-cleanly-without-overflowing-the-card-layout/project"],
      workspaceTrusted: false,
      workspaces: [{ root: "/tmp/project", trusted: false }],
    });
    api.getHooksLog = async () => ({ entries: [] });
    api.getHooksAudit = async () => ({ entries: [] });
    api.listOffers = async () => ({ offers: [] });

    (async () => {
      await i18n.changeLanguage("en-US");
      flushSync(() => createRoot(document.querySelector("#app")).render(React.createElement(HooksSettings, { onToast: () => {} })));
      await new Promise((r) => setTimeout(r, 120));
      const meta = document.querySelector(".hooks-meta-group");
      document.querySelector("pre").textContent = JSON.stringify({
        innerWidth: window.innerWidth,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        metaHeight: meta ? Math.round(meta.getBoundingClientRect().height) : -1,
      });
    })().catch((error) => {
      document.querySelector("pre").textContent = JSON.stringify({ error: String(error) });
    });
  `;
  const result = await runBrowserFixture(fixture, "496,900");
  expect(result.error).toBeUndefined();
  expect(result.innerWidth).toBeLessThanOrEqual(640);
  expect(result.overflow).toBe(false);
  expect(result.metaHeight).toBeGreaterThan(0);
  expect(result.metaHeight).toBeLessThan(120);
}, 30_000);
