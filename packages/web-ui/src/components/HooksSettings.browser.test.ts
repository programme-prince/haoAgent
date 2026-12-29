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

it("reviews hook details and refreshes the settings after accepting or rejecting proposals", async (context) => {
  if (!chrome) return context.skip("Chromium not found; set CHROME_BIN to run the hooks browser test.");
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:hooks-settings-fixture";
  const fixture = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import i18n from "i18next";
    import "./src/test-setup.ts";
    import { api } from "./src/api.ts";
    import { HooksSettings } from "./src/components/HooksSettings.tsx";
    const calls = [];
    let refreshes = 0;
    const hook = { id: "h1", event: "dispatch.before", command: "node", args: ["script.js"], timeoutMs: 30000, enabled: true, scope: "global", createdBy: "bot-main", createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-29T00:00:00.000Z", revision: 1, riskLevel: "low" };
    const offer = { id: "offer-h1", channelId: "c1", botId: "bot-main", kind: "hook_change", title: "Enable notifier", summary: "Run the completion notifier", payload: { action: "enable", scope: "global", rule: { event: "dispatch.before", command: "node", args: ["script with spaces.js"], timeoutMs: 1500 }, riskLevel: "medium" }, status: "pending", decisionNote: "", result: {}, createdAt: "2026-12-29T00:00:00.000Z", decidedAt: "" };
    const other = { ...offer, id: "offer-h2", title: "Delete notifier", payload: { ...offer.payload, action: "delete" } };
    const offers = [offer, other];
    api.listProjects = async () => ({ projects: [{ root: "/tmp/project" }] });
    api.listChannels = async () => ({ channels: [{ workspaceRoot: "/tmp/project" }] });
    api.listHooks = async () => { refreshes++; return { events: ["dispatch.before", "turn.completed", "subsession.completed", "worktree.created", "approval.requested", "board.card_moved"], rules: [{ ...hook, source: "global" }], hooks: [hook], trustedWorkspaces: [], workspaceTrusted: false }; };
    api.getHooksLog = async () => ({ entries: [{ at: "2026-12-29T00:01:00.000Z", event: "dispatch.before", command: "node", hookId: "h1", scope: "global", ok: false, exitCode: 17, error: "Exit code 17 ? probe offline" }] });
    api.getHooksAudit = async () => ({ entries: [{ id: "a1", hookId: "h1", action: "create", actor: "bot-main", at: "2026-12-29T00:00:00.000Z", scope: "global", revision: 1 }] });
    api.listOffers = async () => ({ offers: offers.filter((item) => item.status === "pending") });
    api.decideOffer = async (id, decision) => {
      calls.push([id, decision]);
      offers.find((item) => item.id === id).status = decision === "accept" ? "accepted" : "rejected";
    };
    api.reloadHooks = async () => ({ count: 1 });
    api.trustHookWorkspace = async () => ({ ok: true, trusted: true });
    function waitFor(check) {
      return new Promise((resolve) => {
        const observer = new MutationObserver(test);
        function test() {
          const result = check();
          if (result) { observer.disconnect(); resolve(result); }
        }
        observer.observe(document.querySelector("#app"), { childList: true, subtree: true, characterData: true });
        test();
      });
    }
    const cards = () => Array.from(document.querySelectorAll(".user-question-form"));
    (async () => {
      await i18n.changeLanguage("en-US");
      flushSync(() => createRoot(document.querySelector("#app")).render(React.createElement(HooksSettings, { onToast: () => {} })));
      await waitFor(() => cards().length === 2);
      const before = cards()[0].innerText;
      const cardDisplay = getComputedStyle(cards()[0]).display;
      const refreshBefore = refreshes;
      cards()[0].querySelector("button[type=submit]").click();
      await waitFor(() => cards().length === 1);
      cards()[0].querySelector("button[type=button]").click();
      await waitFor(() => cards().length === 0);
      const after = document.body.innerText;
      await i18n.changeLanguage("zh-CN");
      await waitFor(() => document.body.innerText.includes("派活前（拦截）"));
      document.querySelector("pre").textContent = JSON.stringify({ before, after, zh: document.body.innerText, cardDisplay, calls, refreshes: refreshes - refreshBefore });
    })().catch((error) => { document.querySelector("pre").textContent = JSON.stringify({ error: String(error) }); });
  `;
  const output = await build({
    root, configFile: false, logLevel: "silent",
    plugins: [{ name: "hooks-fixture", resolveId(id) { return id === entry ? join(root, "hooks-fixture.js") : undefined; }, load(id) { return id.replaceAll("\\\\", "/") === join(root, "hooks-fixture.js").replaceAll("\\\\", "/") ? fixture : undefined; } }],
    build: { write: false, rollupOptions: { input: entry } },
  });
  if (Array.isArray(output) || !("output" in output)) throw new Error("Expected browser bundle");
  const bundle = output.output.find((chunk) => chunk.type === "chunk" && chunk.isEntry);
  if (!bundle || bundle.type !== "chunk") throw new Error("Missing browser bundle");
  const styles = await Promise.all(["tokens.css", "settings-panels.css", "styles.css", "components/hooks-settings.css"].map((file) => readFile(join(root, "src", file), "utf8")));
  const server = createServer((req, res) => {
    if (req.url === "/app.js") { res.setHeader("Content-Type", "text/javascript"); res.end(bundle.code); }
    else if (req.url === "/style.css") { res.setHeader("Content-Type", "text/css"); res.end(styles.join("\n")); }
    else res.end('<!doctype html><meta charset=utf-8><link rel="stylesheet" href="/style.css"><div id="app"></div><pre></pre><script type="module" src="/app.js"></script>');
  });
  const profile = await mkdtemp(join(tmpdir(), "hao-hooks-browser-"));
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing browser port");
    const args = ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-dev-shm-usage", "--no-sandbox", `--user-data-dir=${profile}`, "--virtual-time-budget=3000", "--dump-dom", `http://127.0.0.1:${address.port}`];
    const { stdout } = await promisify(execFile)(chrome, args, { encoding: "utf8", timeout: 25_000, maxBuffer: 4_000_000, windowsHide: true });
    const raw = stdout.match(/<pre>([^<]+)<\/pre>/)?.[1];
    if (!raw) throw new Error("Missing fixture result");
    const result = JSON.parse(raw);
    expect(result.error).toBeUndefined();
    expect(result.cardDisplay).toBe("flex");
    expect(result.before).toContain("script with spaces.js");
    expect(result.before).toContain("Medium risk");
    expect(result.before).toContain("1.5");
    expect(result.after).toContain("No pending hook suggestions");
    expect(result.after).toContain("Created by bot-main");
    expect(result.after).toContain("Before dispatch (blocking)");
    expect(result.after).toContain("Last result: Failed");
    expect(result.after).toContain("probe offline");
    expect(result.zh).toContain("派活前（拦截）");
    expect(result.after).toContain("Actor: bot-main");
    expect(result.refreshes).toBeGreaterThanOrEqual(2);
    expect(result.calls).toEqual([["offer-h1", "accept"], ["offer-h2", "reject"]]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true });
  }
}, 35_000);
