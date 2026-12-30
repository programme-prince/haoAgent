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
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

const chrome =
  process.env.CHROME_BIN && executable(process.env.CHROME_BIN)
    ? process.env.CHROME_BIN
    : [
        process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
        process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe"),
        "/usr/bin/chromium",
        "/usr/bin/google-chrome",
      ].find(executable);

async function runFixture(fixture: string, windowSize = "640,480") {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:sidebar-context-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "sidebar-context-fixture",
        resolveId(id) {
          return id === entry ? join(root, "sidebar-context-fixture.js") : undefined;
        },
        load(id) {
          return id.replaceAll("\\\\", "/") === join(root, "sidebar-context-fixture.js").replaceAll("\\\\", "/")
            ? fixture
            : undefined;
        },
      },
    ],
    build: { write: false, rollupOptions: { input: entry } },
  });
  if (Array.isArray(output) || !("output" in output)) throw new Error("Expected browser bundle");
  const bundle = output.output.find((chunk) => chunk.type === "chunk" && chunk.isEntry);
  if (!bundle || bundle.type !== "chunk") throw new Error("Missing browser bundle");
  const styles = await Promise.all(
    ["tokens.css", "styles.css", "claude-theme.css"].map((file) => readFile(join(root, "src", file), "utf8"))
  );
  const server = createServer((req, res) => {
    if (req.url === "/app.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(bundle.code);
    } else if (req.url === "/style.css") {
      res.setHeader("Content-Type", "text/css");
      res.end(styles.join("\n"));
    } else {
      res.end(
        '<!doctype html><meta charset=utf-8><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><body style="margin:0;"><div id="app"></div><pre></pre></body><script type="module" src="/app.js"></script>'
      );
    }
  });
  const profile = await mkdtemp(join(tmpdir(), "hao-sidebar-ctx-"));
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing browser port");
    const args = [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--disable-dev-shm-usage",
      "--no-sandbox",
      `--window-size=${windowSize}`,
      `--user-data-dir=${profile}`,
      "--virtual-time-budget=3000",
      "--dump-dom",
      `http://127.0.0.1:${address.port}`,
    ];
    const { stdout } = await promisify(execFile)(chrome!, args, {
      encoding: "utf8",
      timeout: 25_000,
      maxBuffer: 4_000_000,
      windowsHide: true,
    });
    const raw = stdout.match(/<pre>([^<]+)<\/pre>/)?.[1];
    if (!raw) throw new Error("Missing fixture result");
    return JSON.parse(raw);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true });
  }
}

it("copies exact channel.id for session, archived session, and group in zh-CN and en-US without overflowing viewport", async (context) => {
  if (!chrome) return context.skip("Chromium not found; set CHROME_BIN to run this browser test.");
  const fixture = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import i18n from "i18next";
    import "./src/test-setup.ts";
    import { SidebarContextMenu } from "./src/components/SidebarContextMenu.tsx";

    const copied = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text) => { copied.push(text); } },
    });

    const noop = () => {};
    const root = createRoot(document.getElementById("app"));
    const results = [];

    async function checkCase(locale, target, x, y, expectedLabel) {
      await i18n.changeLanguage(locale);
      let closed = false;
      let copiedId = "";
      flushSync(() => {
        root.render(React.createElement(SidebarContextMenu, {
          menu: { x, y, target },
          onClose: () => { closed = true; },
          onRenameBot: noop,
          onCreateChild: noop,
          onCreateSession: noop,
          onWorktree: noop,
          sessionRuntimes: [],
          creatingSession: false,
          onOpenBotSettings: noop,
          onToggleBotEnabled: noop,
          onToggleBotCollapsed: noop,
          onCopyBotPath: noop,
          onResetChannel: noop,
          onDeleteBot: noop,
          onRenameChannel: noop,
          onCopyChannelPath: noop,
          onCopyChannelId: (ch) => {
            copiedId = ch.id;
            void navigator.clipboard.writeText(ch.id);
          },
          onDeleteChannel: noop,
          onArchiveChannel: noop,
          onRestoreChannel: noop,
        }));
      });
      const menuEl = document.querySelector('[role="menu"]');
      const rect = menuEl.getBoundingClientRect();
      const buttons = Array.from(menuEl.querySelectorAll('button[role="menuitem"]'));
      const item = buttons.find((b) => (b.textContent || "").trim() === expectedLabel);
      if (item) flushSync(() => item.click());
      await Promise.resolve();
      results.push({
        locale,
        kind: target.kind,
        archived: Boolean(target.channel?.archived),
        foundLabel: Boolean(item),
        closed,
        copiedId,
        withinViewport: rect.left >= 0 && rect.top >= 0 && rect.right <= window.innerWidth && rect.bottom <= window.innerHeight,
      });
    }

    (async () => {
      const dm = { id: "ch_dm_0my9uy32s_7293c106", name: "Bing Test", type: "dm", memberBotIds: ["haohao"], archived: false };
      const archivedDm = { id: "ch_dm_archived_999", name: "Old", type: "dm", memberBotIds: ["haohao"], archived: true };
      const grp = { id: "ch_grp_0mxycsd7m_e2186f99", name: "Project", type: "group", memberBotIds: ["haohao"], archived: false };
      await checkCase("zh-CN", { kind: "session", channel: dm }, 620, 460, "复制会话 ID");
      await checkCase("en-US", { kind: "session", channel: dm }, 620, 460, "Copy session ID");
      await checkCase("en-US", { kind: "session", channel: archivedDm }, 20, 20, "Copy session ID");
      await checkCase("zh-CN", { kind: "group", channel: grp }, 20, 20, "复制会话 ID");
      await checkCase("en-US", { kind: "group", channel: { ...grp, archived: true } }, 20, 20, "Copy session ID");
      document.querySelector("pre").textContent = JSON.stringify({ results, copied });
    })();
  `;
  const data = await runFixture(fixture);
  expect(data.results).toHaveLength(5);
  for (const r of data.results) {
    expect(r.foundLabel).toBe(true);
    expect(r.closed).toBe(true);
    expect(r.withinViewport).toBe(true);
  }
  expect(data.copied).toEqual([
    "ch_dm_0my9uy32s_7293c106",
    "ch_dm_0my9uy32s_7293c106",
    "ch_dm_archived_999",
    "ch_grp_0mxycsd7m_e2186f99",
    "ch_grp_0mxycsd7m_e2186f99",
  ]);
}, 30_000);

it("does not show Copy session ID on bot rows", async (context) => {
  if (!chrome) return context.skip("Chromium not found; set CHROME_BIN to run this browser test.");
  const fixture = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import i18n from "i18next";
    import "./src/test-setup.ts";
    import { SidebarContextMenu } from "./src/components/SidebarContextMenu.tsx";

    const noop = () => {};
    const root = createRoot(document.getElementById("app"));
    (async () => {
      await i18n.changeLanguage("en-US");
      const dm = { id: "ch_dm_0my9uy32s_7293c106", name: "Bing Test", type: "dm", memberBotIds: ["haohao"], archived: false };
      const bot = { id: "haohao", name: "haohao", enabled: true };
      flushSync(() => {
        root.render(React.createElement(SidebarContextMenu, {
          menu: { x: 20, y: 20, target: { kind: "bot", bot, primary: dm, sessionsCount: 1, collapsed: false } },
          onClose: noop,
          onRenameBot: noop,
          onCreateChild: noop,
          onCreateSession: noop,
          onWorktree: noop,
          sessionRuntimes: [],
          creatingSession: false,
          onOpenBotSettings: noop,
          onToggleBotEnabled: noop,
          onToggleBotCollapsed: noop,
          onCopyBotPath: noop,
          onResetChannel: noop,
          onDeleteBot: noop,
          onRenameChannel: noop,
          onCopyChannelPath: noop,
          onCopyChannelId: noop,
          onDeleteChannel: noop,
          onArchiveChannel: noop,
          onRestoreChannel: noop,
        }));
      });
      const menuEl = document.querySelector('[role="menu"]');
      const rect = menuEl.getBoundingClientRect();
      const labels = Array.from(menuEl.querySelectorAll('button[role="menuitem"]')).map((b) => (b.textContent || "").trim());
      document.querySelector("pre").textContent = JSON.stringify({
        labels,
        withinViewport: rect.left >= 0 && rect.top >= 0 && rect.right <= window.innerWidth && rect.bottom <= window.innerHeight,
      });
    })();
  `;
  const data = await runFixture(fixture, "640,720");
  expect(data.labels).not.toContain("Copy session ID");
  expect(data.labels).toContain("Copy path");
  expect(data.withinViewport).toBe(true);
}, 30_000);
