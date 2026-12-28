import React from "react";
import { createRoot } from "react-dom/client";
import "./test-setup.ts";
import "./tokens.css";
import "./styles.css";
import "./settings-panels.css";
import "./bgfx/bgfx.css";
import "./claude-theme.css";
import { api } from "./api.ts";
import { App } from "./App.tsx";
import { WORKSPACE_TABS_STORAGE_KEY } from "./tab-utils.ts";

const metrics = window.chatBenchmark = { app: 0, list: 0, markdown: 0, composer: 0, rowRects: 0, dateFormats: 0, dateFormatMs: 0 };
const getRect = Element.prototype.getBoundingClientRect;
Element.prototype.getBoundingClientRect = function () {
  if (this.hasAttribute("data-msg-id")) metrics.rowRects++;
  return getRect.call(this);
};
Intl.DateTimeFormat = new Proxy(Intl.DateTimeFormat, {
  construct(target, args) {
    const start = performance.now();
    const formatter = Reflect.construct(target, args);
    metrics.dateFormats++;
    metrics.dateFormatMs += performance.now() - start;
    return formatter;
  },
});

const date = "2026-12-28T01:00:00Z";
const channel = { id: "main", name: "Concurrency fixture", type: "group", memberBotIds: [], createdAt: date, updatedAt: date };
const children = Array.from({ length: 4 }, (_, index) => ({ ...channel, id: `task-${index}`, name: `Task ${index}` }));
const row = (index, channelId = channel.id) => ({
  id: `m${String(index).padStart(5, "0")}`, channelId, senderType: index % 2 ? "bot" : "user",
  senderBotId: index % 2 ? "lead" : undefined, status: "done", createdAt: date, updatedAt: date,
  content: index % 2 ? `Answer ${index}\n\n- **Result** with a paragraph of text.\n\n\`\`\`js\nconst value = ${index};\n\`\`\`` : `Question ${index}`,
  thought: "", attachments: [], blocks: [], toolCalls: [],
});
const history = Array.from({ length: 1212 }, (_, index) => row(index + 2));
const reply = { ...row(1215), content: "", status: "streaming" };

let socket;
window.WebSocket = class {
  constructor() { socket = this; setTimeout(() => this.onopen()); }
  send() {}
  close() {}
};
const emit = (channelId, event) => socket.onmessage({ data: JSON.stringify({ channelId, timestamp: date, event }) });

Object.assign(api, {
  listBots: async () => ({ bots: [] }),
  listChannels: async () => ({ projects: [], channels: [channel, ...children] }),
  listArchivedChannels: async () => ({ channels: [] }),
  getRuntimesHealth: async () => ({ runtimes: [] }),
  getSystemInfo: async () => ({ settings: {} }),
  listMcpServers: async () => ({ servers: [] }),
  listOffers: async () => ({ offers: [] }),
  listPendingApprovals: async () => ({ approvals: [] }),
  listNotifications: async () => ({ notifications: [] }),
  listChannelQueue: async () => ({ queue: [] }),
  getChannelStats: async () => ({}),
  listMessages: async (id, options) => id !== channel.id ? { messages: [] } : options?.before
    ? { messages: [row(0), row(1)], hasMore: false }
    : { messages: [...history, reply], hasMore: true },
  gitWorkspace: async () => ({ hasGit: false }),
});

const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
const paint = async () => { await frame(); await frame(); };
const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const checkpoint = (state, details = {}) => fetch("/fixture-progress", { method: "POST", body: JSON.stringify({ state, ...metrics, ...details }) });
async function until(predicate, state) {
  const deadline = performance.now() + 8000;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error(`Chat fixture did not reach ${state}`);
    await wait(25);
  }
}
function percentile(samples, p) {
  return Math.round([...samples].sort((a, b) => a - b)[Math.ceil(samples.length * p) - 1] * 10) / 10;
}

async function run() {
  localStorage.setItem(WORKSPACE_TABS_STORAGE_KEY, JSON.stringify({ openTabIds: [channel.id], activeChannelId: channel.id }));
  createRoot(document.querySelector("#root")).render(React.createElement(App));
  const chat = () => document.querySelector(".canvas-scroll");
  await until(() => chat()?.querySelector('[data-msg-id="m01215"]') && document.querySelector(".tiptap"), "loaded history");
  void checkpoint("loaded", { scrollHeight: chat().scrollHeight, clientHeight: chat().clientHeight });
  await document.fonts.ready;
  await wait(400);
  const editor = document.querySelector(".tiptap");
  const container = chat();
  const renderStart = { ...metrics };
  const longTasks = [];
  const observer = new PerformanceObserver(list => longTasks.push(...list.getEntries().map(entry => entry.duration)));
  observer.observe({ type: "longtask" });
  let tick = 0;
  let expected = "";
  const initialText = "\`\`\`js\n";
  emit(channel.id, { type: "message.delta", messageId: reply.id, delta: initialText });
  const timer = setInterval(() => {
    const piece = `// ${tick++}\n`;
    expected += piece;
    emit(channel.id, { type: "message.delta", messageId: reply.id, delta: piece });
    children.forEach((child, index) => {
      emit(child.id, { type: "message.delta", messageId: child.id, delta: piece });
      if (tick % 4 === 0) emit(child.id, { type: "dispatch.progress", dispatchId: child.id,
        status: "running", activity: index % 2 ? "working" : "thinking", pendingApprovals: 0, needsHumanInput: false });
    });
  }, 12);

  const inputTimes = [], scrollTimes = [];
  const typed = "concurrent input stays responsive";
  try {
    editor.focus({ preventScroll: true });
    for (const char of typed) {
      const start = performance.now();
      document.execCommand("insertText", false, char);
      await paint();
      inputTimes.push(performance.now() - start);
      // Let ProseMirror commit the synthetic key event before the next character.
      // The measured interval above still captures the event-to-paint latency.
      await wait(20);
    }
    void checkpoint("typed");
    for (let i = 0; i < 24; i++) {
      const start = performance.now();
      container.scrollTop = container.scrollHeight * (0.64 + i * 0.012);
      await paint();
      scrollTimes.push(performance.now() - start);
    }
  } finally {
    clearInterval(timer);
    observer.disconnect();
  }
  await wait(250);
  void checkpoint("scrolled", { scrollTop: container.scrollTop, scrollHeight: container.scrollHeight, clientHeight: container.clientHeight });
  const counts = Object.fromEntries(Object.entries(metrics).map(([key, value]) => [key, value - renderStart[key]]));
  const beforeDoneTop = container.scrollTop;
  const input = editor.textContent;
  const live = container.querySelector(`[data-msg-id="${reply.id}"]`);
  const tail = "// last delta\n";
  emit(channel.id, { type: "message.delta", messageId: reply.id, delta: tail + "\`\`\`" });
  emit(channel.id, { type: "message.done", messageId: reply.id, status: "done" });
  await until(() => live.querySelector("pre code")?.textContent === expected + tail, "final streamed code block");
  await paint();
  const scrollHeld = Math.abs(beforeDoneTop - container.scrollTop) < 2;
  const historyCount = container.querySelectorAll("[data-msg-id]").length;
  const railCount = document.querySelectorAll(".msg-jump-rail button").length;
  const loadEarlier = container.querySelector(".chat-load-earlier");
  const oldRow = container.querySelector('[data-msg-id="m00800"]');
  container.scrollTop += oldRow.getBoundingClientRect().top - container.getBoundingClientRect().top - 12;
  await paint();
  const beforePrepend = oldRow.getBoundingClientRect().top;
  const beforePrependScroll = container.scrollTop;
  loadEarlier.click();
  await until(() => container.querySelector('[data-msg-id="m00000"]'), "prepended history");
  await paint();
  const prependDrift = Math.abs(oldRow.getBoundingClientRect().top - beforePrepend);
  const afterPrependScroll = container.scrollTop;

  // Flush an alternating stream through App's real WebSocket handler. The
  // completed process must keep the same order after its disclosure is opened.
  const orderedReply = { ...row(9999), id: "stream-order-regression", content: "", status: "streaming" };
  emit(channel.id, { type: "message.created", message: orderedReply });
  emit(channel.id, { type: "message.thought", messageId: orderedReply.id, delta: "ORDER_THOUGHT_ONE" });
  emit(children[0].id, { type: "message.delta", messageId: "background", delta: "background" });
  emit(channel.id, { type: "message.delta", messageId: orderedReply.id, delta: "ORDER_TEXT_ONE" });
  emit(channel.id, { type: "message.thought", messageId: orderedReply.id, delta: "ORDER_THOUGHT_TWO" });
  emit(channel.id, { type: "message.delta", messageId: orderedReply.id, delta: "ORDER_TEXT_TWO" });
  emit(channel.id, { type: "message.done", messageId: orderedReply.id, status: "done" });
  const orderedRow = () => container.querySelector(`[data-msg-id="${orderedReply.id}"]`);
  await until(() => orderedRow()?.textContent.includes("ORDER_TEXT_TWO"), "alternating stream");
  orderedRow().querySelectorAll('.activity-summary-btn[aria-expanded="false"]').forEach(button => button.click());
  await paint();
  const streamOrder = [...orderedRow().querySelectorAll(".trace-row-preview, .trace-intermediate-note, .msg-timeline > .msg-bot-text")]
    .flatMap(element => element.textContent.match(/ORDER_[A-Z_]+/g) ?? []);

  emit(channel.id, { type: "message.updated", message: { ...row(800), content: "Edited completed message" } });
  await until(() => oldRow.textContent.includes("Edited completed message"), "completed message edit");
  const completedEditVisible = oldRow.textContent.includes("Edited completed message");

  const dispatchId = "late-visible-dispatch";
  emit(channel.id, { type: "dispatch.progress", dispatchId, status: "running", activity: "Cached activity" });
  const dispatchReply = { ...row(9997), blocks: [{ type: "bot_dispatch", dispatchId, kind: "sent",
    targetBotId: "lead", targetChannelId: children[0].id, status: "running" }] };
  emit(channel.id, { type: "message.created", message: dispatchReply });
  const dispatchRow = () => container.querySelector(`[data-msg-id="${dispatchReply.id}"]`);
  await until(() => dispatchRow()?.textContent.includes("Cached activity"), "cached dispatch progress");
  emit(channel.id, { type: "dispatch.progress", dispatchId, status: "running", activity: "Cached activity" });
  emit(children[1].id, { type: "dispatch.progress", dispatchId: "unrelated", status: "running", activity: "Unrelated activity" });
  emit(channel.id, { type: "dispatch.progress", dispatchId, status: "running", activity: "Updated activity" });
  await until(() => dispatchRow()?.textContent.includes("Updated activity"), "changed dispatch progress");
  const dispatchProgressVisible = !dispatchRow().textContent.includes("Unrelated activity");
  return { typed, input, tick, historyCount, railCount, scrollHeld, prependDrift, counts,
    streamOrder, completedEditVisible, dispatchProgressVisible,
    scrollable: container.scrollHeight > container.clientHeight,
    scrollHeight: container.scrollHeight, clientHeight: container.clientHeight,
    inputP95: percentile(inputTimes, 0.95), scrollP95: percentile(scrollTimes, 0.95), beforePrependScroll, afterPrependScroll,
    longTasks: longTasks.length, longTaskMs: longTasks.reduce((sum, duration) => sum + duration, 0) };
}

async function report() {
  let result;
  try { result = await run(); }
  catch (error) { result = { error: error.stack ?? String(error) }; }
  await fetch("/fixture-result", { method: "POST", body: JSON.stringify(result) });
}
void report();
