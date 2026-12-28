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

it("renders managed hooks, pending offers, audit entries, and accepts a proposal", async (context) => {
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
    const hook = { id: "h1", event: "turn.completed", command: "node", args: ["script.js"], timeoutMs: 30000, enabled: true, scope: "global", createdBy: "bot-main", createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-29T00:00:00.000Z", revision: 1, riskLevel: "low" };
    const offer = { id: "offer-h1", channelId: "c1", botId: "bot-main", kind: "hook_change", title: "Create hook", summary: "Inject the completion notifier", payload: { action: "create", scope: "global", rule: { event: "turn.completed", command: "node", args: ["script.js"] }, riskLevel: "low" }, status: "pending", decisionNote: "", result: {}, createdAt: "2026-12-29T00:00:00.000Z", decidedAt: "" };
    api.listProjects = async () => ({ projects: [{ root: "/tmp/project" }] });
    api.listChannels = async () => ({ channels: [{ workspaceRoot: "/tmp/project" }] });
    api.listHooks = async () => ({ events: ["turn.completed", "subsession.completed", "worktree.created", "approval.requested", "board.card_moved"], rules: [{ ...hook, source: "global" }], hooks: [hook], trustedWorkspaces: [], workspaceTrusted: false });
    api.getHooksLog = async () => ({ entries: [{ at: "2026-12-29T00:01:00.000Z", event: "turn.completed", command: "node", commandArgs: ["script.js"], ok: true, exitCode: 0 }] });
    api.getHooksAudit = async () => ({ entries: [{ id: "a1", hookId: "h1", action: "create", actor: "bot-main", at: "2026-12-29T00:00:00.000Z", scope: "global", revision: 1 }] });
    api.listOffers = async () => ({ offers: [offer] });
    api.decideOffer = async (...args) => { calls.push(args); offer.status = args[1] === "accept" ? "accepted" : "rejected"; };
    api.reloadHooks = async () => ({ count: 1 });
    api.trustHookWorkspace = async () => ({ ok: true, trusted: true });
    (async () => {
      await i18n.changeLanguage("en-US");
      flushSync(() => createRoot(document.querySelector("#app")).render(React.createElement(HooksSettings, { onToast: (message) => { document.querySelector("pre").textContent += message; } })));
      await new Promise((resolve) => setTimeout(resolve, 150));
      Array.from(document.querySelectorAll("button")).find((button) => button.textContent?.includes("Accept"))?.click();
      await new Promise((resolve) => setTimeout(resolve, 50));
      document.querySelector("pre").textContent = JSON.stringify({ text: document.body.innerText, calls });
    })();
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
    else res.end('<!doctype html><meta charset=utf-8><div id="app"></div><pre></pre><script type="module" src="/app.js"></script>');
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
    expect(result.text).toContain("Pending hook suggestions");
    expect(result.text).toContain("Effective hooks");
    expect(result.text).toContain("Hook audit");
    expect(result.calls[0][0]).toBe("offer-h1");
    expect(result.calls[0][1]).toBe("accept");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true });
  }
});
