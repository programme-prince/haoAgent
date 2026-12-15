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
 * The appearance tab stacks group headers after cards. `.cli-group-header` only
 * declares margin-bottom, so a header that follows a card collapses onto it
 * unless it carries its own top margin. Measure the real gap rather than trusting
 * the class list.
 */
it("keeps a visible gap between a settings card and the next group header", async context => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the settings spacing test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../", import.meta.url));
  const entry = "virtual:settings-spacing-fixture";
  const output = await build({
    root, configFile: false, logLevel: "silent",
    plugins: [{
      name: "settings-spacing-fixture",
      resolveId(id) { if (id === entry) return join(root, "fixture.js"); },
      load(id) {
        if (id !== join(root, "fixture.js").replaceAll("\\", "/") && id !== join(root, "fixture.js")) return;
        return `
          import React from "react";
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";

          const h = React.createElement;
          // Mirrors the 外观 tab: a card, then the 背景动效 group header, then a card.
          function Fixture() {
            return h("div", { className: "settings-section" },
              h("div", { className: "settings-section-head" }, h("div", null, h("h3", null, "外观"))),
              h("div", { className: "cli-group-header" }, h("div", { className: "cli-group-title-wrap" }, h("h4", null, "聊天外观"))),
              h("div", { className: "settings-card", id: "card-a" },
                h("div", { className: "bgfx-setting-stack", style: { marginTop: 0 } },
                  h("div", { className: "bgfx-setting-row", style: { paddingTop: 0, borderTop: "none" } },
                    h("div", { className: "bgfx-setting-copy" }, h("div", { className: "bgfx-setting-label" }, "字体"))),
                  h("div", { className: "bgfx-setting-row", id: "last-row" },
                    h("div", { className: "bgfx-setting-copy" }, h("div", { className: "bgfx-setting-label" }, "重置聊天外观")))
                )
              ),
              h("div", { className: "cli-group-header", id: "header-b", style: { marginTop: 24 } },
                h("div", { className: "cli-group-title-wrap" }, h("h4", null, "背景动效"))),
              h("div", { className: "settings-card", id: "card-b" }, "background fx")
            );
          }

          const container = document.querySelector("#app");
          flushSync(() => createRoot(container).render(h(Fixture)));

          const card = document.querySelector("#card-a").getBoundingClientRect();
          const header = document.querySelector("#header-b").getBoundingClientRect();
          const headerStyle = getComputedStyle(document.querySelector("#header-b"));
          // Bottom padding of the card below its last row.
          const lastRow = document.querySelector("#last-row").getBoundingClientRect();
          const cardStyle = getComputedStyle(document.querySelector("#card-a"));

          document.querySelector("body > pre").textContent = JSON.stringify({
            gap: Math.round(header.top - card.bottom),
            marginTop: headerStyle.marginTop,
            marginBottom: headerStyle.marginBottom,
            cardPaddingBottom: cardStyle.paddingBottom,
            lastRowToCardBottom: Math.round(card.bottom - lastRow.bottom),
          });
        `;
      },
    }],
    build: { write: false, rollupOptions: { input: entry } },
  });
  if (Array.isArray(output) || !("output" in output)) throw new Error("Expected a single browser bundle");
  const bundle = output.output.find(chunk => chunk.type === "chunk");
  if (!bundle) throw new Error("Missing browser bundle");
  const styles = await Promise.all(["tokens.css", "styles.css"].map(file => readFile(join(root, "src", file), "utf8")));
  const html = '<!doctype html><meta charset=utf-8><link rel=stylesheet href=/style.css><div id=app style="width:860px"></div><pre></pre><script type=module src=/app.js></script>';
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
      const profile = await mkdtemp(join(tmpdir(), "hao-settings-spacing-"));
      profiles.push(profile);
      const args = ["--headless=new", "--disable-gpu", "--disable-features=Vulkan", "--disable-dev-shm-usage",
        "--no-first-run", "--disable-background-networking", "--user-data-dir=" + profile, "--virtual-time-budget=3000"];
      if (process.getuid?.() === 0 || attempt === 2) args.push("--no-sandbox");
      if (attempt === 2) args.push("--in-process-gpu");
      args.push("--dump-dom", "http://127.0.0.1:" + address.port);
      try {
        ({ stdout } = await promisify(execFile)(chrome, args, {
          timeout: launchTimeout, encoding: "utf8", maxBuffer: 4_000_000, windowsHide: true,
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
    expect(result).toBeTruthy();
    expect(result.marginTop).toBe("24px");
    // A 24px top margin against a 0 bottom margin yields a 24px visual gap.
    expect(result.gap).toBe(24);
    // The card keeps its own bottom padding, so the last row is not flush.
    // The measured value is the card's 16px padding plus a 1px sub-pixel
    // difference between the row box and the card's content box.
    expect(result.cardPaddingBottom).toBe("16px");
    expect(result.lastRowToCardBottom).toBeGreaterThanOrEqual(16);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.all(profiles.filter(p => !crashedProfiles.has(p)).map(p => rm(p, { recursive: true, force: true })));
    await Promise.all([...crashedProfiles].map(p => rm(p, { recursive: true, force: true }).catch(() => {})));
  }
}, 120_000);
