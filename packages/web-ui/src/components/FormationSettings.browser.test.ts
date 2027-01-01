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

it("renders FormationTemplatesCard and FormationCapsule in zh/en without breaking layout or misleading controls", async context => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the Formation settings layout test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:formation-settings-fixture";
  const output = await build({
    root, configFile: false, logLevel: "silent",
    plugins: [{
      name: "formation-settings-fixture",
      resolveId(id) { if (id === entry) return join(root, "fixture.js"); },
      load(id) {
        if (id !== join(root, "fixture.js").replaceAll("\\", "/") && id !== join(root, "fixture.js")) return;
        return `
          import React from "react";
          import "./src/test-setup.ts";
          import i18n from "i18next";
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";
          import { FormationTemplatesCard } from "./src/components/SwarmSettings.tsx";
          import { FormationCapsule } from "./src/components/FormationCapsule.tsx";

          const templates = [
            { id: "relay", description: "", requiresHeterogeneousReview: false, usesMultipleWorktrees: false },
            { id: "pincer", description: "", requiresHeterogeneousReview: true, usesMultipleWorktrees: true },
            { id: "race", description: "", requiresHeterogeneousReview: true, usesMultipleWorktrees: true },
            { id: "cover", description: "", requiresHeterogeneousReview: true, usesMultipleWorktrees: false },
          ];
          const formationBlock = {
            type: "formation", formationId: "fmt_layout", template: "cover", title: "极长的编队标题用于验证中文与英文长字符串在狭窄容器下不会把卡片撑破格式溢出",
            status: "reviewing", goal: "A very long unbroken identifier segment supercalifragilisticexpialidociouswithoutanybreaks1234567890 to check wrapping",
            itemId: "itm_layout_1",
            members: [
              { memberId: "fmm_layout_1", botId: "bot_a", role: "implementer", step: 1, status: "running", targetChannelId: "ch_sess_layout_1", worktreeBranch: "formation-extremely-long-branch-name-without-spaces-abcdef123456", model: "gpt-6.3-astra", runtimeType: "codex-app", workspaceRoot: "D:/some/extremely/long/path/that/keeps/going/and/going/forever/workspace", summary: "Output summary with a very long unbroken token abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz" },
            ],
          };

          const container = document.querySelector("#app");
          const root = createRoot(container);
          const openedItems = [];
          const openedSessions = [];

          function measure(label) {
            const card = container.querySelector(".settings-card");
            const cards = [...container.querySelectorAll("*")];
            const cardRect = card.getBoundingClientRect();
            // Check no descendant extends past container right edge (allowing small scrollbar tolerance)
            const offenders = cards.filter(el => {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.right > cardRect.right + 2;
            }).map(el => String(el.className));
            return {
              label,
              settingsOverflow: cardRect.width > container.clientWidth + 1,
              offenders,
              hasCheckbox: Boolean(container.querySelector('input[type="checkbox"], input, select, textarea')),
            };
          }

          async function run() {
            const results = [];
            for (const locale of ["zh-CN", "en-US"]) {
              await i18n.changeLanguage(locale);
              for (const width of [320, 640]) {
                container.style.width = width + "px";
                flushSync(() => root.render(React.createElement(FormationTemplatesCard, { formations: templates })));
                results.push(measure(locale + "@" + width));

                flushSync(() => root.render(React.createElement(FormationCapsule, {
                  block: formationBlock, defaultExpanded: true,
                  onJumpToItem: id => openedItems.push(id),
                  onJumpToSession: ch => openedSessions.push(ch),
                })));
                // Toggle member details open
                flushSync(() => container.querySelector(".formation-detail-toggle").click());
                const card = container.querySelector(".formation-capsule");
                const cardRect = card.getBoundingClientRect();
                const offenders = [...card.querySelectorAll("*")].filter(el => {
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.right > cardRect.right + 2;
                }).map(el => String(el.className));
                results.push({ label: "capsule-" + locale + "@" + width, capsuleOverflow: cardRect.width > container.clientWidth + 1, offenders });
                // Click item button
                container.querySelector(".formation-capsule-item-btn")?.click();
                container.querySelector(".formation-session-jump")?.click();
              }
            }
            void fetch("/fixture-result", { method: "POST", body: JSON.stringify({ results, openedItems, openedSessions }) });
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
  const styles = await Promise.all(
    ["tokens.css", "styles.css", "settings-panels.css"].map(f => readFile(join(root, "src", f), "utf8"))
  );
  const html = '<!doctype html><meta charset=utf-8><link rel=stylesheet href=/style.css><div id=app style="width:320px;padding:8px"></div><script type=module src=/app.js></script>';

  let reportResult!: (v: string) => void;
  const reported = new Promise<string>(resolve => { reportResult = resolve; });
  const server = createServer((req, res) => {
    if (req.url === "/app.js") { res.setHeader("Content-Type", "text/javascript"); res.end(bundle.code); }
    else if (req.url === "/style.css") { res.setHeader("Content-Type", "text/css"); res.end(styles.join("\n")); }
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
    const profile = await mkdtemp(join(tmpdir(), "hao-fmt-settings-test-"));
    profiles.push(profile);
    const browser = spawn(chrome, [
      "--headless=new", "--disable-gpu", "--disable-features=Vulkan", "--disable-dev-shm-usage",
      "--disable-extensions", "--no-sandbox", "--no-first-run",
      `--user-data-dir=${profile}`, `http://127.0.0.1:${addr.port}/`,
    ], { stdio: "ignore" });
    const exited = once(browser, "exit");
    const raw = await Promise.race([
      reported,
      delay(launchTimeout + 15_000).then(() => { throw new Error("Formation settings browser fixture timed out"); }),
    ]);
    await closeBrowser(browser, exited, profile);
    const parsed = JSON.parse(raw) as {
      error?: string;
      results?: Array<{ label: string; hasCheckbox?: boolean; settingsOverflow?: boolean; capsuleOverflow?: boolean; offenders?: string[] }>;
      openedItems?: string[];
      openedSessions?: string[];
    };
    expect(parsed.error).toBeUndefined();
    expect(parsed.results).toHaveLength(8);
    for (const r of parsed.results!) {
      expect(r.settingsOverflow, r.label).toBeFalsy();
      expect(r.capsuleOverflow, r.label).toBeFalsy();
      expect(r.offenders, `${r.label} offenders`).toEqual([]);
      if ("hasCheckbox" in r) expect(r.hasCheckbox).toBe(false);
    }
    expect(parsed.openedItems).toHaveLength(4);
    expect(parsed.openedItems!.every(x => x === "itm_layout_1")).toBe(true);
    expect(parsed.openedSessions).toHaveLength(4);
  } finally {
    server.closeAllConnections();
    server.close();
    for (const p of profiles) {
      await rm(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    }
  }
}, 2 * launchTimeout + 30_000);
