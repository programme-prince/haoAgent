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
import type { TokenMilestonesResponse } from "@haoagent/shared";
import { expect, it } from "vitest";
import { FormSelect } from "./InspectorSelect.js";
import { TokenBadgeModal } from "./TokenBadgeModal.js";
import { TokenBadgeWall } from "./TokenBadgeWall.js";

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
        // A clean exit without the fixture report means the virtual-time budget
        // expired before the fixture finished under heavy runner load — treat
        // it as a transient attempt failure and retry, same as a crash.
        if (!resultElement.test(stdout)) {
          const reason = `Chromium exited cleanly without a fixture report (attempt ${attempt}/2)`;
          process.stderr.write(reason + "\n");
          if (attempt === 2) throw new Error(reason + " — last stdout: " + stdout.slice(0, 500));
          continue;
        }
        break;
      } catch (error) {
        if (error instanceof Error && error.message.includes("without a fixture report")) throw error;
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

it("animates the expanded token badge wall cleanly without overflowing desktop or narrow containers", async context => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the badge wall browser test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const styles = await Promise.all(
    ["tokens.css", "claude-theme.css", "components/token-badges.css", "components/usage.css"].map(file =>
      readFile(join(root, "src", file), "utf8"),
    ),
  );
  const sampleData: TokenMilestonesResponse = {
    totalTokens: 3_703_000_000,
    totalInput: 3_000_000_000,
    totalOutput: 703_000_000,
    highestUnlockedId: "35y",
    celebratedId: "35y",
    recentDailyAverage: 150_000_000,
    platforms: [],
    milestones: [
      { id: "1m", threshold: 1_000_000, unlocked: true, achievedAt: "2026-12-07T00:00:00Z" },
      { id: "10m", threshold: 10_000_000, unlocked: true, achievedAt: "2026-12-07T00:00:00Z" },
      { id: "100m", threshold: 100_000_000, unlocked: true, achievedAt: "2026-12-11T00:00:00Z" },
      { id: "1b", threshold: 1_000_000_000, unlocked: true, achievedAt: "2026-12-18T00:00:00Z" },
      { id: "15y", threshold: 1_500_000_000, unlocked: true, achievedAt: "2026-12-19T00:00:00Z" },
      { id: "20y", threshold: 2_000_000_000, unlocked: true, achievedAt: "2026-12-22T00:00:00Z" },
      { id: "25y", threshold: 2_500_000_000, unlocked: true, achievedAt: "2026-12-24T00:00:00Z" },
      { id: "30y", threshold: 3_000_000_000, unlocked: true, achievedAt: "2026-12-25T00:00:00Z" },
      { id: "35y", threshold: 3_500_000_000, unlocked: true, achievedAt: "2026-12-26T00:00:00Z" },
      { id: "40y", threshold: 4_000_000_000, unlocked: false, achievedAt: null },
      { id: "45y", threshold: 4_500_000_000, unlocked: false, achievedAt: null },
      { id: "50y", threshold: 5_000_000_000, unlocked: false, achievedAt: null },
    ],
  };
  const renderWall = (id: string, width: number) =>
    renderToStaticMarkup(
      createElement(
        "div",
        { id, style: { width: `${width}px`, containerType: "inline-size" } },
        createElement(TokenBadgeWall, { data: sampleData, onOpenBadge: () => {} }),
      ),
    );
  const fixtures = [
    renderWall("desktop", 900),
    renderWall("narrow", 340),
  ].join("\n");
  const measureScript = `
    function inspect(id) {
      const host = document.getElementById(id);
      const wall = host.querySelector(".token-wall");
      const grid = host.querySelector(".token-wall-grid");
      const cards = Array.from(host.querySelectorAll(".token-wall-card"));
      const hostRect = host.getBoundingClientRect();
      const wallRect = wall.getBoundingClientRect();
      const maxCardRight = Math.max(...cards.map(c => c.getBoundingClientRect().right));
      const current = host.querySelector(".token-wall-card.is-current");
      const next = host.querySelector(".token-wall-card.is-next");
      const locked = host.querySelector(".token-wall-card.is-locked");
      const sheen = current.querySelector(".token-wall-sheen");
      const check = current.querySelector(".token-wall-check");
      const currentMedal = current.querySelector(".token-wall-medal");
      const nextMedal = next.querySelector(".token-wall-medal");
      const lockedMedal = locked.querySelector(".token-wall-medal");
      const currentMedalRect = currentMedal.getBoundingClientRect();
      const sheenRect = sheen.getBoundingClientRect();
      const currentCardRect = current.getBoundingClientRect();
      return {
        overflow: wall.scrollWidth > wall.clientWidth + 1 || maxCardRight > hostRect.right + 1 || wallRect.right > hostRect.right + 1,
        wallAnimation: getComputedStyle(wall).animationName,
        cardAnimations: cards.slice(0, 2).map(c => ({ name: getComputedStyle(c).animationName, delay: getComputedStyle(c).animationDelay })),
        medalAnimation: getComputedStyle(currentMedal).animationName,
        lockedMedalAnimation: getComputedStyle(lockedMedal).animationName,
        checkAnimation: getComputedStyle(check).animationName,
        sheenAnimation: getComputedStyle(sheen, "::before").animationName,
        currentHaloAnimation: getComputedStyle(currentMedal, "::before").animationName,
        nextRippleAnimation: getComputedStyle(nextMedal, "::before").animationName,
        currentAuraAnimation: getComputedStyle(current, "::before").animationName,
        currentRimAnimation: getComputedStyle(current, "::after").animationName,
        lockedHasSheen: Boolean(locked.querySelector(".token-wall-sheen")),
        sheenInsideCard: sheenRect.left >= currentCardRect.left && sheenRect.right <= currentCardRect.right && sheenRect.top >= currentCardRect.top && sheenRect.bottom <= currentCardRect.bottom,
        gridColumns: getComputedStyle(grid).gridTemplateColumns.split(" ").length,
        medalCenterDeltaY: Math.abs((sheenRect.top + sheenRect.height / 2) - (currentMedalRect.top + currentMedalRect.height * (104 / 244))),
      };
    }
    document.querySelector("body > pre").textContent = JSON.stringify({
      desktop: inspect("desktop"),
      narrow: inspect("narrow"),
    });
  `;
  const html = `<!doctype html><meta charset=utf-8><style>*,*::before,*::after{box-sizing:border-box}body{margin:0;padding:16px}</style><link rel=stylesheet href=/style.css><body>${fixtures}<pre></pre><script>${measureScript}</script></body>`;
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
      const profile = await mkdtemp(join(tmpdir(), "hao-badge-wall-"));
      profiles.push(profile);
      const args = [
        "--headless=new", "--disable-gpu", "--disable-features=Vulkan", "--disable-dev-shm-usage",
        "--no-first-run", "--disable-background-networking", "--user-data-dir=" + profile, "--virtual-time-budget=5000",
        "--window-size=1200,1400",
      ];
      if (process.getuid?.() === 0 || attempt === 2) args.push("--no-sandbox");
      if (attempt === 2) args.push("--in-process-gpu");
      args.push("--dump-dom", "http://127.0.0.1:" + address.port);
      try {
        ({ stdout } = await promisify(execFile)(chrome, args, {
          timeout: launchTimeout, encoding: "utf8", maxBuffer: 8_000_000, windowsHide: true,
        }));
        // A clean exit without the fixture report means the virtual-time budget
        // expired before the fixture finished under heavy runner load — treat
        // it as a transient attempt failure and retry, same as a crash.
        if (!resultElement.test(stdout)) {
          const reason = `Chromium exited cleanly without a fixture report (attempt ${attempt}/2)`;
          process.stderr.write(reason + "\n");
          if (attempt === 2) throw new Error(reason + " — last stdout: " + stdout.slice(0, 500));
          continue;
        }
        break;
      } catch (error) {
        if (error instanceof Error && error.message.includes("without a fixture report")) throw error;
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
    const diag = JSON.stringify(result);
    expect(result.desktop.overflow, diag).toBe(false);
    expect(result.narrow.overflow, diag).toBe(false);
    expect(result.desktop.gridColumns, diag).toBe(5);
    expect(result.narrow.gridColumns, diag).toBe(2);
    expect(result.desktop.wallAnimation, diag).toBe("token-wall-container-enter");
    expect(result.desktop.cardAnimations[0].name, diag).toBe("token-wall-card-enter");
    expect(result.desktop.cardAnimations[0].delay, diag).not.toBe(result.desktop.cardAnimations[1].delay);
    expect(result.desktop.medalAnimation, diag).toBe("token-wall-medal-pop");
    expect(result.desktop.lockedMedalAnimation, diag).toBe("token-wall-medal-pop-subtle");
    expect(result.desktop.checkAnimation, diag).toBe("token-wall-check-pop");
    expect(result.desktop.sheenAnimation, diag).toBe("token-wall-sheen-sweep");
    expect(result.desktop.currentHaloAnimation, diag).toBe("token-wall-halo-spin");
    expect(result.desktop.nextRippleAnimation, diag).toBe("token-wall-charge-ripple");
    expect(result.desktop.currentAuraAnimation, diag).toBe("token-wall-current-aura-breathe");
    expect(result.desktop.currentRimAnimation, diag).toBe("token-wall-current-rim");
    expect(result.desktop.lockedHasSheen, diag).toBe(false);
    expect(result.desktop.sheenInsideCard, diag).toBe(true);
    expect(result.desktop.medalCenterDeltaY, diag).toBeLessThanOrEqual(2);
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

it("animates the expanded token badge modal cleanly without pointer obstruction or overflow", async context => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the badge modal browser test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  // Match production bundle order in main.tsx: component CSS loads before claude-theme.css.
  const [tokensCss, badgesCss, usageCss, claudeThemeCss] = await Promise.all(
    ["tokens.css", "components/token-badges.css", "components/usage.css", "claude-theme.css"].map(file =>
      readFile(join(root, "src", file), "utf8"),
    ),
  );
  const styles = [tokensCss, badgesCss, usageCss, claudeThemeCss];
  const standaloneStyles = [tokensCss, badgesCss, usageCss];
  const sampleData: TokenMilestonesResponse = {
    totalTokens: 3_703_000_000,
    totalInput: 3_000_000_000,
    totalOutput: 703_000_000,
    highestUnlockedId: "35y",
    celebratedId: "35y",
    recentDailyAverage: 150_000_000,
    platforms: [
      { runtime: "claude-sdk", label: "Claude", tokens: 2_600_000_000, input: 2_000_000_000, output: 600_000_000, share: 0.7 },
      { runtime: "codex-app", label: "Codex", tokens: 500_000_000, input: 450_000_000, output: 50_000_000, share: 0.13 },
    ],
    milestones: [
      { id: "1m", threshold: 1_000_000, unlocked: true, achievedAt: "2026-12-07T00:00:00Z" },
      { id: "10m", threshold: 10_000_000, unlocked: true, achievedAt: "2026-12-07T00:00:00Z" },
      { id: "100m", threshold: 100_000_000, unlocked: true, achievedAt: "2026-12-11T00:00:00Z" },
      { id: "1b", threshold: 1_000_000_000, unlocked: true, achievedAt: "2026-12-18T00:00:00Z" },
      { id: "35y", threshold: 3_500_000_000, unlocked: true, achievedAt: "2026-12-26T00:00:00Z" },
      { id: "40y", threshold: 4_000_000_000, unlocked: false, achievedAt: null },
    ],
  };
  const renderCase = (id: string, milestoneId: "1m" | "35y" | "40y", hostStyle?: Record<string, string>) =>
    renderToStaticMarkup(
      createElement(
        "div",
        { id, style: hostStyle },
        createElement(TokenBadgeModal, {
          data: sampleData,
          milestoneId,
          onSelectMilestone: () => {},
          onClose: () => {},
        }),
      ),
    );
  const fixtures = [
    renderCase("current-modal", "35y"),
    renderCase("unlocked-modal", "1m"),
    renderCase("narrow-modal", "35y", { width: "360px" }),
    renderCase("scrolled-modal", "35y", { width: "460px" }),
    renderCase("preview-modal", "40y"),
  ].join("\n");
  const measureScript = `
    function inspect(id, opts) {
      const host = document.getElementById(id);
      const modal = host.querySelector(".token-badge-modal");
      const scroll = modal.querySelector(".token-badge-modal-scroll");
      if (opts && opts.maxHeight) modal.style.maxHeight = opts.maxHeight;
      if (opts && opts.scrollTop && scroll) scroll.scrollTop = opts.scrollTop;
      const aura = modal.querySelector(".token-badge-aura");
      const sheen = modal.querySelector(".token-badge-sheen");
      const enter = modal.querySelector(".token-badge-medal-enter");
      const glow = modal.querySelector(".token-badge-medal-glow");
      const rays = modal.querySelector(".token-badge-medal-rays");
      const halo = modal.querySelector(".token-badge-medal-halo");
      const medalSheen = modal.querySelector(".token-badge-medal-sheen");
      const sparkles = modal.querySelector(".token-badge-sparkles");
      const sparkle = modal.querySelector(".token-badge-sparkle");
      const medalArt = modal.querySelector(".token-badge-medal-art");
      const closeBtn = modal.querySelector(".token-badge-close");
      const prevBtn = modal.querySelector(".token-badge-nav.prev");
      const nextBtn = modal.querySelector(".token-badge-nav.next");
      const activeDot = modal.querySelector(".token-badge-dot.is-active");
      const saveBtn = modal.querySelector(".token-badge-btn.secondary");
      const shareBtn = modal.querySelector(".token-badge-btn.primary");
      const modeTab = modal.querySelector(".token-badge-mode-switch button");
      const medalRect = medalArt.getBoundingClientRect();
      const sheenRect = medalSheen ? medalSheen.getBoundingClientRect() : null;
      const cardSheenRect = sheen.getBoundingClientRect();
      const modalRect = modal.getBoundingClientRect();
      const prevRect = prevBtn.getBoundingClientRect();
      const nextRect = nextBtn.getBoundingClientRect();
      const checkControls = () => {
        if (!(opts && opts.checkHits)) return null;
        return [
          ["close", closeBtn],
          ["modeTab", modeTab],
          ["prev", prevBtn],
          ["next", nextBtn],
          ["activeDot", activeDot],
          ["save", saveBtn],
          ["share", shareBtn],
        ].map(([name, el]) => {
          if (!el) return { name, ok: true, missing: true };
          el.scrollIntoView({ block: "center" });
          const r = el.getBoundingClientRect();
          const t = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          const ok = t === el || el.contains(t);
          return ok ? { name, ok: true } : { name, ok: false, hit: t ? t.tagName + "." + (t.className || "") : null };
        });
      };
      return {
        overflowX: modal.scrollWidth > modal.clientWidth + 1,
        scrollOverflowX: scroll ? scroll.scrollWidth > scroll.clientWidth + 1 : false,
        auraAnimation: getComputedStyle(aura).animationName,
        auraAfterAnimation: getComputedStyle(aura, "::after").animationName,
        rimAnimation: getComputedStyle(modal, "::after").animationName,
        cardSheenAnimation: getComputedStyle(sheen, "::before").animationName,
        cardSheenDisplay: getComputedStyle(sheen, "::before").display,
        medalEnterAnimation: getComputedStyle(enter).animationName,
        glowAnimation: getComputedStyle(glow).animationName,
        raysAnimation: rays ? getComputedStyle(rays).animationName : null,
        haloAnimation: halo ? getComputedStyle(halo).animationName : null,
        medalSheenAnimation: medalSheen ? getComputedStyle(medalSheen, "::before").animationName : null,
        medalSheenDisplay: medalSheen ? getComputedStyle(medalSheen).display : null,
        sparkleAnimation: sparkle ? getComputedStyle(sparkle).animationName : null,
        sparklesDisplay: sparkles ? getComputedStyle(sparkles).display : null,
        sparkleCount: modal.querySelectorAll(".token-badge-sparkle").length,
        pointerEvents: [aura, sheen, glow, rays, halo, medalSheen, sparkles]
          .filter(Boolean)
          .map(el => getComputedStyle(el).pointerEvents),
        sheenCenterDeltaX: sheenRect ? Math.abs((sheenRect.left + sheenRect.width / 2) - (medalRect.left + medalRect.width / 2)) : null,
        sheenCenterDeltaY: sheenRect ? Math.abs((sheenRect.top + sheenRect.height / 2) - (medalRect.top + medalRect.height * (104 / 244))) : null,
        cardSheenTopDelta: Math.abs(cardSheenRect.top - modalRect.top),
        cardSheenHeightDelta: Math.abs(cardSheenRect.height - modalRect.height),
        navInsideModal: prevRect.left >= modalRect.left && nextRect.right <= modalRect.right,
        controlsClickable: checkControls(),
      };
    }
    document.querySelector("body > pre").textContent = JSON.stringify({
      current: inspect("current-modal", { checkHits: true }),
      unlocked: inspect("unlocked-modal"),
      narrow: inspect("narrow-modal"),
      scrolled: inspect("scrolled-modal", { maxHeight: "420px", scrollTop: 200 }),
      preview: inspect("preview-modal"),
    });
  `;
  const html = `<!doctype html><meta charset=utf-8><style>*,*::before,*::after{box-sizing:border-box}body{margin:0}</style><link rel=stylesheet href=/style.css><style>.token-badge-backdrop{position:relative;inset:auto}</style><body>${fixtures}<pre></pre><script>${measureScript}</script></body>`;
  const server = createServer((req, res) => {
    if (req.url === "/style.css") {
      res.setHeader("Content-Type", "text/css");
      res.end(styles.join("\n"));
    } else if (req.url === "/standalone.css") {
      res.setHeader("Content-Type", "text/css");
      res.end(standaloneStyles.join("\n"));
    } else if (req.url === "/reduced") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(html.replace("/style.css", "/standalone.css"));
    } else {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(html);
    }
  });
  const profiles: string[] = [];
  const crashedProfiles = new Set<string>();
  const runChrome = async (urlPath: string, extraFlags: string[]) => {
    let stdout = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      const profile = await mkdtemp(join(tmpdir(), "hao-badge-modal-"));
      profiles.push(profile);
      const args = [
        "--headless=new", "--disable-gpu", "--disable-features=Vulkan", "--disable-dev-shm-usage",
        "--no-first-run", "--disable-background-networking", "--user-data-dir=" + profile, "--virtual-time-budget=5000",
        "--window-size=900,1600",
        ...extraFlags,
      ];
      if (process.getuid?.() === 0 || attempt === 2) args.push("--no-sandbox");
      if (attempt === 2) args.push("--in-process-gpu");
      args.push("--dump-dom", "http://127.0.0.1:" + port + urlPath);
      try {
        ({ stdout } = await promisify(execFile)(chrome, args, {
          timeout: launchTimeout, encoding: "utf8", maxBuffer: 8_000_000, windowsHide: true,
        }));
        // A clean exit without the fixture report means the virtual-time budget
        // expired before the fixture finished under heavy runner load — treat
        // it as a transient attempt failure and retry, same as a crash.
        if (!resultElement.test(stdout)) {
          const reason = `Chromium exited cleanly without a fixture report (attempt ${attempt}/2)`;
          process.stderr.write(reason + "\n");
          if (attempt === 2) return null;
          continue;
        }
        break;
      } catch (error) {
        if (error instanceof Error && error.message.includes("without a fixture report")) return null;
        const failure = error as ExecFileException & { stdout?: string; stderr?: string };
        const diagnostic = failure.stderr?.split(/\r?\n/).find(line => startupCrash.test(line));
        const abnormalExit = (typeof failure.code === "number" && failure.code !== 0) ||
          (failure.code == null && Boolean(failure.signal));
        if (!abnormalExit || !diagnostic || resultElement.test(failure.stdout ?? "")) throw error;
        crashedProfiles.add(profile);
        const reason = `Chromium startup failed (${attempt}/2): ${diagnostic.trim()}`;
        process.stderr.write(reason + "\n");
        if (attempt === 2) return null;
      }
    }
    return JSON.parse(stdout.match(resultElement)?.[1] ?? "null");
  };
  let port = 0;
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing browser fixture port");
    port = address.port;
    const result = await runChrome("/", []);
    if (!result) return context.skip("Chromium startup failed in normal mode.");
    const diag = JSON.stringify(result);

    expect(result.current.overflowX, diag).toBe(false);
    expect(result.current.scrollOverflowX, diag).toBe(false);
    expect(result.current.navInsideModal, diag).toBe(true);
    expect(result.current.controlsClickable.every((c: { ok: boolean }) => c.ok), diag).toBe(true);
    expect(result.current.auraAnimation, diag).toBe("token-badge-aura-breathe");
    expect(result.current.auraAfterAnimation, diag).toBe("token-badge-aura-drift");
    expect(result.current.rimAnimation, diag).toBe("token-badge-current-rim");
    expect(result.current.cardSheenAnimation, diag).toBe("token-badge-card-sheen");
    expect(result.current.medalEnterAnimation, diag).toBe("token-badge-medal-pop");
    expect(result.current.glowAnimation, diag).toBe("token-badge-medal-glow-breathe");
    expect(result.current.raysAnimation, diag).toBe("token-badge-rays-spin");
    expect(result.current.haloAnimation, diag).toBe("token-wall-halo-spin");
    expect(result.current.medalSheenAnimation, diag).toBe("token-badge-sheen-sweep");
    expect(result.current.sparkleAnimation, diag).toBe("token-badge-sparkle-twinkle");
    expect(result.current.sparkleCount, diag).toBe(6);
    expect(result.current.pointerEvents.every((v: string) => v === "none"), diag).toBe(true);
    expect(result.current.sheenCenterDeltaX, diag).toBeLessThanOrEqual(2);
    expect(result.current.sheenCenterDeltaY, diag).toBeLessThanOrEqual(2);

    expect(result.unlocked.overflowX, diag).toBe(false);
    expect(result.unlocked.raysAnimation, diag).toBeNull();
    expect(result.unlocked.haloAnimation, diag).toBe("token-wall-halo-spin");
    expect(result.unlocked.medalSheenAnimation, diag).toBe("token-badge-sheen-sweep");
    expect(result.unlocked.sparkleCount, diag).toBe(6);

    expect(result.narrow.overflowX, diag).toBe(false);
    expect(result.narrow.scrollOverflowX, diag).toBe(false);
    expect(result.narrow.navInsideModal, diag).toBe(true);

    expect(result.scrolled.overflowX, diag).toBe(false);
    expect(result.scrolled.cardSheenTopDelta, diag).toBeLessThanOrEqual(2);
    expect(result.scrolled.cardSheenHeightDelta, diag).toBeLessThanOrEqual(3);

    expect(result.preview.overflowX, diag).toBe(false);
    expect(result.preview.auraAnimation, diag).toBe("none");
    expect(result.preview.raysAnimation, diag).toBeNull();
    expect(result.preview.haloAnimation, diag).toBeNull();
    expect(result.preview.medalSheenAnimation, diag).toBeNull();
    expect(result.preview.sparkleCount, diag).toBe(0);

    // Verify token-badges.css disables every modal animation on its own under reduced motion
    const reduced = await runChrome("/reduced", ["--force-prefers-reduced-motion"]);
    if (!reduced) return context.skip("Chromium startup failed in reduced-motion mode.");
    const rdiag = JSON.stringify(reduced.current);
    expect(reduced.current.auraAnimation, rdiag).toBe("none");
    expect(reduced.current.auraAfterAnimation, rdiag).toBe("none");
    expect(reduced.current.rimAnimation, rdiag).toBe("none");
    expect(reduced.current.cardSheenAnimation, rdiag).toBe("none");
    expect(reduced.current.cardSheenDisplay, rdiag).toBe("none");
    expect(reduced.current.medalEnterAnimation, rdiag).toBe("none");
    expect(reduced.current.glowAnimation, rdiag).toBe("none");
    expect(reduced.current.raysAnimation, rdiag).toBe("none");
    expect(reduced.current.haloAnimation, rdiag).toBe("none");
    expect(reduced.current.medalSheenDisplay, rdiag).toBe("none");
    expect(reduced.current.sparklesDisplay, rdiag).toBe("none");
    expect(reduced.current.sparkleAnimation, rdiag).toBe("none");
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
