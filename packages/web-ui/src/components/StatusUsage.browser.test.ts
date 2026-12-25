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

const launchTimeout = 20_000;
const resultElement = /<pre>([^<]+)<\/pre>/;
const startupCrash = /GPU process isn't usable|GPU process (?:exited unexpectedly|launch failed)|no usable sandbox|running as root without --no-sandbox|failed to (?:initialize|move to new) namespace|(?:FATAL|ERROR):[^\n]*sandbox[^\n]*(?:denied|failed)/i;

/**
 * The status bar must show a bare progress bar right after the icon of the engine
 * whose quota is closest to its limit — no extra icon, no text, no percentage —
 * and that bar must open a popover with every engine's quota.
 */
it("attaches a bare usage bar to the matching engine icon and opens the quota popover", async context => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the status usage test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:status-usage-fixture";
  const output = await build({
    root, configFile: false, logLevel: "silent",
    plugins: [{
      name: "status-usage-fixture",
      resolveId(id) { if (id === entry) return join(root, "fixture.js"); },
      load(id) {
        if (id !== join(root, "fixture.js").replaceAll("\\", "/") && id !== join(root, "fixture.js")) return;
        return `
          import React from "react";
          import "./src/test-setup.ts";
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";
          import { StatusUsageChip, StatusUsagePopover, useStatusUsage } from "./src/components/StatusUsage.tsx";
          import { pickStatusUsageItems } from "./src/components/ai-account-shared.ts";
          import { RuntimeBrandIcon } from "./src/icons.tsx";

          const HOUR = 3600000;
          const now = Date.now();
          // remainingPercent is reported by the engine and may carry one decimal that
          // does not line up with the integer usedPercent (real Antigravity data:
          // 32 used / 68.2 remaining), so it is passed through rather than derived.
          const bucket = (id, label, group, window, usedPercent, resetInMs, remainingPercent) => ({
            id, label, group, window, usedPercent,
            remainingPercent: remainingPercent ?? 100 - usedPercent,
            resetsAt: resetInMs == null ? null : new Date(now + resetInMs).toISOString(),
            description: null,
          });
          const antigravityQuota = {
            status: "ok", source: "cli", updatedAt: new Date(now - 2 * 60000).toISOString(), error: null,
            buckets: [
              bucket("gemini-5h", "Gemini 5h", "Gemini", "5h", 82, HOUR + 11 * 60000, 17.8),
              bucket("gemini-weekly", "Gemini 周", "Gemini", "weekly", 32, 6 * 24 * HOUR, 68.2),
              bucket("3p-5h", "Claude / GPT 5h", "Claude / GPT", "5h", 0, null),
              bucket("3p-weekly", "Claude / GPT 周", "Claude / GPT", "weekly", 50, 5 * 24 * HOUR),
            ],
          };
          const withQuota = {
            autoSwitchEnabled: false, shareCodexHistory: true,
            updatedAt: new Date(now).toISOString(),
            providers: [
              {
                provider: "antigravity", displayName: "Antigravity (Google / Gemini)", subtitle: "",
                isolationMode: "native-vault", activeAccountId: "acc_1", todayTokens: 1389777,
                accounts: [{
                  id: "acc_1", provider: "antigravity", displayName: null, email: "me@example.com",
                  providerAccountId: null, planLabel: null, authState: "authenticated", authMethod: "consumer",
                  authDetail: null, paused: false, cooldownUntil: null, cooldownReason: null,
                  quota: antigravityQuota, lastUsedAt: null,
                  createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
                }],
                currentNativeAccount: {
                  email: "me@example.com", subject: null, authMethod: "consumer", tierLabel: null,
                  expiresAt: null, matchedAccountId: "acc_1", quota: antigravityQuota,
                },
              },
              {
                provider: "claude-sdk", displayName: "Claude Code", subtitle: "", isolationMode: "env-home",
                activeAccountId: null, todayTokens: 13900000, accounts: [],
                systemDefaultStatus: {
                  authState: "authenticated", email: "me@example.com", planLabel: "Max",
                  authMethod: "oauth", detail: null,
                  quota: { status: "ok", source: "api", updatedAt: new Date(now - 2 * 60000).toISOString(), error: null,
                    buckets: [
                      bucket("claude-5h", "5h 限额", undefined, "5h", 12, 3 * HOUR),
                      bucket("claude-weekly", "周限额", undefined, "weekly", 91, 4 * 24 * HOUR),
                    ] },
                },
              },
              { provider: "codex-app", displayName: "OpenAI Codex", subtitle: "", isolationMode: "env-home",
                activeAccountId: null, todayTokens: 0, accounts: [] },
              { provider: "opencode", displayName: "OpenCode", subtitle: "", isolationMode: "env-home",
                activeAccountId: null, todayTokens: 0, accounts: [] },
              {
                provider: "dsh", displayName: "DeepSeek Harness", subtitle: "", isolationMode: "env-home",
                activeAccountId: null, todayTokens: 0, accounts: [],
                systemDefaultStatus: {
                  authState: "authenticated", email: "me@example.com", planLabel: null,
                  authMethod: "dsh-account", detail: null,
                  quota: {
                    status: "ok", source: "api", updatedAt: new Date(now - 2 * 60000).toISOString(), error: null,
                    buckets: [
                      { id: "dsh-balance-cny", label: "充值余额", window: "other", kind: "balance", amount: "12.34", currency: "CNY", usedPercent: 0, remainingPercent: 0, resetsAt: null },
                      { id: "dsh-bonus-cny", label: "赠金", window: "other", kind: "bonus", amount: "5.00", currency: "CNY", usedPercent: 0, remainingPercent: 0, resetsAt: null },
                      { id: "dsh-cost-cny", label: "累计消费", window: "other", kind: "cost", amount: "88.00", currency: "CNY", usedPercent: 0, remainingPercent: 0, resetsAt: null },
                    ],
                  },
                },
              },
            ],
          };
          // Same engines, but no readable quota anywhere (logged out / API key only).
          const withoutQuota = {
            ...withQuota,
            providers: withQuota.providers.map(p => ({
              ...p,
              accounts: p.accounts.map(a => ({ ...a, quota: { status: "unavailable", source: "api", buckets: [], updatedAt: new Date(now).toISOString() } })),
              ...(p.currentNativeAccount ? { currentNativeAccount: { ...p.currentNativeAccount, quota: null } } : {}),
              ...(p.systemDefaultStatus ? { systemDefaultStatus: { ...p.systemDefaultStatus, quota: null } } : {}),
            })),
          };
          let payload = withQuota;

          const RUNTIMES = [
            { type: "claude-sdk", label: "Claude Code" },
            { type: "codex-app", label: "Codex" },
            { type: "antigravity", label: "Antigravity CLI" },
            { type: "opencode", label: "OpenCode CLI" },
            { type: "dsh", label: "DeepSeek Harness" },
          ];

          const calls = [];
          window.fetch = async (url, init) => {
            calls.push({ url: String(url), method: init?.method ?? "GET" });
            return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
          };

          const opened = [];
          const h = React.createElement;
          // Mirrors how App wires per-engine chips + one shared popover into the engine icon row.
          function StatusBar() {
            const usage = useStatusUsage(() => {});
            const [popoverState, setPopoverState] = React.useState(null);
            const items = usage.snapshot
              ? pickStatusUsageItems(usage.snapshot, RUNTIMES.map(r => r.type))
              : null;
            const anchorEl = popoverState && items?.has(popoverState.provider) ? popoverState.anchor : null;
            return h("div", { className: "shell", style: { height: "100%" } },
              h("div", { className: "topbar" }),
              h("div", { className: "main" }),
              h("footer", { className: "statusbar" },
                h("div", { className: "status-group" },
                  h("span", { className: "status-conn-btn" }, "已连接"),
                  h("span", { className: "status-runtimes" },
                    RUNTIMES.map(r => {
                      const item = items?.get(r.type);
                      return h("span", {
                        key: r.type, className: "status-runtime", title: r.label + " · 可用",
                        "data-runtime": r.type,
                      },
                        h(RuntimeBrandIcon, { type: r.type, size: 12 }),
                        item && h(StatusUsageChip, {
                          item,
                          expanded: popoverState?.provider === r.type && Boolean(anchorEl),
                          onToggle: (provider, anchor) => setPopoverState(prev => prev?.provider === provider ? null : { provider, anchor }),
                        })
                      );
                    }),
                    h(StatusUsagePopover, {
                      usage,
                      anchorEl,
                      onClose: () => setPopoverState(null),
                      onOpenUsage: () => opened.push("usage"),
                      onOpenAccounts: () => opened.push("accounts"),
                    })
                  )
                )
              )
            );
          }

          const container = document.querySelector("#app");
          flushSync(() => createRoot(container).render(h(StatusBar)));

          const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
          const bar = () => document.querySelector('.status-usage-btn[data-provider="claude-sdk"]');
          const agyBar = () => document.querySelector('.status-usage-btn[data-provider="antigravity"]');
          const dshBar = () => document.querySelector('.status-usage-btn[data-provider="dsh"]');
          const popover = () => document.querySelector(".status-usage-popover");
          const runtimeSpan = type => document.querySelector('.status-runtime[data-runtime="' + type + '"]');

          // Wait for the cached snapshot + TTL-guarded quota hydrate.
          for (let i = 0; i < 100 && !bar(); i++) await wait(20);

          const chip = bar();
          const agyChip = agyBar();
          const dshChip = dshBar();
          const chipRect = chip.getBoundingClientRect();
          const chipText = chip.textContent;
          const chipSvgCount = chip.querySelectorAll("svg").length;
          const chipTitle = chip.getAttribute("title");
          const chipAriaLabel = chip.getAttribute("aria-label");
          const chipExpandedBefore = chip.getAttribute("aria-expanded");
          const popoverBeforeOpen = Boolean(popover());
          const parentRuntime = chip.parentElement.getAttribute("data-runtime");
          const iconRect = chip.parentElement.querySelector("svg").getBoundingClientRect();
          const nextIconRect = runtimeSpan("codex-app").getBoundingClientRect();
          const shellRect = document.querySelector(".shell").getBoundingClientRect();
          const footerRect = document.querySelector(".statusbar").getBoundingClientRect();
          const statusbarText = document.querySelector(".statusbar").textContent;
          const chipHeight = Math.round(chipRect.height);
          const statusbarHeight = Math.round(footerRect.height);
          const chipWidth = Math.round(chipRect.width);
          const fillStyle = chip.querySelector(".quota-ring").getAttribute("data-percent");
          const fillTone = chip.querySelector(".quota-ring-fill").getAttribute("class").replace("quota-ring-fill ", "");
          const agyFill = agyChip.querySelector(".quota-ring").getAttribute("data-percent");
          const dshText = dshChip.textContent;
          const dshTitle = dshChip.getAttribute("title");
          // The bar sits directly after its own icon and before the next engine's icon.
          const afterIcon = chipRect.left >= iconRect.right - 0.5;
          const beforeNextIcon = chipRect.right <= nextIconRect.left + 0.5;
          const barCount = document.querySelectorAll(".status-usage-btn").length;
          const providersWithChip = Array.from(document.querySelectorAll(".status-usage-btn")).map(el => el.getAttribute("data-provider"));

          chip.click();
          await wait(50);

          const pop = popover();
          const popRect = pop.getBoundingClientRect();
          // Read computed styles while the node is still in the document.
          const style = getComputedStyle(pop);
          const popoverPosition = style.position;
          const popoverDisplay = style.display;
          const popoverOverflowY = getComputedStyle(pop.querySelector(".status-usage-popover-body")).overflowY;
          const popoverConnected = pop.isConnected;
          const bodyScrolls = pop.querySelector(".status-usage-popover-body").scrollHeight
            > pop.querySelector(".status-usage-popover-body").clientHeight;
          const rows = Array.from(pop.querySelectorAll(".status-usage-row")).map(row => ({
            name: row.querySelector(".status-usage-row-name").textContent,
            meta: row.querySelector(".status-usage-row-meta").textContent,
            title: row.querySelector(".status-usage-row-head").getAttribute("title"),
            bars: Array.from(row.querySelectorAll(".status-usage-bar-row")).map(barRow => ({
              label: barRow.querySelector(".status-usage-bar-label").textContent,
              pct: barRow.querySelector(".status-usage-bar-pct").textContent,
              fill: barRow.querySelector(".quota-ring")?.getAttribute("data-percent") ?? null,
              tone: barRow.querySelector(".quota-ring-fill")?.getAttribute("class").replace("quota-ring-fill ", "") ?? null,
              // A decimal percentage must stay on one line inside its column: if it
              // wrapped, the row would grow past the single-line label beside it.
              pctOverflows: barRow.querySelector(".status-usage-bar-pct").scrollWidth
                > barRow.querySelector(".status-usage-bar-pct").clientWidth,
              pctWraps: barRow.getBoundingClientRect().height
                > barRow.querySelector(".status-usage-bar-label").getBoundingClientRect().height * 1.5,
            })),
          }));
          const links = Array.from(pop.querySelectorAll(".status-usage-foot-link")).map(el => el.textContent.trim());
          const updatedNote = pop.querySelector(".status-usage-popover-foot small")?.textContent ?? null;
          const expandedAfterOpen = chip.getAttribute("aria-expanded");
          const aboveChip = popRect.bottom <= chipRect.top + 1;
          const insideViewport = popRect.left >= 0 && popRect.right <= window.innerWidth
            && popRect.top >= 0 && popRect.bottom <= window.innerHeight;

          // Footer links hand off to the settings tabs and close the popover.
          pop.querySelector(".status-usage-foot-link").click();
          await wait(30);
          const closedAfterLink = !popover();
          const openedAfterLink = [...opened];

          // Clicking another engine's chip while open re-anchors the single shared popover.
          flushSync(() => chip.click());
          await wait(30);
          flushSync(() => dshChip.click());
          await wait(50);
          const popoverCountAfterSwitch = document.querySelectorAll(".status-usage-popover").length;
          const dshExpandedAfterSwitch = dshChip.getAttribute("aria-expanded");
          const claudeExpandedAfterSwitch = chip.getAttribute("aria-expanded");
          const dshPopoverLeft = Math.round(popover().getBoundingClientRect().left);
          const dshPopoverStyleLeft = popover().style.left;
          const dshChipLeft = Math.round(dshChip.getBoundingClientRect().left);
          const viewportWidth = document.documentElement.clientWidth;
          const claudeChipLeft = Math.round(chipRect.left);
          flushSync(() => dshChip.click());
          await wait(30);

          // Reopen and dismiss with Escape.
          chip.click();
          await wait(50);
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          await wait(30);
          const closedAfterEscape = !popover();

          // Reopen and dismiss with an outside click.
          chip.click();
          await wait(50);
          document.querySelector("#outside").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
          await wait(30);
          const closedAfterOutside = !popover();

          // A short window must not push the popover off the top edge: it shrinks and
          // its body scrolls instead.
          container.style.height = "220px";
          window.dispatchEvent(new Event("resize"));
          await wait(30);
          chip.click();
          await wait(50);
          const shortPop = popover();
          const shortRect = shortPop.getBoundingClientRect();
          const shortChipRect = chip.getBoundingClientRect();
          const shortBody = shortPop.querySelector(".status-usage-popover-body");
          const short = {
            top: shortRect.top,
            height: shortRect.height,
            maxHeight: shortPop.style.maxHeight,
            chipTop: shortChipRect.top,
            gapAboveChip: shortChipRect.top - shortRect.bottom,
            insideViewport: shortRect.top >= 0 && shortRect.bottom <= window.innerHeight,
            bodyOverflowY: getComputedStyle(shortBody).overflowY,
            bodyScrolls: shortBody.scrollHeight > shortBody.clientHeight,
            rowsRendered: shortPop.querySelectorAll(".status-usage-row").length,
          };
          chip.click();
          await wait(30);

          // Quota-only updates must not bounce back into POST /quota/refresh.
          const callsBeforeQuotaEvent = calls.length;
          window.dispatchEvent(new CustomEvent("haoagent:accounts-updated", { detail: { reason: "quota" } }));
          await wait(120);
          const callsAfterQuotaEvent = calls.slice(callsBeforeQuotaEvent);

          // An attached quota snapshot updates immediately with zero HTTP calls.
          const callsBeforeInlineQuota = calls.length;
          window.dispatchEvent(new CustomEvent("haoagent:accounts-updated", {
            detail: { reason: "quota", snapshot: withoutQuota },
          }));
          await wait(60);
          const barAfterInlineQuota = document.querySelectorAll(".status-usage-btn").length;
          const callsAfterInlineQuota = calls.slice(callsBeforeInlineQuota);

          // Re-hydrate with no readable quota anywhere via plain event.
          payload = withoutQuota;
          window.dispatchEvent(new CustomEvent("haoagent:accounts-updated"));
          await wait(120);
          const barAfterNoQuota = document.querySelectorAll(".status-usage-btn").length;
          const iconsStillThere = document.querySelectorAll(".status-runtime > svg").length;

          document.querySelector("body > pre").textContent = JSON.stringify({
            chipText, chipSvgCount, chipTitle, chipAriaLabel, chipHeight, chipWidth, statusbarHeight,
            statusbarText, parentRuntime, afterIcon, beforeNextIcon, barCount, providersWithChip,
            fillStyle, fillTone, agyFill, dshText, dshTitle,
            popoverCountAfterSwitch, dshExpandedAfterSwitch, claudeExpandedAfterSwitch,
            dshPopoverLeft, dshPopoverStyleLeft, dshChipLeft, claudeChipLeft, viewportWidth,
            chipExpandedBefore, popoverBeforeOpen, expandedAfterOpen,
            rows, links, updatedNote, aboveChip, insideViewport,
            closedAfterLink, openedAfterLink, closedAfterEscape, closedAfterOutside,
            popoverPosition, popoverDisplay, popoverOverflowY, popoverConnected, bodyScrolls,
            popoverWidth: Math.round(popRect.width), popoverHeight: Math.round(popRect.height),
            footerAtBottom: Math.abs(footerRect.bottom - shellRect.bottom) < 1,
            short, callsAfterQuotaEvent, barAfterInlineQuota, callsAfterInlineQuota,
            barAfterNoQuota, iconsStillThere,
            calls,
          });
        `;
      },
    }],
    build: { write: false, rollupOptions: { input: entry } },
  });
  if (Array.isArray(output) || !("output" in output)) throw new Error("Expected a single browser bundle");
  const bundle = output.output.find(chunk => chunk.type === "chunk");
  if (!bundle) throw new Error("Missing browser bundle");
  const styles = await Promise.all(
    ["tokens.css", "styles.css", "components/quota-ring.css", "components/status-usage.css"].map(file => readFile(join(root, "src", file), "utf8"))
  );
  const html = '<!doctype html><meta charset=utf-8><link rel=stylesheet href=/style.css><div id=app style="width:1200px;height:700px"></div><div id=outside style="width:50px;height:50px"></div><pre></pre><script type=module src=/app.js></script>';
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
      const profile = await mkdtemp(join(tmpdir(), "hao-status-usage-"));
      profiles.push(profile);
      const args = ["--headless=new", "--disable-gpu", "--disable-features=Vulkan", "--disable-dev-shm-usage",
        "--no-first-run", "--disable-background-networking", "--user-data-dir=" + profile, "--virtual-time-budget=8000",
        // Headless Chrome defaults to an 800x600 window with a ~762x484 viewport, which is
        // smaller than the app's minimum window (920x620). Pin the window so the fixture
        // measures the layout at a size the app actually ships at.
        "--window-size=1200,900"];
      if (process.getuid?.() === 0 || attempt === 2) args.push("--no-sandbox");
      if (attempt === 2) args.push("--in-process-gpu");
      args.push("--dump-dom", "http://127.0.0.1:" + address.port);
      try {
        ({ stdout } = await promisify(execFile)(chrome, args, {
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
        if (attempt === 2) return context.skip(reason);
      }
    }
    const result = JSON.parse(stdout.match(resultElement)?.[1] ?? "null");
    if (!result) {
      process.stderr.write(`\n[status-usage] no result. stdout tail: ${stdout.slice(-600)}\n`);
    }
    expect(result).toBeTruthy();

    // Per-engine chips: Claude (ring 9% warn), Antigravity (ring 17.8% warn), and
    // DeepSeek Harness (compact balance text). OpenCode and Codex stay bare icons.
    expect(result.barCount).toBe(3);
    expect(result.providersWithChip).toEqual(["claude-sdk", "antigravity", "dsh"]);
    expect(result.parentRuntime).toBe("claude-sdk");
    expect(result.afterIcon).toBe(true);
    expect(result.beforeNextIcon).toBe(true);
    expect(result.chipText).toBe("");
    expect(result.chipSvgCount).toBe(1);
    expect(result.agyFill).toBe("17.8");
    expect(result.dshText).toContain("12.34");
    expect(result.dshTitle).toContain("充值余额");
    expect(result.dshTitle).toContain("赠金");
    expect(result.dshTitle).toContain("累计消费");
    expect(result.statusbarText).toContain("已连接");
    expect(result.statusbarText).toContain("12.34");
    // Switching triggers keeps exactly one popover open and moves its anchor.
    expect(result.popoverCountAfterSwitch).toBe(1);
    expect(result.dshExpandedAfterSwitch).toBe("true");
    expect(result.claudeExpandedAfterSwitch).toBe("false");
    const expectedDshLeft = Math.max(8, Math.min(result.dshChipLeft, result.viewportWidth - result.popoverWidth - 8));
    expect(
      Math.abs(result.dshPopoverLeft - expectedDshLeft),
      JSON.stringify({
        dshPopoverLeft: result.dshPopoverLeft,
        dshPopoverStyleLeft: result.dshPopoverStyleLeft,
        expectedDshLeft,
        dshChipLeft: result.dshChipLeft,
        claudeChipLeft: result.claudeChipLeft,
        viewportWidth: result.viewportWidth,
        popoverWidth: result.popoverWidth,
      })
    ).toBeLessThanOrEqual(2);
    // Ring arc matches what is left, so a nearly spent window is a nearly empty ring.
    expect(result.fillStyle).toBe("9");
    expect(result.fillTone).toBe("warn");
    expect(result.chipWidth).toBeLessThanOrEqual(24);
    expect(result.chipHeight).toBeLessThanOrEqual(26);
    expect(result.statusbarHeight).toBe(26);
    expect(result.footerAtBottom).toBe(true);
    // Remaining percentage and reset time are hover-only. The weekly reset is 4 days
    // out, which formatResetTime renders as a date rather than a relative span.
    expect(result.chipTitle).toMatch(/^Claude · 周限额 剩余 9% · \d{2}\/\d{2} \d{2}:\d{2} 重置\n点击查看全部引擎用量$/);
    expect(result.chipAriaLabel).toBe("Claude 周限额 剩余 9%");
    expect(result.chipExpandedBefore).toBe("false");
    expect(result.popoverBeforeOpen).toBe(false);

    // Popover: only logged-in / used engines, each with its own quota rings or amounts.
    expect(result.expandedAfterOpen).toBe("true");
    expect(result.rows.map((r: { name: string }) => r.name)).toEqual(["Antigravity", "Claude Code", "DeepSeek Harness"]);
    expect(result.rows[0].meta).toBe("1h 11m 后重置");
    expect(result.rows[0].bars.map((b: { label: string }) => b.label)).toEqual([
      "Gemini 5h", "Gemini 周", "Claude / GPT 5h", "Claude / GPT 周",
    ]);
    // Text shows the engine's own remaining figure, decimals and all.
    expect(result.rows[0].bars.map((b: { pct: string }) => b.pct)).toEqual(["17.8%", "68.2%", "100%", "50%"]);
    // Ring arc matches the remaining figure, not 100 − used.
    expect(result.rows[0].bars.map((b: { fill: string }) => b.fill)).toEqual([
      "17.8", "68.2", "100", "50",
    ]);
    // Colour still warns on how much is used.
    expect(result.rows[0].bars[0].tone).toBe("warn");
    expect(result.rows[0].bars[1].tone).toBe("ok");
    expect(result.rows[0].bars[2].tone).toBe("ok");
    // A decimal must not wrap or clip in its column.
    expect(result.rows[0].bars.map((b: { pctOverflows: boolean }) => b.pctOverflows)).toEqual([false, false, false, false]);
    expect(result.rows[0].bars.map((b: { pctWraps: boolean }) => b.pctWraps)).toEqual([false, false, false, false]);
    // A row with quota shows its soonest reset; today's tokens are the fallback without quota.
    expect(result.rows[1].meta).toBe("3h 后重置");
    expect(result.rows[1].title).toBe("管理 Claude Code 账户 · 今日 13.9M tok");
    expect(result.rows[1].bars.map((b: { label: string }) => b.label)).toEqual(["5h 限额", "周限额"]);
    expect(result.rows[1].bars.map((b: { pct: string }) => b.pct)).toEqual(["88%", "9%"]);
    expect(result.rows[1].bars.map((b: { fill: string }) => b.fill)).toEqual(["88", "9"]);
    expect(result.rows[1].bars[1].tone).toBe("warn");

    // Footer and placement.
    expect(result.links).toEqual(["使用详情与历史", "管理账户…"]);
    expect(result.updatedNote).toBe("2 分钟前更新");
    expect(result.popoverConnected).toBe(true);
    expect(result.popoverPosition).toBe("fixed");
    expect(result.popoverDisplay).toBe("flex");
    expect(result.popoverOverflowY).toBe("auto");
    expect(result.popoverWidth).toBeLessThanOrEqual(360);
    expect(result.aboveChip).toBe(true);
    expect(result.insideViewport).toBe(true);
    // Tall window: the popover takes its natural height, nothing scrolls.
    expect(result.bodyScrolls).toBe(false);

    // Dismissal and hand-off.
    expect(result.closedAfterLink).toBe(true);
    expect(result.openedAfterLink).toEqual(["usage"]);
    expect(result.closedAfterEscape).toBe(true);
    expect(result.closedAfterOutside).toBe(true);

    // Short window: capped to the room above the bar, body scrolls, content intact.
    expect(result.short.insideViewport).toBe(true);
    // Exactly 8px from the top edge and 8px above the bar, and never taller than that gap.
    expect(result.short.top).toBe(8);
    expect(result.short.gapAboveChip).toBe(8);
    expect(result.short.maxHeight).toBe(`${result.short.chipTop - 16}px`);
    expect(result.short.height).toBeLessThanOrEqual(result.short.chipTop - 16);
    expect(result.short.bodyOverflowY).toBe("auto");
    expect(result.short.bodyScrolls).toBe(true);
    expect(result.short.rowsRendered).toBe(3);

    // Quota-only event triggers a read-only GET (no POST /quota/refresh bounce).
    expect(result.callsAfterQuotaEvent).toEqual([
      { url: "http://127.0.0.1:18790/api/v1/ai-accounts", method: "GET" },
    ]);
    // Inline snapshot updates immediately without any HTTP request.
    expect(result.barAfterInlineQuota).toBe(0);
    expect(result.callsAfterInlineQuota).toEqual([]);

    // No readable quota → no bar, but the engine icons are untouched.
    expect(result.barAfterNoQuota).toBe(0);
    expect(result.iconsStillThere).toBe(5);

    // Hydration uses the cheap cached GET first, then the TTL-guarded refresh.
    expect(result.calls.slice(0, 2)).toEqual([
      { url: "http://127.0.0.1:18790/api/v1/ai-accounts", method: "GET" },
      { url: "http://127.0.0.1:18790/api/v1/ai-accounts/quota/refresh", method: "POST" },
    ]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.all(profiles.filter(p => !crashedProfiles.has(p)).map(p => rm(p, { recursive: true, force: true })));
    await Promise.all([...crashedProfiles].map(p => rm(p, { recursive: true, force: true }).catch(() => {})));
  }
}, 120_000);
