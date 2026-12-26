import { execFile, type ExecFileException } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { FormSelect } from "./InspectorSelect.js";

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

function renderFilterGroup(id: string, width: number, botLabel: string, modelLabel: string): string {
  const markup = renderToStaticMarkup(
    createElement(
      "div",
      { id, style: { width: `${width}px` } },
      createElement(
        "div",
        { className: "usage-panel" },
        createElement(
          "div",
          { className: "usage-details-head" },
          createElement(
            "div",
            { className: "usage-details-title" },
            createElement("strong", null, "Usage"),
          ),
          createElement(
            "div",
            { className: "usage-details-actions" },
            createElement(
              "div",
              { className: "usage-filter-controls" },
              createElement(FormSelect, {
                size: "sm",
                align: "right",
                className: "usage-filter-select",
                ariaLabel: "Filter by Bot",
                value: "",
                options: [{ value: "", label: botLabel }],
                onChange: () => {},
              }),
              createElement(FormSelect, {
                size: "sm",
                align: "right",
                className: "usage-filter-select usage-filter-select-model",
                ariaLabel: "Filter by model",
                value: "",
                options: [{ value: "", label: modelLabel }],
                onChange: () => {},
              }),
            ),
          ),
        ),
      ),
    ),
  );
  return markup;
}

it("keeps usage filter selects side by side even when usage.css loads before styles.css", async context => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the usage filter layout test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  // Intentionally load usage.css BEFORE styles.css to match the production bundle order.
  const styles = await Promise.all(
    ["tokens.css", "components/usage.css", "styles.css"].map(file => readFile(join(root, "src", file), "utf8")),
  );
  const standalone = renderToStaticMarkup(
    createElement(
      "div",
      { id: "standalone", style: { width: "320px" } },
      createElement(FormSelect, {
        value: "",
        options: [{ value: "", label: "Default" }],
        onChange: () => {},
      }),
    ),
  );
  const fixtures = [
    renderFilterGroup("zh-desktop", 900, "全部 Bot", "全部模型"),
    renderFilterGroup(
      "en-long",
      900,
      "All Bots and Collaborators in Workspace",
      "claude-sonnet-4-5-20250929-extended-thinking",
    ),
    renderFilterGroup("narrow", 250, "All Bots", "All models"),
    renderFilterGroup("ultra-narrow", 110, "All Bots", "All models"),
    standalone,
  ].join("\n");
  const measureScript = `
    function measureGroup(id) {
      const host = document.getElementById(id);
      const controls = host.querySelector(".usage-filter-controls");
      const [bot, model] = host.querySelectorAll(".usage-filter-select");
      const modelText = model.querySelector(".ui-form-select-text");
      const hostRect = host.getBoundingClientRect();
      const controlsRect = controls.getBoundingClientRect();
      const botRect = bot.getBoundingClientRect();
      const modelRect = model.getBoundingClientRect();
      return {
        hostRight: hostRect.right,
        controlsRight: controlsRect.right,
        bot: { top: botRect.top, bottom: botRect.bottom, left: botRect.left, right: botRect.right, width: botRect.width },
        model: { top: modelRect.top, bottom: modelRect.bottom, left: modelRect.left, right: modelRect.right, width: modelRect.width },
        modelTruncated: modelText.scrollWidth > modelText.clientWidth,
      };
    }
    const standaloneBtn = document.querySelector("#standalone .ui-form-select");
    document.querySelector("body > pre").textContent = JSON.stringify({
      zhDesktop: measureGroup("zh-desktop"),
      enLong: measureGroup("en-long"),
      narrow: measureGroup("narrow"),
      ultraNarrow: measureGroup("ultra-narrow"),
      standaloneWidth: standaloneBtn.getBoundingClientRect().width,
    });
  `;
  const html = `<!doctype html><meta charset=utf-8><link rel=stylesheet href=/style.css><body>${fixtures}<pre></pre><script>${measureScript}</script></body>`;
  const server = createServer((req, res) => {
    if (req.url === "/style.css") {
      res.setHeader("Content-Type", "text/css");
      res.end(styles.join("\n"));
    } else {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(html);
    }
  });
  const profiles: string[] = [];
  const crashedProfiles = new Set<string>();
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing browser fixture port");
    let stdout = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      const profile = await mkdtemp(join(tmpdir(), "hao-usage-filter-"));
      profiles.push(profile);
      const args = [
        "--headless=new", "--disable-gpu", "--disable-features=Vulkan", "--disable-dev-shm-usage",
        "--no-first-run", "--disable-background-networking", "--user-data-dir=" + profile, "--virtual-time-budget=5000",
        "--window-size=1200,900",
      ];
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
    expect(result).toBeTruthy();

    // Desktop Chinese labels: side by side within configured min/max widths.
    const diag = JSON.stringify(result);
    expect(Math.abs(result.zhDesktop.bot.top - result.zhDesktop.model.top), diag).toBeLessThanOrEqual(1);
    expect(result.zhDesktop.model.left, diag).toBeGreaterThanOrEqual(result.zhDesktop.bot.right - 0.5);
    expect(result.zhDesktop.bot.width, diag).toBeGreaterThanOrEqual(117.5);
    expect(result.zhDesktop.bot.width, diag).toBeLessThanOrEqual(180.5);
    expect(result.zhDesktop.model.width, diag).toBeGreaterThanOrEqual(139.5);
    expect(result.zhDesktop.model.width, diag).toBeLessThanOrEqual(240.5);

    // Long English / model labels: still side by side, capped and truncated.
    expect(Math.abs(result.enLong.bot.top - result.enLong.model.top), diag).toBeLessThanOrEqual(1);
    expect(result.enLong.bot.width, diag).toBeLessThanOrEqual(180.5);
    expect(result.enLong.model.width, diag).toBeLessThanOrEqual(240.5);
    expect(result.enLong.modelTruncated, diag).toBe(true);

    // Narrow container: wraps to separate rows without overflowing.
    expect(result.narrow.model.top, diag).toBeGreaterThanOrEqual(result.narrow.bot.bottom - 1);
    expect(result.narrow.bot.right, diag).toBeLessThanOrEqual(result.narrow.hostRight + 1);
    expect(result.narrow.model.right, diag).toBeLessThanOrEqual(result.narrow.hostRight + 1);

    // Ultra-narrow container: clamps down to container width without overflowing.
    expect(result.ultraNarrow.bot.width, diag).toBeLessThanOrEqual(111);
    expect(result.ultraNarrow.model.width, diag).toBeLessThanOrEqual(111);
    expect(result.ultraNarrow.bot.right, diag).toBeLessThanOrEqual(result.ultraNarrow.hostRight + 1);
    expect(result.ultraNarrow.model.right, diag).toBeLessThanOrEqual(result.ultraNarrow.hostRight + 1);

    // Other FormSelect instances keep default width: 100%.
    expect(Math.abs(result.standaloneWidth - 320), diag).toBeLessThanOrEqual(1);
  } finally {
    server.close();
    for (const profile of profiles) {
      try {
        await rm(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch (err) {
        if (!crashedProfiles.has(profile)) throw err;
      }
    }
  }
}, 40_000);
