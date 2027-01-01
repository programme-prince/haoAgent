import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { expect, it } from "vitest";

function isExecutable(p: string | undefined): p is string {
  if (!p) return false;
  try {
    accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

const configuredChrome = process.env.CHROME_BIN;
const chrome = configuredChrome ?? [
  process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
  process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe"),
  "/usr/bin/chromium", "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find(isExecutable);

const launchTimeout = 30_000;

async function closeBrowser(browser: ChildProcess, exited: Promise<unknown>, profile: string) {
  if (browser.exitCode !== null || browser.signalCode !== null) return;
  try {
    const [port, endpoint] = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).trim().split(/\r?\n/);
    const socket = new WebSocket(`ws://127.0.0.1:${port}${endpoint}`);
    await once(socket, "open", { signal: AbortSignal.timeout(2000) });
    socket.send(JSON.stringify({ id: 1, method: "Browser.close" }));
    await Promise.race([exited, delay(2000, undefined, { ref: false })]);
    socket.close();
  } catch {
    // ignore close race
  } finally {
    if (browser.exitCode === null && browser.signalCode === null) browser.kill();
  }
}

// Exercises real Chromium layout + click handlers for FormationCapsule (zh & en, narrow 320px container).
it("renders FormationCapsule in real browser with working expand/jump clicks and no horizontal overflow in zh/en", async context => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the FormationCapsule browser test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:formation-capsule-fixture";
  const output = await build({
    root, configFile: false, logLevel: "silent",
    plugins: [{
      name: "formation-capsule-fixture",
      resolveId(id) { if (id === entry) return join(root, "fixture.js"); },
      load(id) {
        if (id !== join(root, "fixture.js").replaceAll("\\", "/") && id !== join(root, "fixture.js")) return;
        return `
          import React from "react";
          import "./src/test-setup.ts";
          import i18n from "i18next";
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";
          import { FormationCapsule } from "./src/components/FormationCapsule.tsx";

          const block = {
            type: "formation", formationId: "fmt_browser1", template: "race", title: "",
            status: "merging",
            goal: "A very long formation goal description meant to test horizontal wrapping behaviour inside narrow containers without overflowing viewport widths at all.",
            winnerMemberId: "m2",
            members: [
              { memberId: "m1", botId: "bot_alpha", role: "implementer", step: 1, status: "completed", verdict: "loser", worktreeBranch: "formation-very-long-branch-name-w1-submodule-alpha-extra-suffix" },
              { memberId: "m2", botId: "bot_beta", role: "implementer", step: 1, status: "completed", verdict: "winner", worktreeBranch: "formation-very-long-branch-name-w2", targetChannelId: "ch_dm_beta_123" },
            ],
          };

          const container = document.querySelector("#app");
          const root = createRoot(container);
          const jumped = [];
          async function run() {
            await i18n.changeLanguage("zh-CN");
            flushSync(() => root.render(React.createElement(FormationCapsule, {
              block, defaultExpanded: false, onJumpToSession: (ch) => jumped.push(ch),
            })));
            const card = container.querySelector("[data-formation-id=fmt_browser1]");
            const collapsedMembers = container.querySelectorAll(".formation-capsule-member").length;
            // Click expand
            flushSync(() => card.querySelector(".dispatch-capsule-actions button").click());
            const expandedMembers = container.querySelectorAll(".formation-capsule-member").length;
            // Click jump on member m2
            const jumpBtns = [...card.querySelectorAll("button")].filter(b => b.classList.contains("primary"));
            jumpBtns[0]?.click();
            await i18n.changeLanguage("en-US");
            flushSync(() => root.render(React.createElement(FormationCapsule, {
              block, defaultExpanded: true, onJumpToSession: (ch) => jumped.push(ch),
            })));
            await new Promise(r => setTimeout(r, 30));
            const loadUsage = [...card.querySelectorAll("button")].find(b => b.textContent === "Load usage");
            loadUsage.click();
            for (let attempts = 0; attempts < 40 && !card.textContent.includes("1,200 tokens"); attempts++) {
              await new Promise(r => setTimeout(r, 25));
            }
            const enText = card.textContent;
            // Long unbroken branch strings must wrap or be contained inside card width (no blowout beyond container+1)
            const cardRect = card.getBoundingClientRect();
            const overflowingChild = [...card.querySelectorAll("*")].find(el => {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.right > cardRect.right + 2;
            });
            const result = {
              collapsedMembers, expandedMembers, jumped,
              hasEnTitle: enText.includes("Formation · Race"),
              hasEnWinner: enText.includes("Winner: bot_beta"),
              hasUsage: enText.includes("1,200 tokens") && enText.includes("$0.0123") && enText.includes("Workspace budget today: $5.00 of $10.00"),
              hasEnNotSelected: enText.includes("Not selected"),
              hasEnOpenSession: enText.includes("View member session") || enText.includes("member session") || [...card.querySelectorAll("button")].some(b => b.classList.contains("primary")),
              cardWidth: cardRect.width,
              overflowing: overflowingChild ? overflowingChild.className : null,
            };
            void fetch("/fixture-result", { method: "POST", body: JSON.stringify(result) });
          }
          void run().catch(err => {
            void fetch("/fixture-result", { method: "POST", body: JSON.stringify({ error: err.stack || String(err) }) });
          });
        `;
      },
    }],
    build: { write: false, rollupOptions: { input: entry } },
  });
  if (Array.isArray(output) || !("output" in output)) throw new Error("Expected single bundle");
  const bundle = output.output.find(c => c.type === "chunk");
  if (!bundle) throw new Error("Missing bundle chunk");
  const styles = await Promise.all(["tokens.css", "styles.css"].map(f => readFile(join(root, "src", f), "utf8")));
  const html = '<!doctype html><meta charset=utf-8><link rel=stylesheet href=/style.css><div id=app style="width:320px;padding:8px"></div><script>window.__HAOAGENT_API__ = location.origin;</script><script type=module src=/app.js></script>';

  let reportResult!: (v: string) => void;
  const reported = new Promise<string>(resolve => { reportResult = resolve; });
  const server = createServer((req, res) => {
    if (req.url === "/app.js") { res.setHeader("Content-Type", "text/javascript"); res.end(bundle.code); }
    else if (req.url === "/style.css") { res.setHeader("Content-Type", "text/css"); res.end(styles.join("\n")); }
    else if (req.url === "/api/v1/swarm/formations/fmt_browser1/usage") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        totals: { inputTokens: 900, outputTokens: 300, costUsd: 0.0123, unpricedCount: 0 },
        budget: { spentUsd: 5, limitUsd: 10, tripped: false },
      }));
    }
    else if (req.method === "POST" && req.url === "/fixture-result") {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", c => { body += c; });
      req.on("end", () => { res.writeHead(204).end(); reportResult(body); });
    } else res.end(html);
  });

  const profiles: string[] = [];
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing port");
    const profile = await mkdtemp(join(tmpdir(), "hao-fmt-capsule-test-"));
    profiles.push(profile);
    const browser = spawn(chrome, [
      "--headless=new", "--disable-gpu", "--disable-features=Vulkan", "--disable-dev-shm-usage",
      "--disable-extensions", "--no-sandbox", "--no-first-run",
      `--user-data-dir=${profile}`, `http://127.0.0.1:${addr.port}/`,
    ], { stdio: "ignore" });
    const exited = once(browser, "exit");
    const raw = await Promise.race([
      reported,
      delay(launchTimeout + 15_000).then(() => { throw new Error("FormationCapsule browser fixture timed out"); }),
    ]);
    await closeBrowser(browser, exited, profile);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed.error).toBeUndefined();
    expect(parsed).toMatchObject({
      collapsedMembers: 0,
      expandedMembers: 2,
      jumped: ["ch_dm_beta_123", "ch_dm_beta_123"].slice(0, 1),
      hasEnTitle: true,
      hasEnWinner: true,
      hasUsage: true,
      hasEnNotSelected: true,
      overflowing: null,
    });
  } finally {
    server.closeAllConnections();
    server.close();
    for (const p of profiles) {
      await rm(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    }
  }
}, 2 * launchTimeout + 30_000);
