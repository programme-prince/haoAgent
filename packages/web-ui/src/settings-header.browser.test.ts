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
 * The settings header must read as a breadcrumb with a compact close button:
 * no subtitle repeating the sidebar, and the two ends pushed apart.
 */
it("renders the settings header as a breadcrumb with a compact close control", async context => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the settings header test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../", import.meta.url));
  const entry = "virtual:settings-header-fixture";
  const output = await build({
    root, configFile: false, logLevel: "silent",
    plugins: [{
      name: "settings-header-fixture",
      resolveId(id) { if (id === entry) return join(root, "fixture.js"); },
      load(id) {
        if (id !== join(root, "fixture.js").replaceAll("\\", "/") && id !== join(root, "fixture.js")) return;
        return `
          import React from "react";
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";
          import { initI18n } from "./src/i18n/index.js";
          import { SettingsPage } from "./src/components/SettingsPage.tsx";

          initI18n();

          const h = React.createElement;
          const noop = () => {};
          const page = h(SettingsPage, {
            activeTab: "appearance",
            onTabChange: noop,
            onClose: noop,
            systemInfo: null,
            runtimes: [],
            mcpServers: [],
            remoteHosts: [],
            onRemoteHostsChange: async () => {},
            remoteReady: false,
            onRemoteRetry: noop,
            bots: [],
            channels: [],
            milestones: null,
            onRefresh: async () => {},
            onOpenCreateBot: noop,
          });
          flushSync(() => createRoot(document.querySelector("#app")).render(page));

          const bar = document.querySelector(".settings-topbar");
          const barStyle = getComputedStyle(bar);
          const crumb = document.querySelector(".settings-breadcrumb");
          const close = bar.querySelector(".icon-btn");
          const back = bar.querySelector(".settings-breadcrumb-back");
          const crumbRect = crumb.getBoundingClientRect();
          const closeRect = close.getBoundingClientRect();
          const barRect = bar.getBoundingClientRect();

          document.querySelector("body > pre").textContent = JSON.stringify({
            justify: barStyle.justifyContent,
            // Left edge of the close button must sit well right of the breadcrumb.
            horizontalGap: Math.round(closeRect.left - crumbRect.right),
            crumbs: Array.from(crumb.querySelectorAll(".settings-breadcrumb-back span, .settings-breadcrumb-current, .settings-breadcrumb-tab"))
              .map(el => el.textContent),
            backLabel: back.textContent.trim(),
            closeLabel: close.getAttribute("aria-label"),
            closeSize: [Math.round(closeRect.width), Math.round(closeRect.height)],
            // No subtitle node remains in the header.
            hasSubtitle: Boolean(bar.querySelector(".settings-topbar-sub")),
            hostsCount: Array.from(document.querySelectorAll(".settings-nav-item"))
              .find(el => el.textContent.includes("远程主机"))?.querySelector(".settings-nav-badge")?.textContent,
            barHeight: Math.round(barRect.height),
            // The close button stays inside the bar.
            closeInsideBar: closeRect.right <= barRect.right && closeRect.left >= barRect.left,
          });
        `;
      },
    }],
    build: { write: false, rollupOptions: { input: entry } },
  });
  if (Array.isArray(output) || !("output" in output)) throw new Error("Expected a single browser bundle");
  // An explicit predicate keeps the chunk narrowing that TS infers from `type === "chunk"` alone.
  const bundle = output.output.find((chunk): chunk is Extract<typeof chunk, { type: "chunk" }> =>
    chunk.type === "chunk" && chunk.isEntry);
  if (!bundle) throw new Error("Missing browser bundle");
  const styles = await Promise.all(["tokens.css", "styles.css"].map(file => readFile(join(root, "src", file), "utf8")));
  const html = '<!doctype html><meta charset=utf-8><link rel=stylesheet href=/style.css><div id=app style="width:1200px;height:700px;display:flex"></div><pre></pre><script type=module src=/app.js></script>';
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
      const profile = await mkdtemp(join(tmpdir(), "hao-settings-header-"));
      profiles.push(profile);
      const args = ["--headless=new", "--disable-gpu", "--disable-features=Vulkan", "--disable-dev-shm-usage",
        "--no-first-run", "--disable-background-networking", "--user-data-dir=" + profile, "--virtual-time-budget=4000"];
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
    expect(result, `No settings header result on port ${address.port}: ${stdout.match(/<title>([^<]*)<\/title>/)?.[1] ?? "no title"}`).toBeTruthy();

    // Two ends pushed apart.
    expect(result.justify).toBe("space-between");
    expect(result.horizontalGap).toBeGreaterThan(200);

    // Breadcrumb content: back label, 设置, and the active tab name.
    expect(result.backLabel).toBe("返回应用");
    expect(result.crumbs).toEqual(["返回应用", "设置", "外观"]);

    // The old subtitle that merely repeated the sidebar is gone.
    expect(result.hasSubtitle).toBe(false);
    expect(result.hostsCount).toBe("0");

    // Close control is a compact square icon button, not a wide labelled button.
    expect(result.closeLabel).toBe("关闭设置");
    expect(result.closeSize).toEqual([26, 26]);
    expect(result.closeInsideBar).toBe(true);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.all(profiles.filter(p => !crashedProfiles.has(p)).map(p => rm(p, { recursive: true, force: true })));
    await Promise.all([...crashedProfiles].map(p => rm(p, { recursive: true, force: true }).catch(() => {})));
  }
}, 120_000);
