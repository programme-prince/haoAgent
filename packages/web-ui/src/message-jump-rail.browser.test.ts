import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "vite";
import { expect, it } from "vitest";

const chrome = process.env.CHROME_BIN ?? [
  process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
  process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe"),
  "/usr/bin/chromium", "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find(path => path && existsSync(path));

async function waitFor<T>(read: () => Promise<T | undefined>, name: string): Promise<T> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const result = await read();
    if (result !== undefined) return result;
    await delay(25);
  }
  throw new Error("Timed out waiting for " + name);
}

it("keeps the message jump rail visible on the left edge and usable after prepending history", async context => {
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
          const pane = stage.parentElement;
          const chat = stage.querySelector(".canvas-scroll");
          report.textContent = JSON.stringify({ error: "Waiting for the message jump rail" });
          const root = createRoot(stage.querySelector("#rail-root"));
          const makeMessages = (start, count) => Array.from({ length: count }, (_, i) => ({
            id: "m" + (start + i), content: "Message " + (start + i),
          }));
          let messages = makeMessages(0, 12);
          let active = "m8";
          let conversation = "initial";
          const jumps = [];
          const render = () => flushSync(() => root.render(
            <MessageJumpRail key={conversation} userMessages={messages} activeMessageId={active} onJump={id => jumps.push(id)} />
          ));
          const afterPaint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const setHeight = height => { pane.style.height = height + "px"; };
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
            const railStyle = getComputedStyle(rail);
            return {
              count: ticks.length,
              railHeight: rail.getBoundingClientRect().height,
              stageHeight: stage.getBoundingClientRect().height,
              scrollable: rail.scrollHeight > rail.clientHeight,
              activeVisible: fits(rail, getActive()),
              activeLabel: getActive()?.getAttribute("aria-label"),
              tabStops: ticks.filter(button => button.tabIndex === 0).length,
              allTickHeights: [...new Set(ticks.map(button => button.getBoundingClientRect().height))],
              railScrollbarHidden: railStyle.scrollbarWidth === "none",
            };
          };
          setHeight(600);
          render();
          const rail = stage.querySelector(".msg-jump-rail");
          const wrap = rail.parentElement;
          const tooltip = stage.querySelector("[role=tooltip]");
          const initial = inspect();

          const bodyButton = chat.querySelector("#body-action");
          let bodyClicks = 0;
          let bodyDrags = 0;
          bodyButton.addEventListener("click", () => bodyClicks++);
          bodyButton.addEventListener("pointermove", event => { if (event.buttons === 1) bodyDrags++; });
          const point = (box, x, y) => ({ x: Math.round(box.left + x), y: Math.round(box.top + y) });
          window.railFixture = {
            points() {
              const stageBox = stage.getBoundingClientRect();
              const railBox = rail.getBoundingClientRect();
              const bodyBox = bodyButton.getBoundingClientRect();
              const tipBox = tooltip.getBoundingClientRect();
              const tickBox = rail.querySelector("button").getBoundingClientRect();
              return {
                rail: point(railBox, 14, 12),
                body: point(bodyBox, bodyBox.width - 4, 20),
                bodyLeft: point(bodyBox, 4, 20),
                center: point(stageBox, stageBox.width - 70, 50),
                gap: { x: Math.round((railBox.right + tipBox.left) / 2), y: Math.round(tipBox.top + tipBox.height / 2) },
                tip: point(tipBox, 20, tipBox.height / 2),
                stageRightEdge: point(stageBox, stageBox.width - 2, stageBox.height / 2),
                tick: { x: Math.round(tickBox.left + tickBox.width / 2), y: Math.round(tickBox.top + tickBox.height / 2) },
              };
            },
            state() {
              const wrapStyle = getComputedStyle(wrap);
              const railBox = rail.getBoundingClientRect();
              const stageBox = stage.getBoundingClientRect();
              const tipBox = tooltip.getBoundingClientRect();
              const { x, y } = this.points().rail;
              const center = this.points().center;
              return {
                wrapPointerEvents: wrapStyle.pointerEvents,
                railAtLeftEdge: railBox.left - stageBox.left <= 12,
                railNotCoveringRight: railBox.right < stageBox.right - stageBox.width / 2,
                railHit: rail.contains(document.elementFromPoint(x, y)),
                centerHitsRail: rail.contains(document.elementFromPoint(center.x, center.y)),
                tooltipVisible: getComputedStyle(tooltip).visibility === "visible",
                tooltipRightOfRail: tipBox.left >= railBox.right - 1,
                tooltipInsideStage: tipBox.right <= stageBox.right + 1,
                focused: rail.contains(document.activeElement),
                activeFocus: document.activeElement === getActive(),
                bodyClicks, bodyDrags, jumps: [...jumps], chatScroll: chat.scrollTop, railScroll: rail.scrollTop,
              };
            },
            size(width, height, zoom = 1) {
              pane.style.width = width + "px";
              pane.style.zoom = zoom;
              setHeight(height);
            },
          };
          await new Promise(resolve => { window.runHistoryChecks = resolve; });
          jumps.length = 0;
          rail.scrollTop = 0;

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
          flushSync(() => document.activeElement.blur());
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
          const firstTick = oldest.getBoundingClientRect();
          flushSync(() => oldest.dispatchEvent(new PointerEvent("pointerover", {
            bubbles: true, clientX: firstTick.left + 8, clientY: firstTick.top + 12, pointerType: "mouse",
          })));
          await afterPaint();
          await Promise.all(tooltip.getAnimations().map(animation => animation.finished));
          const tooltipCenter = tooltip.getBoundingClientRect().top + tooltip.offsetHeight / 2;
          const tickCenter = oldest.getBoundingClientRect().top + oldest.offsetHeight / 2;
          const pointerPreview = { hidden: tooltip.getAttribute("aria-hidden"), text: tooltip.textContent };
          const tooltipColors = {
            tooltipBackground: getComputedStyle(tooltip).backgroundColor,
            tooltipText: getComputedStyle(tooltip.querySelector(".msg-jump-tooltip-text")).color,
          };
          conversation = "next";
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
    '<div style="width:640px;display:flex;flex-direction:column"><div class="chat-stage"><div class="canvas-scroll">' +
    '<div class="chat-stream" style="flex:0 0 1600px">' +
    '<button id=body-action style="align-self:flex-end;margin-top:110px;width:80px;height:200px">Body action</button></div></div>' +
    '<div id=rail-root></div></div></div><button id=after>Next control</button><pre></pre><script type=module src=/app.js></script>';
  const server = createServer((req, res) => {
    if (req.url === "/app.js") { res.setHeader("Content-Type", "text/javascript"); res.end(bundle.code); }
    else if (req.url === "/style.css") {
      res.setHeader("Content-Type", "text/css");
      res.end(styles.join("\n"));
    }
    else res.end(html);
  });
  const profile = await mkdtemp(join(tmpdir(), "hao-message-jump-"));
  let browser: ReturnType<typeof spawn> | undefined;
  let exited: Promise<unknown> | undefined;
  let socket: WebSocket | undefined;

  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing browser fixture port");
    const args = ["--headless=new", "--disable-gpu", "--disable-dev-shm-usage", "--no-first-run",
      "--disable-background-networking", "--user-data-dir=" + profile, "--remote-debugging-port=0",
      "--window-size=1000,840"];
    if (process.getuid?.() === 0) args.push("--no-sandbox");
    const url = "http://127.0.0.1:" + address.port;
    browser = spawn(chrome, [...args, url], { stdio: "ignore", windowsHide: true });
    exited = once(browser, "close");
    const port = await waitFor(async () => {
      if (browser?.exitCode !== null) throw new Error("Chromium exited before opening DevTools");
      const data = await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "");
      return data.split(/\r?\n/)[0] || undefined;
    }, "Chromium DevTools");
    const endpoint = await waitFor(async () => {
      const tabs = await fetch("http://127.0.0.1:" + port + "/json/list").then(res => res.json());
      return tabs.find((tab: { url: string }) => tab.url === url + "/")?.webSocketDebuggerUrl as string | undefined;
    }, "the fixture tab");
    const client = socket = new WebSocket(endpoint);
    await once(client, "open", { signal: AbortSignal.timeout(5000) });
    let requestId = 0;
    function send(method: string, params?: object): Promise<any> {
      const id = ++requestId;
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          client.removeEventListener("message", receive);
          reject(new Error("Chromium did not answer " + method));
        }, 5000);
        function receive(event: MessageEvent) {
          const response = JSON.parse(event.data);
          if (response.id !== id) return;
          clearTimeout(timeout);
          client.removeEventListener("message", receive);
          if (response.error) reject(new Error(JSON.stringify(response.error)));
          else resolve(response.result);
        }
        client.addEventListener("message", receive);
        client.send(JSON.stringify({ id, method, params }));
      });
    }
    const evaluate = async (expression: string) => {
      const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    };
    const state = () => evaluate("railFixture.state()");
    const points = () => evaluate("railFixture.points()");
    const mouse = (type: string, point: { x: number; y: number }, options?: object) =>
      send("Input.dispatchMouseEvent", { type, ...point, ...options });
    const click = async (point: { x: number; y: number }) => {
      await mouse("mouseMoved", point);
      await mouse("mousePressed", point, { button: "left", clickCount: 1 });
      await mouse("mouseReleased", point, { button: "left", clickCount: 1 });
    };
    const tab = async () => {
      for (const type of ["rawKeyDown", "keyUp"]) {
        await send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      }
    };
    // Keyboard focus shows the preview while it moves through the rail; the
    // wrap itself has no opacity reveal anymore, so only the tooltip toggles.
    await waitFor(() => evaluate("window.railFixture && true"), "the mounted jump rail");

    await evaluate("railFixture.size(320, 440, 1.25)");
    let p = await points();
    // Ticks are always visible: the wrap is fully transparent to events and
    // the rail itself sits at the stage's left edge.
    expect(await state()).toMatchObject({ wrapPointerEvents: "none", railAtLeftEdge: true, railNotCoveringRight: true });
    await click(p.body);
    expect(await state()).toMatchObject({ bodyClicks: 1, jumps: [] });
    await mouse("mousePressed", p.body, { button: "left", buttons: 1, clickCount: 1 });
    await mouse("mouseMoved", { x: p.body.x - 18, y: p.body.y + 20 }, { button: "left", buttons: 1 });
    await mouse("mouseMoved", { x: p.bodyLeft.x, y: p.body.y + 20 }, { button: "left", buttons: 1 });
    expect(await state()).toMatchObject({ bodyDrags: 2 });
    await mouse("mouseReleased", { x: p.bodyLeft.x, y: p.body.y + 20 }, { button: "left", clickCount: 1 });
    await mouse("mouseWheel", p.body, { deltaX: 0, deltaY: 40 });
    await waitFor(async () => (await state()).chatScroll > 0 || undefined, "chat wheel scrolling");
    await evaluate("document.querySelector('.canvas-scroll').scrollTop = 0");

    // Hovering a tick shows the preview to the rail's right.
    await mouse("mouseMoved", p.rail);
    await waitFor(async () => (await state()).tooltipVisible || undefined, "the pointer preview");
    p = await points();
    expect(await state()).toMatchObject({ tooltipRightOfRail: true, tooltipInsideStage: true });
    await mouse("mouseMoved", p.gap);
    await mouse("mouseMoved", p.tip);
    expect(await state()).toMatchObject({ tooltipVisible: true });
    await mouse("mouseMoved", p.center);
    expect(await state()).toMatchObject({ tooltipVisible: false });
    await click(p.rail);
    expect((await state()).jumps).toHaveLength(1);

    await click(p.body);
    await tab();
    await waitFor(async () => (await state()).focused || undefined, "rail keyboard focus");
    expect(await state()).toMatchObject({ activeFocus: true, railHit: true, tooltipVisible: true });
    await mouse("mouseMoved", p.center);
    expect(await state()).toMatchObject({ focused: true });
    await tab();
    await waitFor(async () => {
      const current = await state();
      return !current.focused && !current.tooltipVisible ? current : undefined;
    }, "focus to leave the rail");
    expect(await evaluate("document.activeElement.id")).toBe("after");

    // A narrow pane makes the rail overflow so its silent scrolling can be
    // verified: wheel over a tick scrolls the rail, never the chat behind it.
    await evaluate("railFixture.size(640, 300)");
    p = await points();
    await evaluate("document.querySelector('.msg-jump-rail').scrollTop = 0");
    await mouse("mouseWheel", p.rail, { deltaX: 0, deltaY: 90 });
    await waitFor(async () => (await state()).railScroll > 0 || undefined, "the independent rail scroll");
    await mouse("mouseWheel", p.rail, { deltaX: 0, deltaY: 120 });
    await delay(150);
    expect((await state()).chatScroll).toBe(0);
    await mouse("mouseMoved", p.center);
    expect(await state()).toMatchObject({ centerHitsRail: false });
    await mouse("mouseMoved", p.stageRightEdge);
    // The stage's right edge must stay free for the column resize handle.
    expect(await state()).toMatchObject({ railNotCoveringRight: true });
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await mouse("mouseMoved", p.rail);
    expect(await state()).toMatchObject({ tooltipVisible: true });
    await mouse("mouseMoved", p.center);
    expect(await state()).toMatchObject({ tooltipVisible: false });

    await send("Emulation.setTouchEmulationEnabled", { enabled: true });
    const touch = (type: string, point?: { x: number; y: number }) =>
      send("Input.dispatchTouchEvent", { type, touchPoints: point ? [point] : [] });
    // Touch gestures over the rail scroll the rail, not the chat behind it.
    await evaluate("document.querySelector('.msg-jump-rail').scrollTop = 0");
    await touch("touchStart", { x: p.rail.x, y: p.rail.y + 80 });
    await touch("touchMove", p.rail);
    await touch("touchEnd");
    await waitFor(async () => (await state()).railScroll > 0 || undefined, "the touch rail scroll");
    expect((await state()).chatScroll).toBe(0);
    // A tap during a fling can be consumed by Chromium; let the scroll settle
    // and bring the first tick back into view before tapping it.
    await delay(300);
    await evaluate("document.querySelector('.msg-jump-rail').scrollTop = 0");
    p = await points();
    await touch("touchStart", p.tick);
    await touch("touchEnd");
    expect((await state()).jumps).toHaveLength(2);
    await send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await send("Emulation.setEmulatedMedia", { features: [] });
    // Start the history checks in a fresh document after changing device emulation.
    await send("Page.navigate", { url: url + "/?history" });
    await waitFor(() => evaluate("location.search === '?history' && window.runHistoryChecks ? true : undefined"), "the history fixture");
    p = await points();
    await click(p.body);
    await tab();
    await evaluate("window.runHistoryChecks()");
    const report = await waitFor(async () => {
      const value = await evaluate("document.querySelector('pre').textContent");
      return value && !value.includes("Waiting for") ? value : undefined;
    }, "the history check result");
    const result = JSON.parse(report);
    expect(result.error).toBeUndefined();
    expect(result.initial).toMatchObject({ count: 12, scrollable: false, activeVisible: true, tabStops: 1, railScrollbarHidden: true });
    expect(result.initial.activeLabel).toBe("\u8df3\u8f6c\u5230\u7b2c 9 \u6761\u6d88\u606f");
    for (const [index, page] of result.pages.entries()) {
      expect(page).toMatchObject({ count: 12 + (index + 1) * 150, scrollable: true, activeVisible: true, tabStops: 1, allTickHeights: [24], railScrollbarHidden: true });
      expect(page.railHeight).toBeLessThanOrEqual(396);
    }
    expect(result.shortPane).toMatchObject({ count: 1212, activeVisible: true, activeLabel: "Jump to message 1,209" });
    expect(result.shortPane.stageHeight).toBe(180);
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
    expect(result.nextConversation).toMatchObject({ count: 1, activeVisible: true, activeLabel: "Jump to message 1", tabStops: 1, railScrollbarHidden: true });
    expect(result.emptyConversation).toBe(true);
  } finally {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ id: 0, method: "Browser.close" }));
      await Promise.race([exited, delay(2000)]);
    }
    socket?.close();
    if (browser && browser.exitCode === null && browser.signalCode === null) browser.kill();
    await exited;
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}, 60_000);
