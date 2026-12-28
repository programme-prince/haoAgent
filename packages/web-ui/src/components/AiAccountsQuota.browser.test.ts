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
 * The settings → AI 账户 panel must show how much quota is LEFT, in both the collapsed
 * provider header and the expanded account detail, with the bar length matching the
 * figure and a one-decimal value staying on one line.
 */
it("shows remaining quota in the accounts panel header and detail", async context => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the accounts quota test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:accounts-quota-fixture";
  const output = await build({
    root, configFile: false, logLevel: "silent",
    plugins: [{
      name: "accounts-quota-fixture",
      resolveId(id) { if (id === entry) return join(root, "fixture.js"); },
      load(id) {
        if (id !== join(root, "fixture.js").replaceAll("\\", "/") && id !== join(root, "fixture.js")) return;
        return `
          import React from "react";
          import "./src/test-setup.ts";
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";
          import { AiAccountsPanel } from "./src/components/AiAccountsPanel.tsx";
          import { AppDialogHost } from "./src/components/AppDialogHost.tsx";
          import { i18n } from "./src/i18n/index.ts";

          const HOUR = 3600000;
          const now = Date.now();
          const bucket = (id, label, group, window, usedPercent, remainingPercent, resetInMs) => ({
            id, label, group, window, usedPercent, remainingPercent,
            resetsAt: resetInMs == null ? null : new Date(now + resetInMs).toISOString(),
            description: null,
          });
          // Real Antigravity shape: the remaining figure carries one decimal and does
          // not line up with the integer used figure (68.2 + 32 = 100.2).
          const quota = {
            status: "ok", source: "cli", updatedAt: new Date(now).toISOString(), error: null,
            buckets: [
              bucket("gemini-5h", "Gemini 5h", "Gemini", "5h", 0, 100, 4 * HOUR + 54 * 60000),
              bucket("gemini-weekly", "Gemini 周", "Gemini", "weekly", 32, 68.2, 6 * 24 * HOUR),
              bucket("3p-5h", "Claude / GPT 5h", "Claude / GPT", "5h", 0, 100, null),
              bucket("3p-weekly", "Claude / GPT 周", "Claude / GPT", "weekly", 50, 50, 5 * 24 * HOUR),
            ],
          };
          const account = {
            id: "acc_1", provider: "antigravity", displayName: null, email: "me@example.com",
            providerAccountId: null, planLabel: null, authState: "authenticated", authMethod: "consumer",
            authDetail: null, paused: false, cooldownUntil: null, cooldownReason: null,
            quota, lastUsedAt: null,
            createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
          };
          const snapshot = {
            autoSwitchEnabled: false, shareCodexHistory: true,
            updatedAt: new Date(now).toISOString(),
            providers: [
              {
                provider: "antigravity", displayName: "Antigravity (Google / Gemini)", subtitle: "",
                isolationMode: "native-vault", activeAccountId: "acc_1", todayTokens: 1389777,
                accounts: [account],
                currentNativeAccount: {
                  email: "me@example.com", subject: null, authMethod: "consumer", tierLabel: null,
                  expiresAt: null, matchedAccountId: "acc_1", quota,
                },
              },
              {
                provider: "claude-sdk", displayName: "Claude Code", subtitle: "", isolationMode: "env-home",
                activeAccountId: null, todayTokens: 13000000, accounts: [],
                systemDefaultStatus: {
                  authState: "authenticated", email: "me@example.com", planLabel: "Max",
                  authMethod: "oauth", detail: null, quota: null,
                },
              },
            ],
          };

          const fixtureProvider = snapshot.providers[1];
          fixtureProvider.effectiveSource = "system-default";
          fixtureProvider.accounts.push({
            ...account, provider: "claude-sdk", id: "relay", displayName: "Gateway account",
            accountKind: "custom-api", quota: null,
            magpieRoute: { gatewayOrigin: "http://localhost:3425", route: "group/coding", upstreams: ["example/model"] },
          });
          let reads = 0;
          let callsToWrite = 0;
          let poll;
          let visibility = "visible";
          Object.defineProperty(document, "visibilityState", { get: () => visibility });
          const setIntervalReal = window.setInterval.bind(window);
          window.setInterval = (callback, delay, ...args) => {
            if (delay === 45000) { poll = callback; return -42; }
            return setIntervalReal(callback, delay, ...args);
          };
          window.fetch = async (url) => {
            const endpoint = new URL(String(url), location.href).pathname;
            let response = snapshot;
            if (endpoint === "/api/v1/ai-accounts") reads++;
            if (endpoint.endsWith("/cc-switch")) response = { providers: [
              { id: "candidate", appType: "claude", provider: "claude-sdk", name: "Local relay",
                endpointOrigin: "https://example.org", current: true, importStatus: "ready" },
            ] };
            if (endpoint.endsWith("/cc-switch/import")) response = { accountId: "candidate" };
            if (endpoint.endsWith("/system-write/preview")) response = {
              confirmation: "08e85650-58a3-44a0-874b-33b1e6e61f4d", ccSwitchMayOverwrite: true,
            };
            if (endpoint.endsWith("/system-write")) {
              callsToWrite++;
              response = { backupId: "fixture-backup" };
            }
            return new Response(JSON.stringify(response), { status: 200, headers: { "Content-Type": "application/json" } });
          };

          const h = React.createElement;
          const container = document.querySelector("#app");
          flushSync(() => createRoot(container).render(
            h(React.Fragment, null,
              h(AiAccountsPanel, { runtimes: [], onRefreshRuntimes: async () => {}, onToast: () => {} }),
              h(AppDialogHost)
            )
          ));

          const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
          const overflows = el => el.scrollWidth > el.clientWidth + 1;

          // Wait for the snapshot and the expanded provider card.
          for (let i = 0; i < 100 && !document.querySelector(".ai-quota-grid"); i++) {
            const header = document.querySelector(".ai-provider-header");
            if (header && !document.querySelector(".ai-quota-grid")) header.click();
            await wait(20);
          }

          const headerRows = Array.from(document.querySelectorAll(".ai-header-quota-row")).map(row => ({
            label: row.querySelector(".ai-header-quota-label").textContent,
            pct: row.querySelector(".ai-header-quota-pct").textContent,
            fill: row.querySelector(".quota-ring").getAttribute("data-percent"),
            tone: row.querySelector(".quota-ring-fill").getAttribute("class").replace("quota-ring-fill ", ""),
            overflows: overflows(row.querySelector(".ai-header-quota-pct")),
            wraps: row.getBoundingClientRect().height
              > row.querySelector(".ai-header-quota-label").getBoundingClientRect().height * 1.6,
          }));
          const headerTitle = document.querySelector(".ai-header-quota-stack")?.getAttribute("title") ?? null;

          const detail = Array.from(document.querySelectorAll(".ai-quota-item")).map(item => ({
            label: item.querySelector(".ai-quota-label").textContent,
            values: item.querySelector(".ai-quota-values").textContent.replace(/\\s+/g, " ").trim(),
            trackLabel: item.querySelector(".ai-quota-track").getAttribute("aria-label"),
            fill: item.querySelector(".ai-quota-fill").getAttribute("style"),
            tone: item.querySelector(".ai-quota-fill").className.replace("ai-quota-fill ", ""),
            overflows: overflows(item.querySelector(".ai-quota-values")),
          }));
          const resetLabels = Array.from(document.querySelectorAll(".ai-quota-reset")).map(el => el.textContent);
          const panelText = document.querySelector(".ai-accounts-panel").textContent;

          const eventually = async (predicate) => {
            for (let i = 0; i < 75 && !predicate(); i++) await wait(20);
            return Boolean(predicate());
          };
          const refreshes = [];
          let before = reads;
          fixtureProvider.effectiveSource = "cc-switch";
          fixtureProvider.systemDefaultConnection = { ccSwitchProvider: "External relay" };
          snapshot.updatedAt = new Date(now + 1000).toISOString();
          window.dispatchEvent(new CustomEvent("haoagent:accounts-updated", { detail: { reason: "external" } }));
          refreshes.push(await eventually(() => reads > before && document.body.textContent.includes("External relay")));
          before = reads;
          window.dispatchEvent(new Event("focus"));
          refreshes.push(await eventually(() => reads > before));
          before = reads;
          visibility = "hidden";
          poll?.();
          await wait(20);
          refreshes.push(reads === before);
          visibility = "visible";
          document.dispatchEvent(new Event("visibilitychange"));
          refreshes.push(await eventually(() => reads > before));
          before = reads;
          poll?.();
          refreshes.push(await eventually(() => reads > before));

          const claude = document.querySelectorAll(".ai-provider-card")[1];
          claude.querySelector(".ai-provider-header").click();
          const button = (root, label) => [...root.querySelectorAll("button")].find(el => el.textContent.trim() === label);
          const option = () => document.querySelector('[role="dialog"] .question-option input');
          await eventually(() => button(claude, "从 cc-switch 导入"));
          button(claude, "从 cc-switch 导入")?.click();
          const hasImportChoice = await eventually(option);
          option()?.click();
          button(document, "导入供应商")?.click();
          const imported = await eventually(() => !document.querySelector('[role="dialog"]'));
          const zhRoute = claude.textContent.includes("已配置上游 · example/model");
          await i18n.changeLanguage("en-US");
          await eventually(() => button(claude, "Write to system default"));
          const enRoute = claude.textContent.includes("Configured upstreams · example/model");
          button(claude, "Write to system default")?.click();
          const warned = await eventually(() => document.querySelector('[role="dialog"]')
            ?.textContent.includes("cc-switch may overwrite this change"));
          const writeBeforeConfirmation = callsToWrite;
          button(document, "Back up and write")?.click();
          const written = await eventually(() => callsToWrite === 1);

          document.querySelector("body > pre").textContent = JSON.stringify({
            headerRows, headerTitle, detail, resetLabels,
            mentionsUsed: /已用\\s*\\d/.test(panelText),
            refreshes, hasImportChoice, imported, zhRoute, enRoute, warned, writeBeforeConfirmation, written,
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
    ["tokens.css", "styles.css", "components/quota-ring.css", "components/ai-accounts.css"].map(file => readFile(join(root, "src", file), "utf8"))
  );
  const html = '<!doctype html><meta charset=utf-8><link rel=stylesheet href=/style.css><div id=app style="width:1100px"></div><pre></pre><script type=module src=/app.js></script>';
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
      const profile = await mkdtemp(join(tmpdir(), "hao-accounts-quota-"));
      profiles.push(profile);
      const args = ["--headless=new", "--disable-gpu", "--disable-features=Vulkan", "--disable-dev-shm-usage",
        "--no-first-run", "--disable-background-networking", "--user-data-dir=" + profile, "--virtual-time-budget=8000",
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
      process.stderr.write(`\n[accounts-quota] no result. stdout tail: ${stdout.slice(-600)}\n`);
    }
    expect(result).toBeTruthy();

    // Collapsed header: the two Gemini windows, as remaining.
    expect(result.headerRows.map((r: { label: string }) => r.label)).toEqual(["Gemini 5h", "Gemini 周"]);
    expect(result.headerRows.map((r: { pct: string }) => r.pct)).toEqual(["剩余 100%", "剩余 68.2%"]);
    expect(result.headerRows.map((r: { fill: string }) => r.fill)).toEqual(["100", "68.2"]);
    expect(result.headerRows.map((r: { tone: string }) => r.tone)).toEqual(["ok", "ok"]);
    // The decimal value must fit its column on one line.
    expect(result.headerRows.map((r: { overflows: boolean }) => r.overflows)).toEqual([false, false]);
    expect(result.headerRows.map((r: { wraps: boolean }) => r.wraps)).toEqual([false, false]);
    expect(result.headerTitle).toBe("当前激活账号的周期剩余额度");

    // Expanded detail: all four windows, remaining only.
    expect(result.detail.map((d: { label: string }) => d.label)).toEqual([
      "Gemini 5h", "Gemini 周", "Claude / GPT 5h", "Claude / GPT 周",
    ]);
    expect(result.detail.map((d: { values: string }) => d.values)).toEqual([
      "剩余 100%", "剩余 68.2%", "剩余 100%", "剩余 50%",
    ]);
    expect(result.detail.map((d: { trackLabel: string }) => d.trackLabel)).toEqual([
      "Gemini 5h 剩余 100%", "Gemini 周 剩余 68.2%", "Claude / GPT 5h 剩余 100%", "Claude / GPT 周 剩余 50%",
    ]);
    expect(result.detail.map((d: { fill: string }) => d.fill)).toEqual([
      "width: 100%;", "width: 68.2%;", "width: 100%;", "width: 50%;",
    ]);
    expect(result.detail.map((d: { overflows: boolean }) => d.overflows)).toEqual([false, false, false, false]);

    // No "已用 N%" wording anywhere in the panel.
    expect(result.mentionsUsed).toBe(false);
    expect(result.resetLabels.length).toBeGreaterThan(0);
    expect(result.refreshes).toEqual([true, true, true, true, true]);
    expect(result).toMatchObject({
      hasImportChoice: true, imported: true, zhRoute: true, enRoute: true,
      warned: true, writeBeforeConfirmation: 0, written: true,
    });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.all(profiles.filter(p => !crashedProfiles.has(p)).map(p => rm(p, { recursive: true, force: true })));
    await Promise.all([...crashedProfiles].map(p => rm(p, { recursive: true, force: true }).catch(() => {})));
  }
}, 120_000);
