import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "vite";
import { expect, it } from "vitest";

function isExecutable(file: string | undefined): file is string {
  if (!file) return false;
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

const chrome = process.env.CHROME_BIN && isExecutable(process.env.CHROME_BIN)
  ? process.env.CHROME_BIN
  : [
      process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
      process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe"),
      "/usr/bin/chromium",
      "/usr/bin/google-chrome",
    ].find(isExecutable);

async function runFixture(fixture: string) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const entry = "virtual:chat-search-fixture";
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "chat-search-fixture",
        resolveId(id) {
          return id === entry ? join(root, "chat-search-fixture.js") : undefined;
        },
        load(id) {
          return id === join(root, "chat-search-fixture.js") ? fixture : undefined;
        },
      },
    ],
    build: { write: false, rollupOptions: { input: entry } },
  });
  if (Array.isArray(output) || !("output" in output)) throw new Error("Expected browser bundle");
  const bundle = output.output.find((chunk) => chunk.type === "chunk" && chunk.isEntry);
  if (!bundle || bundle.type !== "chunk") throw new Error("Missing browser bundle");

  const server = createServer((req, res) => {
    if (req.url === "/app.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(bundle.code);
    } else {
      res.end(
        '<!doctype html><meta charset=utf-8><body><div id="app"></div><pre></pre><script type="module" src="/app.js"></script>'
      );
    }
  });
  const profile = await mkdtemp(join(tmpdir(), "hao-chat-search-browser-"));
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
      `--user-data-dir=${profile}`,
      "--virtual-time-budget=5000",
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
    if (!raw) throw new Error(`Missing fixture result: ${stdout.slice(0, 500)}`);
    return JSON.parse(raw);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true });
  }
}

const fixtureSource = `
  import React, { useRef } from "react";
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import "./src/test-setup.ts";
  import i18n from "i18next";
  import { ChatSearchBar } from "./src/components/ChatSearchBar.tsx";
  import { MessageRevisionOverlay } from "./src/components/MessageRevisionOverlay.tsx";
  import { MarkdownContent } from "./src/components/MarkdownContent.tsx";
  import { useChatSearch } from "./src/use-chat-search.ts";

  const h = React.createElement;
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const key = (init) => new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  const makeMsg = (id, content, senderType = "bot") => ({
    id, channelId: "ch1", senderType, senderBotId: senderType === "bot" ? "bot1" : undefined,
    content, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), status: "done", attachments: [],
  });
  const messages = [
    makeMsg("m1", "Alpha beta alpha", "user"),
    makeMsg("m2", "**Alpha** code", "bot"),
    makeMsg("m3", "ş dotted İ **Mixed** case" + String.fromCharCode(10, 10) + "next paragraph", "bot"),
    makeMsg("m4", "ALPHA final", "bot"),
  ];

  const writeCalls = [];
  const locates = [];
  const otherActions = [];
  let finishWrite;
  let rejectWrite;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: (text) => {
      writeCalls.push(text);
      return new Promise((resolve, reject) => {
        finishWrite = resolve;
        rejectWrite = reject;
      });
    } },
  });

  function SearchHost({ channel }) {
    const scrollRef = useRef(null);
    const chatSearch = useChatSearch({
      visibleChatId: channel,
      loadedChannelId: channel,
      scrollRef,
      onLocate: ({ row, range }) => {
        locates.push([row.dataset.msgId, range.startOffset, range.toString()]);
      },
    });
    return h("div", { className: "chat-stage", style: { position: "relative", height: "200px" } },
      h(ChatSearchBar, { ...chatSearch, partialScope: true }),
      h("div", { ref: scrollRef, style: { height: "200px", overflowY: "auto" } },
        messages.map(m => h("div", { key: m.id, "data-msg-id": m.id, className: "msg-row" },
          h("div", { className: "msg-bot-text" }, h(MarkdownContent, { content: m.content }))
        ))
      ),
      h(MessageRevisionOverlay, {
        key: "overlay-1",
        channelId: "ch1",
        channelCreatedAt: "2026-01-01T00:00:00.000Z",
        messages,
        scrollContainerRef: scrollRef,
        inspectedRevision: null,
        onCloseInspectedRevision: () => {},
        onSideChat: () => otherActions.push("side chat"),
        onQuoteSelection: (_, text) => otherActions.push(text),
        onMoveQuestionToComposer: () => {},
        onMessageUpdated: () => {},
        onRevertRevision: async () => {},
        onNotify: (text) => otherActions.push(text),
      }),
      h("textarea", { id: "composer", defaultValue: "draft text" }),
      h("div", { className: "monaco-editor" }, h("input", { id: "monaco-input" })),
      h("div", { className: "term-dock" }, h("input", { id: "terminal-input" })),
      h("div", { className: "browser-pane" }, h("input", { id: "browser-input" })),
      h("div", { contentEditable: true }, h("span", { id: "editable" }, "Rich text")),
    );
  }

  const rootEl = document.querySelector("#app");
  const root = createRoot(rootEl);

  async function run() {
    const result = {};
    const render = (channel) => flushSync(() => root.render(h(SearchHost, { channel })));
    const bar = () => document.querySelector(".chat-search-bar");
    const input = () => document.querySelector(".chat-search-input");
    const count = () => document.querySelector(".chat-search-count")?.textContent.trim();
    const allHighlights = () => CSS.highlights.get("msg-search-match");
    const activeHighlight = () => CSS.highlights.get("msg-search-current-match");
    const cleared = () => !allHighlights() && !activeHighlight() && !document.querySelector("[data-chat-search-current]");
    const send = (target, init) => {
      const event = key(init);
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const find = (target = document.activeElement) => send(target, { key: "f", ctrlKey: true });
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    const query = async (text) => {
      setter.call(input(), text);
      input().dispatchEvent(new Event("input", { bubbles: true }));
      await sleep(60);
    };

    render("ch1");
    result.yielded = ["monaco-input", "terminal-input", "browser-input", "editable"].map((id) => {
      const el = document.getElementById(id);
      return !find(el);
    });
    const composer = document.getElementById("composer");
    composer.focus();
    composer.setSelectionRange(0, 5);
    result.ctrlKUntouched = !send(composer, { key: "k", ctrlKey: true });
    result.composerOpens = find(composer);
    await sleep(100);
    result.focusesSearch = document.activeElement === input() && input().value === "";
    await query("alpha");
    result.countAlpha = count();
    result.highlights = allHighlights()?.size;
    result.scopeHintVisible = Boolean(document.querySelector(".chat-search-scope-note"));

    send(input(), { key: "Enter" });
    await sleep(60);
    result.afterEnter = count();
    result.secondOccurrence = locates.at(-1);
    send(input(), { key: "Enter", shiftKey: true });
    await sleep(60);
    result.afterShiftEnter = count();
    send(input(), { key: "ArrowUp" });
    await sleep(60);
    result.afterWrap = count();
    bar().querySelector(".chat-search-nav-btn + .chat-search-nav-btn").click();
    await sleep(60);
    result.afterNextButton = count();
    send(input(), { key: "Enter" });
    send(input(), { key: "Enter" });
    await sleep(60);
    const locatedBeforeStreaming = locates.length;
    const activeText = document.querySelector('[data-msg-id="m2"] strong').firstChild;
    activeText.data = "ALPHA";
    await sleep(100);
    result.preservesStreamingHit = count() === "3 / 4" && locates.length === locatedBeforeStreaming;
    activeText.data = "Alpha";

    await query("mixed case");
    result.inlineRange = locates.at(-1);
    await query("casenext");
    result.noMatchText = count();
    await query("mixed");
    result.unicodeOffset = locates.at(-1);
    send(input(), { key: "Escape", isComposing: true });
    result.compositionEscapePreserved = !!bar();
    send(input(), { key: "Escape" });
    await sleep(60);
    result.closedOnEsc = !bar() && cleared();
    result.restoredComposer = document.activeElement === composer && composer.value === "draft text";

    send(composer, { key: "f", metaKey: true });
    await sleep(60);
    result.cmdFOpens = !!bar();
    await query("alpha");
    input().setSelectionRange(1, 2);
    result.repeatFindPrevented = find(input());
    await sleep(60);
    result.refocusesExistingQuery = input().selectionStart === 0 && input().selectionEnd === 5;
    window.dispatchEvent(new Event("blur"));
    await sleep(60);
    result.clearedOnBlur = !bar() && cleared();

    find(composer);
    await sleep(60);
    await query("alpha");
    render("ch2");
    result.clearedOnSwitch = !bar() && cleared();
    find(composer);
    await sleep(60);
    const highlightDescriptor = Object.getOwnPropertyDescriptor(window, "Highlight");
    Object.defineProperty(window, "Highlight", { configurable: true, value: undefined });
    const firstRow = document.querySelector('[data-msg-id="m1"]');
    const firstText = firstRow.querySelector("p").firstChild;
    await query("alpha");
    result.fallback = count() === "1 / 4" && firstRow.matches("[data-chat-search-match]") &&
      firstRow.querySelector("p").firstChild === firstText;
    firstText.data = "Alpha streamed";
    await sleep(100);
    result.updatedFromDom = count() === "1 / 3";
    send(input(), { key: "Escape" });
    await sleep(60);
    result.cleanedFallback = !document.querySelector("[data-chat-search-match], [data-chat-search-current]") &&
      firstRow.querySelector("p").firstChild === firstText;
    Object.defineProperty(window, "Highlight", highlightDescriptor);

    await i18n.changeLanguage("zh-CN");
    const row = document.querySelector('[data-msg-id="m2"]');
    const select = (node, start, end) => {
      const range = document.createRange();
      if (start === undefined) range.selectNodeContents(node);
      else {
        range.setStart(node, start);
        range.setEnd(node, end);
      }
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      node.parentElement.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    };
    const button = () => document.querySelector(".msg-selection-toolbar .msg-selection-btn");
    const target = row.querySelector(".msg-bot-text p").lastChild;
    select(target, 0, target.length);
    await sleep(60);
    result.firstButtonLabel = button()?.textContent.trim();
    const mdEvt = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    button()?.dispatchEvent(mdEvt);
    result.mousedownPrevented = mdEvt.defaultPrevented;
    button()?.click();
    select(firstText, 0, 5);
    await sleep(60);
    finishWrite();
    await sleep(950);
    result.newSelectionSurvivesEarlierCopy = getSelection().toString() === "Alpha" &&
      button()?.textContent.trim() === "复制";

    button()?.click();
    rejectWrite();
    await sleep(60);
    result.failedCopyKeepsToolbar = getSelection().toString() === "Alpha" &&
      button()?.textContent.trim() === "复制";
    button()?.click();
    finishWrite();
    await sleep(60);
    result.copiedLabel = button()?.textContent.trim();
    await sleep(950);
    result.toolbarDismissedAfterCopy = !button() && getSelection().toString() === "Alpha";
    result.clipboardWrites = writeCalls;
    result.otherActions = otherActions;

    find(composer);
    await sleep(60);
    result.prefillsFromChatSelection = input()?.value === "Alpha";
    root.unmount();
    result.clearedOnUnmount = cleared() && !find(document.body);

    return result;
  }

  run().then(res => {
    document.querySelector("pre").textContent = JSON.stringify(res);
  }).catch(err => {
    document.querySelector("pre").textContent = JSON.stringify({ error: String(err && err.stack || err) });
  });
`;

it("verifies Ctrl+F chat search navigation, Esc cleanup, and selection Copy button in a real browser", async (context) => {
  if (!chrome) return context.skip("Chromium not found; set CHROME_BIN to run chat search browser tests.");
  const res = await runFixture(fixtureSource);
  expect(res.error).toBeUndefined();
  expect(res).toEqual({
    yielded: [true, true, true, true],
    ctrlKUntouched: true,
    composerOpens: true,
    focusesSearch: true,
    countAlpha: "1 / 4",
    highlights: 4,
    scopeHintVisible: true,
    afterEnter: "2 / 4",
    secondOccurrence: ["m1", 11, "alpha"],
    afterShiftEnter: "1 / 4",
    afterWrap: "4 / 4",
    afterNextButton: "1 / 4",
    preservesStreamingHit: true,
    inlineRange: ["m3", 0, "Mixed case"],
    noMatchText: "无匹配",
    unicodeOffset: ["m3", 0, "Mixed"],
    compositionEscapePreserved: true,
    closedOnEsc: true,
    restoredComposer: true,
    cmdFOpens: true,
    repeatFindPrevented: true,
    refocusesExistingQuery: true,
    clearedOnBlur: true,
    clearedOnSwitch: true,
    fallback: true,
    updatedFromDom: true,
    cleanedFallback: true,
    firstButtonLabel: "复制",
    mousedownPrevented: true,
    newSelectionSurvivesEarlierCopy: true,
    failedCopyKeepsToolbar: true,
    copiedLabel: "已复制",
    toolbarDismissedAfterCopy: true,
    clipboardWrites: [" code", "Alpha", "Alpha"],
    otherActions: ["复制失败"],
    prefillsFromChatSelection: true,
    clearedOnUnmount: true,
  });
}, 60_000);
