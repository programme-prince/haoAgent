import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "vite";
import { expect, it } from "vitest";

const chrome = process.env.CHROME_BIN ?? [
  process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
  process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe"),
  "/usr/bin/chromium", "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find(path => path && existsSync(path));

it("keeps the message jump rail usable after repeatedly prepending history", async context => {
  if (!chrome) return context.skip("Chromium not found; set CHROME_BIN to run the message jump rail test.");

  const root = fileURLToPath(new URL("../", import.meta.url));
  const entry = join(root, "message-jump-rail-fixture.tsx").replaceAll("\\", "/");
  const output = await build({
    root, configFile: false, logLevel: "silent",
    plugins: [{
      name: "message-jump-rail-fixture",
      resolveId: id => id === entry ? id : null,
      load(id) {
        if (id !== entry) return;
        return `
          import React from "react";
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";
          import i18n from "i18next";
          import "./src/test-setup.ts";
          import { MessageJumpRail } from "./src/components/MessageJumpRail.tsx";

          const report = document.querySelector("pre");
          window.addEventListener("error", event => { report.textContent = JSON.stringify({ error: event.message }); });
          window.addEventListener("unhandledrejection", event => { report.textContent = JSON.stringify({ error: String(event.reason) }); });
          const stage = document.querySelector(".chat-stage");
          const chat = stage.querySelector(".canvas-scroll");
          const root = createRoot(stage.querySelector("#rail-root"));
          const makeMessages = (start, count) => Array.from({ length: count }, (_, i) => ({
            id: "m" + (start + i), content: "Message " + (start + i),
          }));
          let messages = makeMessages(0, 12);
          let active = "m8";
          const jumps = [];
          const render = () => flushSync(() => root.render(
            <MessageJumpRail userMessages={messages} activeMessageId={active} onJump={id => jumps.push(id)} />
          ));
          const afterPaint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const setHeight = height => { stage.style.height = height + "px"; };
          const fits = (rail, button) => {
            if (!button) return false;
            const item = button.getBoundingClientRect();
            const viewport = rail.getBoundingClientRect();
            return item.top >= viewport.top && item.bottom <= viewport.bottom;
          };
          const getActive = () => stage.querySelector("[aria-current=true]");
          const inspect = () => {
            const rail = stage.querySelector(".msg-jump-rail");
            const ticks = Array.from(rail.querySelectorAll("button"));
            return {
              count: ticks.length,
              railHeight: rail.getBoundingClientRect().height,
              scrollable: rail.scrollHeight > rail.clientHeight,
              activeVisible: fits(rail, getActive()),
              activeLabel: getActive()?.getAttribute("aria-label"),
              tabStops: ticks.filter(button => button.tabIndex === 0).length,
              allTickHeights: [...new Set(ticks.map(button => button.getBoundingClientRect().height))],
            };
          };
          setHeight(600);
          render();
          const rail = stage.querySelector(".msg-jump-rail");
          const initial = inspect();

          chat.scrollTop = 140;
          const pages = [];
          for (let page = 1; page <= 8; page++) {
            messages = [...makeMessages(-150 * page, 150), ...messages];
            render();
            pages.push(inspect());
          }

          // Use a short chat pane and the English locale after the history has loaded.
          setHeight(180);
          stage.style.setProperty("--color-surface-elevated", "#242321");
          stage.style.setProperty("--color-primary", "#faf9f5");
          await i18n.changeLanguage("en-US");
          report.textContent = JSON.stringify({ error: "Waiting for short chat pane to resize" });
          await afterPaint();
          const shortPane = inspect();
          active = "m-430";
          render();
          const afterActiveChange = inspect();

          rail.scrollTop = 0;
          messages = messages.map(message => ({ ...message }));
          render();
          const scrollAfterRefresh = rail.scrollTop;

          const key = (button, key) => flushSync(() => button.dispatchEvent(
            new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
          ));
          const tooltip = stage.querySelector("[role=tooltip]");
          const current = getActive();
          if (current) {
            flushSync(() => current.focus({ preventScroll: true }));
            key(current, "Home");
          }
          const oldest = rail.querySelector("button");
          const keyboardReachedOldest = document.activeElement === oldest && fits(rail, oldest);
          const keyboardPreview = tooltip.getAttribute("aria-hidden") === "false" &&
            oldest.getAttribute("aria-describedby") === tooltip.id && tooltip.textContent.includes("Message -1200");
          // The active marker moves on a history refresh while keyboard focus is elsewhere on the rail.
          messages = [...makeMessages(-1201, 1), ...messages];
          render();
          const keyboardVisibleAfterPrepend = document.activeElement === oldest && fits(rail, oldest);
          oldest.click();
          if (keyboardReachedOldest) {
            key(oldest, "End");
            key(document.activeElement, "ArrowUp");
            document.activeElement.click();
          }

          // A pointer preview follows the button's scroll-relative position.
          rail.scrollTop = 0;
          oldest.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
          await afterPaint();
          const tooltipCenter = tooltip.getBoundingClientRect().top + tooltip.offsetHeight / 2;
          const tickCenter = oldest.getBoundingClientRect().top + oldest.offsetHeight / 2;
          const pointerPreview = { hidden: tooltip.getAttribute("aria-hidden"), text: tooltip.textContent };
          const tooltipColors = {
            tooltipBackground: getComputedStyle(tooltip).backgroundColor,
            tooltipText: getComputedStyle(tooltip.querySelector(".msg-jump-tooltip-text")).color,
          };
          document.activeElement.blur();
          active = "previous-channel";
          messages = makeMessages(2000, 1);
          render();
          const nextConversation = inspect();
          messages = [];
          render();
          report.textContent = JSON.stringify({
            initial, pages, shortPane, afterActiveChange, keyboardReachedOldest, keyboardPreview, jumps,
            pointerPreview, tooltipOffset: Math.abs(tooltipCenter - tickCenter), chatScrollTop: chat.scrollTop,
            scrollAfterRefresh, keyboardVisibleAfterPrepend, nextConversation,
            emptyConversation: !stage.querySelector('[role="toolbar"]'), ...tooltipColors,
          });
        `;
      },
    }],
    build: { write: false, rollupOptions: { input: entry } },
  });
  if (Array.isArray(output) || !("output" in output)) throw new Error("Expected a single browser bundle");
  const bundle = output.output.find(chunk => chunk.type === "chunk");
  if (!bundle) throw new Error("Missing browser bundle");
  const styles = await Promise.all(["tokens.css", "styles.css", "claude-theme.css"].map(file => readFile(join(root, "src", file), "utf8")));
  const html = '<!doctype html><meta charset=utf-8><link rel=stylesheet href=/style.css>' +
    '<div class="chat-stage" style="width:640px"><div class="canvas-scroll"><div style="flex:0 0 1600px"></div></div>' +
    '<div id=rail-root></div></div><pre></pre><script type=module src=/app.js></script>';
  const server = createServer((req, res) => {
    if (req.url === "/app.js") { res.setHeader("Content-Type", "text/javascript"); res.end(bundle.code); }
    else if (req.url === "/style.css") {
      res.setHeader("Content-Type", "text/css");
      res.end([...styles, ".msg-jump-tooltip { transition: none; }"].join("\n"));
    }
    else res.end(html);
  });
  const profile = await mkdtemp(join(tmpdir(), "hao-message-jump-"));

  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing browser fixture port");
    const args = ["--headless=new", "--disable-gpu", "--disable-dev-shm-usage", "--no-first-run",
      "--run-all-compositor-stages-before-draw",
      "--disable-background-networking", "--user-data-dir=" + profile, "--virtual-time-budget=5000"];
    if (process.getuid?.() === 0) args.push("--no-sandbox");
    args.push("--dump-dom", "http://127.0.0.1:" + address.port);
    const { stdout } = await promisify(execFile)(chrome, args, { timeout: 20_000, maxBuffer: 4_000_000, windowsHide: true });
    const result = JSON.parse(stdout.match(/<pre>([^<]+)<\/pre>/)?.[1] ?? "null");
    expect(result, "Chromium did not finish the fixture").toBeTruthy();
    expect(result.error).toBeUndefined();
    expect(result.initial).toMatchObject({ count: 12, scrollable: false, activeVisible: true, tabStops: 1 });
    expect(result.initial.activeLabel).toBe("\u8df3\u8f6c\u5230\u7b2c 9 \u6761\u6d88\u606f");
    for (const [index, page] of result.pages.entries()) {
      expect(page).toMatchObject({ count: 12 + (index + 1) * 150, scrollable: true, activeVisible: true, tabStops: 1, allTickHeights: [24] });
      expect(page.railHeight).toBeLessThanOrEqual(396);
    }
    expect(result.shortPane).toMatchObject({ count: 1212, activeVisible: true, activeLabel: "Jump to message 1,209" });
    expect(result.shortPane.railHeight).toBeLessThanOrEqual(119);
    expect(result.afterActiveChange).toMatchObject({ activeVisible: true, activeLabel: "Jump to message 771" });
    expect(result.scrollAfterRefresh).toBe(0);
    expect(result.keyboardReachedOldest).toBe(true);
    expect(result.keyboardPreview).toBe(true);
    expect(result.keyboardVisibleAfterPrepend).toBe(true);
    expect(result.jumps).toEqual(["m-1200", "m10"]);
    expect(result.pointerPreview).toEqual({ hidden: "false", text: "#2Message -1200" });
    expect(result.tooltipOffset).toBeLessThan(2);
    expect(result.chatScrollTop).toBe(140);
    expect(result.tooltipBackground).toBe("rgb(36, 35, 33)");
    expect(result.tooltipText).toBe("rgb(250, 249, 245)");
    expect(result.nextConversation).toMatchObject({ count: 1, activeVisible: true, activeLabel: "Jump to message 1", tabStops: 1 });
    expect(result.emptyConversation).toBe(true);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}, 60_000);
