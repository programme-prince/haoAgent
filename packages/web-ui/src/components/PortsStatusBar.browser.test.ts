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

it("opens the ports popover above the statusbar, groups workspaces, collapses external ports, and closes on Escape", async (context) => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the ports status bar browser test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:ports-status-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [{
      name: "ports-status-fixture",
      resolveId(id) {
        if (id === entry) return join(root, "ports-fixture.js");
      },
      load(id) {
        if (id !== join(root, "ports-fixture.js").replaceAll("\\", "/") && id !== join(root, "ports-fixture.js")) return;
        return `
          import React from "react";
          import "./src/test-setup.ts";
          import { createRoot } from "react-dom/client";
          import { PortsStatusBar } from "./src/components/PortsStatusBar.tsx";

          const data = {
            scannedAt: "2027-01-01T00:00:00.000Z",
            counts: { workspace: 3, external: 2 },
            ports: [
              { port: 18790, pid: 100, processName: "electron.exe", address: "127.0.0.1", family: "ipv4", workspaceId: "p1", workspacePath: "D:/haoAgent", workspaceName: "haoAgent", external: false },
              { port: 45735, pid: 100, processName: "electron.exe", address: "127.0.0.1", family: "ipv4", workspaceId: "p1", workspacePath: "D:/haoAgent", workspaceName: "haoAgent", external: false },
              { port: 29197, pid: 200, processName: "agy.exe", address: "127.0.0.1", family: "ipv4", workspaceId: "w1", workspacePath: "D:/haoAgent/.haoagent/worktrees/wt-1", workspaceName: "wt-1", external: false },
              { port: 135, pid: 1768, processName: "svchost.exe", address: "0.0.0.0", family: "ipv4", external: true },
              { port: 139, pid: 4, processName: "System", address: "0.0.0.0", family: "ipv4", external: true },
            ],
          };

          const opened = [];
          const toasts = [];
          let fetchCalls = 0;
          const fetchPorts = async (force) => {
            fetchCalls += 1;
            return data;
          };

          const host = document.createElement("div");
          host.style.cssText = "position:fixed;left:0;right:0;bottom:0;height:26px;display:flex;justify-content:flex-end;align-items:center;padding:0 12px;";
          document.body.appendChild(host);

          createRoot(host).render(
            React.createElement(PortsStatusBar, {
              initialData: data,
              fetchPorts,
              onOpenUrl: (url) => opened.push(url),
              onToast: (msg) => toasts.push(msg),
            })
          );

          const waitFor = async (check, label, timeoutMs = 4000) => {
            const start = Date.now();
            while (Date.now() - start < timeoutMs) {
              if (check()) return;
              await new Promise((r) => setTimeout(r, 20));
            }
            throw new Error("Timed out waiting for: " + label);
          };

          async function run() {
            await waitFor(() => document.querySelector("[data-ports-trigger]"), "trigger");
            const trigger = document.querySelector("[data-ports-trigger]");
            const triggerText = trigger.textContent.trim();

            trigger.click();
            await waitFor(() => document.querySelector(".ports-popover"), "popover open");
            const pop = document.querySelector(".ports-popover");
            const popRect = pop.getBoundingClientRect();
            const triggerRect = trigger.getBoundingClientRect();

            const groups = Array.from(pop.querySelectorAll("[data-workspace-group]")).map((el) => el.getAttribute("data-workspace-group"));
            const externalToggle = pop.querySelector(".ports-external-toggle");
            const externalExpandedBefore = externalToggle.getAttribute("aria-expanded");
            const externalRowsBefore = pop.querySelectorAll(".ports-row.is-external").length;

            externalToggle.click();
            await waitFor(() => pop.querySelectorAll(".ports-row.is-external").length === 2, "external rows expanded");
            const externalExpandedAfter = externalToggle.getAttribute("aria-expanded");

            const openBtn = pop.querySelector('.ports-row[data-port="18790"] button[aria-label="在浏览器中打开"]');
            openBtn.click();
            await waitFor(() => !document.querySelector(".ports-popover"), "popover closed after open");

            trigger.click();
            await waitFor(() => document.querySelector(".ports-popover"), "popover reopened");

            // Escape inside an open modal must NOT close the ports popover.
            const modal = document.createElement("div");
            modal.setAttribute("aria-modal", "true");
            const modalInput = document.createElement("input");
            modal.appendChild(modalInput);
            document.body.appendChild(modal);
            modalInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            const stayedOpenDuringModal = Boolean(document.querySelector(".ports-popover"));
            modal.remove();

            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            await waitFor(() => !document.querySelector(".ports-popover"), "popover closed on Escape");
            const focusedBack = document.activeElement === trigger;

            const report = {
              triggerText,
              groups,
              externalExpandedBefore,
              externalRowsBefore,
              externalExpandedAfter,
              aboveTrigger: popRect.bottom <= triggerRect.top + 1,
              insideViewport: popRect.left >= 0 && popRect.right <= document.documentElement.clientWidth + 1 && popRect.top >= 0,
              opened,
              stayedOpenDuringModal,
              focusedBack,
              fetchCalls,
            };
            const pre = document.createElement("pre");
            pre.textContent = JSON.stringify(report);
            document.body.appendChild(pre);
          }

          run().catch((err) => {
            const pre = document.createElement("pre");
            pre.textContent = JSON.stringify({ error: String(err) });
            document.body.appendChild(pre);
          });
        `;
      },
    }],
    build: {
      write: false,
      target: "es2022",
      rollupOptions: { input: entry },
    },
  });

  const bundle = Array.isArray(output) ? output[0] : output;
  const jsAsset = "output" in bundle ? bundle.output.find((item) => item.type === "chunk") : undefined;
  const cssAssets = "output" in bundle ? bundle.output.filter((item) => item.type === "asset" && item.fileName.endsWith(".css")) : [];
  if (!jsAsset) throw new Error("Fixture bundle missing JS chunk");

  const tokensCss = await readFile(join(root, "src/tokens.css"), "utf8");
  const extraCss = cssAssets.map((asset) => String("source" in asset ? asset.source : "")).join("\n");
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${tokensCss}\n${extraCss}</style></head><body><script type="module" src="/fixture.js"></script></body></html>`;

  const server = createServer((req, res) => {
    if (req.url === "/fixture.js") {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      res.end(jsAsset.code);
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });

  const profiles: string[] = [];
  const crashedProfiles = new Set<string>();
  const exec = promisify(execFile);

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Failed to bind fixture server");
    const url = `http://127.0.0.1:${address.port}/`;

    let lastError = "";
    let parsed: Record<string, unknown> | null = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const profile = await mkdtemp(join(tmpdir(), "haoagent-ports-browser-"));
      profiles.push(profile);
      try {
        const { stdout } = await exec(
          chrome,
          [
            "--headless=new",
            "--disable-gpu",
            "--no-sandbox",
            "--disable-dev-shm-usage",
            "--window-size=900,640",
            `--user-data-dir=${profile}`,
            "--dump-dom",
            "--virtual-time-budget=12000",
            url,
          ],
          { timeout: launchTimeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true }
        );
        const match = stdout.match(resultElement);
        if (!match) {
          lastError = `Attempt ${attempt}: missing <pre> report`;
          continue;
        }
        const htmlEntities: Record<string, string> = {
          "&quot;": "\"",
          "&lt;": "<",
          "&gt;": ">",
          "&amp;": "&",
        };
        const decoded = match[1].replace(/&(?:quot|lt|gt|amp);/g, (entity) => htmlEntities[entity] ?? entity);
        parsed = JSON.parse(decoded) as Record<string, unknown>;
        break;
      } catch (err) {
        const e = err as ExecFileException & { stderr?: string };
        lastError = `Attempt ${attempt}: ${e.message} ${e.stderr ?? ""}`;
        if (startupCrash.test(e.stderr ?? "")) {
          crashedProfiles.add(profile);
        }
      }
    }

    if (!parsed) throw new Error(`PortsStatusBar browser test failed: ${lastError}`);
    expect(parsed.error).toBeUndefined();
    expect(parsed.triggerText).toBe("3");
    expect(parsed.groups).toEqual(["haoAgent", "wt-1"]);
    expect(parsed.externalExpandedBefore).toBe("false");
    expect(parsed.externalRowsBefore).toBe(0);
    expect(parsed.externalExpandedAfter).toBe("true");
    expect(parsed.aboveTrigger).toBe(true);
    expect(parsed.insideViewport).toBe(true);
    expect(parsed.opened).toEqual(["http://127.0.0.1:18790"]);
    expect(parsed.stayedOpenDuringModal).toBe(true);
    expect(parsed.focusedBack).toBe(true);
    expect(Number(parsed.fetchCalls)).toBeGreaterThanOrEqual(2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await Promise.all(profiles.filter((p) => !crashedProfiles.has(p)).map((p) => rm(p, { recursive: true, force: true })));
    await Promise.all([...crashedProfiles].map((p) => rm(p, { recursive: true, force: true }).catch(() => {})));
  }
}, 120_000);
