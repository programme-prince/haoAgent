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
  import React, { useRef, useState } from "react";
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import "./src/test-setup.ts";
  import i18n from "i18next";
  import { ChatSearchBar } from "./src/components/ChatSearchBar.tsx";
  import { MessageRevisionOverlay } from "./src/components/MessageRevisionOverlay.tsx";
  import { MarkdownContent } from "./src/components/MarkdownContent.tsx";
  import {
    applyChatSearchHighlights,
    clearChatSearchHighlights,
    isFindShortcut,
    shouldYieldFindShortcut,
  } from "./src/chat-search.ts";

  const h = React.createElement;
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const key = (init) => new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  const makeMsg = (id, content, senderType = "bot") => ({
    id, channelId: "ch1", senderType, senderBotId: senderType === "bot" ? "bot1" : undefined,
    content, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), status: "done", attachments: [],
  });
  const messages = [
    makeMsg("m1", "Alpha beta gamma", "user"),
    makeMsg("m2", "**Alpha** code", "bot"),
    makeMsg("m3", "Nothing here", "bot"),
    makeMsg("m4", "ALPHA final", "bot"),
  ];

  let writeCalls = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (t) => { writeCalls.push(t); } },
  });

  function SearchHost() {
    const [query, setQuery] = useState("");
    const [open, setOpen] = useState(false);
    const [index, setIndex] = useState(0);
    const [total, setTotal] = useState(0);
    const scrollRef = useRef(null);
    const highlightRef = useRef(null);

    React.useEffect(() => {
      const onKey = (e) => {
        if (!isFindShortcut(e) || shouldYieldFindShortcut(e.target)) return;
        e.preventDefault();
        setOpen(true);
      };
      window.addEventListener("keydown", onKey, true);
      return () => window.removeEventListener("keydown", onKey, true);
    }, []);

    React.useEffect(() => {
      if (!open || !scrollRef.current) return;
      const prev = highlightRef.current;
      highlightRef.current = null;
      prev?.clear();
      clearChatSearchHighlights(scrollRef.current);
      const matches = query.trim()
        ? Array.from(scrollRef.current.querySelectorAll("[data-msg-id]")).filter(el =>
            (el.textContent || "").toLowerCase().includes(query.trim().toLowerCase())
          ).map(el => ({ messageId: el.dataset.msgId, count: 1 }))
        : [];
      const nextIndex = matches.length === 0 ? -1 : Math.min(Math.max(0, index), matches.length - 1);
      const activeId = nextIndex >= 0 && matches[nextIndex] ? matches[nextIndex].messageId : null;
      const hnd = applyChatSearchHighlights(scrollRef.current, query, activeId, 0);
      highlightRef.current = hnd;
      setTotal(hnd.matches.length);
      if (nextIndex !== index) setIndex(nextIndex);
    }, [open, query, index]);

    return h("div", { className: "chat-stage", style: { position: "relative", height: "200px" } },
      h(ChatSearchBar, {
        open, query,
        current: index >= 0 ? index + 1 : 0,
        total,
        onQueryChange: setQuery,
        onNext: () => setIndex(i => (i + 1) % Math.max(1, highlightRef.current?.matches.length ?? 1)),
        onPrev: () => setIndex(i => Math.max(0, i - 1)),
        onClose: () => {
          highlightRef.current?.clear();
          highlightRef.current = null;
          clearChatSearchHighlights(scrollRef.current);
          setOpen(false);
          setQuery("");
          setIndex(0);
        },
      }),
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
        onSideChat: () => {},
        onQuoteSelection: () => {},
        onMoveQuestionToComposer: () => {},
        onMessageUpdated: () => {},
        onRevertRevision: async () => {},
        onNotify: () => {},
      }),
      h("div", { className: "monaco-editor" }, h("input", { id: "monaco-input", defaultValue: "alpha" })),
    );
  }

  const rootEl = document.querySelector("#app");
  const root = createRoot(rootEl);

  async function run() {
    const result = {};
    flushSync(() => root.render(h(SearchHost)));

    // 1. Ctrl+F opens search, Monaco Ctrl+F is left to Monaco.
    window.dispatchEvent(key({ key: "f", ctrlKey: true }));
    await sleep(120);
    result.ctrlFOpens = !!document.querySelector(".chat-search-bar");
    const input = document.querySelector(".chat-search-input");

    // Type alpha -> matches m1, m2, m4 (3 message groups).
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "alpha");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(120);
    result.countAlpha = document.querySelector(".chat-search-count").textContent.trim();
    result.caseInsensitiveMatches = result.countAlpha === "1 / 3";

    // Enter -> next.
    input.dispatchEvent(key({ key: "Enter" }));
    await sleep(50);
    result.afterEnter = document.querySelector(".chat-search-count").textContent.trim();

    // Shift+Enter -> prev.
    input.dispatchEvent(key({ key: "Enter", shiftKey: true }));
    await sleep(50);
    result.afterShiftEnter = document.querySelector(".chat-search-count").textContent.trim();

    // Arrow buttons navigate.
    document.querySelector('[aria-label="' + (await import("./src/locales/zh-CN/editor.json")).default.chatSearch.next + '"]').click();
    await sleep(50);
    result.afterNextButton = document.querySelector(".chat-search-count").textContent.trim();

    // No match -> localized empty label, Esc clears highlights.
    setter.call(input, "zzzznotfound");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(150);
    result.noMatchText = document.querySelector(".chat-search-count").textContent.trim();

    setter.call(input, "alpha");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(150);
    const activeHighlights = (window.CSS && CSS.highlights && CSS.highlights.get("msg-search-match"))
      ? CSS.highlights.get("msg-search-match").size
      : document.querySelectorAll("mark.msg-search-mark").length;
    result.highlightedBeforeEsc = activeHighlights > 0 && document.querySelectorAll(".msg-search-current").length === 1;
    input.dispatchEvent(key({ key: "Escape" }));
    await sleep(80);
    result.closedOnEsc = !document.querySelector(".chat-search-bar");
    result.clearedOnEsc =
      document.querySelectorAll("mark.msg-search-mark, .msg-search-current").length === 0 &&
      !(window.CSS && CSS.highlights && CSS.highlights.get("msg-search-match"));

    // Cmd+F (metaKey) reopens, and Ctrl+F inside Monaco yields to the editor.
    window.dispatchEvent(key({ key: "f", metaKey: true }));
    await sleep(80);
    result.cmdFOpens = !!document.querySelector(".chat-search-bar");
    const monacoInput = document.querySelector("#monaco-input");
    monacoInput.focus();
    const monacoEvt = key({ key: "f", ctrlKey: true });
    monacoInput.dispatchEvent(monacoEvt);
    await sleep(50);
    result.monacoCtrlFNotPrevented = !monacoEvt.defaultPrevented;

    // 2. Selection toolbar Copy button.
    await i18n.changeLanguage("zh-CN");
    await sleep(40);
    const row = document.querySelector('[data-msg-id="m2"]');
    const target = row.querySelector(".msg-bot-text");
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(target);
    sel.removeAllRanges();
    sel.addRange(range);
    row.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    await sleep(80);

    const toolbar = document.querySelector(".msg-selection-toolbar");
    result.toolbarExists = !!toolbar;
    const copyBtn = toolbar?.querySelector(".msg-selection-btn");
    result.firstButtonLabel = copyBtn?.textContent?.trim();
    // mousedown preventDefault prevents native selection collapse on click
    const mdEvt = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    copyBtn?.dispatchEvent(mdEvt);
    result.mousedownPrevented = mdEvt.defaultPrevented;
    copyBtn?.click();
    await sleep(60);
    result.copiedLabel = copyBtn?.textContent?.trim();
    result.clipboardWrites = writeCalls;
    await sleep(1050);
    result.toolbarDismissedAfterCopy = !document.querySelector(".msg-selection-toolbar") || !window.getSelection()?.toString();

    // English labels
    result.enCopy = (await import("./src/locales/en-US/editor.json")).default.revision.toolbar.copy;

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
  expect(res.ctrlFOpens).toBe(true);
  expect(res.caseInsensitiveMatches).toBe(true);
  expect(res.countAlpha).toBe("1 / 3");
  expect(res.afterEnter).toBe("2 / 3");
  expect(res.afterShiftEnter).toBe("1 / 3");
  expect(res.afterNextButton).toBe("2 / 3");
  expect(res.noMatchText).toBe("无匹配");
  expect(res.highlightedBeforeEsc).toBe(true);
  expect(res.closedOnEsc).toBe(true);
  expect(res.clearedOnEsc).toBe(true);
  expect(res.cmdFOpens).toBe(true);
  expect(res.monacoCtrlFNotPrevented).toBe(true);
  expect(res.toolbarExists).toBe(true);
  expect(res.firstButtonLabel).toContain("复制");
  expect(res.mousedownPrevented).toBe(true);
  expect(res.copiedLabel).toContain("已复制");
  expect(res.clipboardWrites).toEqual(["Alpha code"]);
  expect(res.toolbarDismissedAfterCopy).toBe(true);
  expect(res.enCopy).toBe("Copy");
}, 60_000);
