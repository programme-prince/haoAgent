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
import { COMPOSER_COLLAPSED_STORAGE_KEY } from "./composer-collapse.ts";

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
  getSystemInfo: async () => ({ settings: { onboardingDismissed: true } }),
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

async function verifyComposer(container, root, draft) {
  const find = selector => document.querySelector(selector);
  const expand = () => find(".composer-collapsed-bar");
  const collapse = () => find(".composer-collapse-btn");
  const editor = () => find(".composer-prosemirror");
  const attachments = () => [...document.querySelectorAll(".composer-att-card")];
  const check = (condition, description) => {
    if (!condition) throw new Error(description);
  };
  const finishTransition = async () => {
    await paint();
    await Promise.all(find(".composer-card-shell").getAnimations().map(animation => animation.finished));
  };
  const switchSession = async name => {
    const group = [...document.querySelectorAll(".group-card")].find(button => button.textContent.includes(name));
    check(group, `Missing group ${name}`);
    group.click();
    await until(() => group.classList.contains("active"), `selected ${name}`);
    await paint();
  };
  const transfer = (name, type = "text/plain") => {
    const data = new DataTransfer();
    data.items.add(new File(["fixture"], name, { type }));
    return data;
  };
  const distanceFromBottom = () => container.scrollHeight - container.clientHeight - container.scrollTop;

  const approval = { id: "composer-approval", channelId: channel.id, botId: "lead", actionType: "shell",
    summary: "Composer approval fixture", detail: { toolName: "Shell" }, status: "pending", createdAt: date };
  emit(channel.id, { type: "approval.requested", approval });
  emit(channel.id, { type: "queue.updated", queue: [
    { id: "composer-queued", channelId: channel.id, content: "Composer queue fixture", attachments: [], createdAt: date },
  ] });
  emit(channel.id, { type: "message.created", message: { ...reply, id: "composer-stream" } });
  await until(() => find(".user-question-form"), "approval card");
  await until(() => find(".composer-queue-item"), "queue item");
  await until(() => find(".composer-foot"), "status footer");

  check(!expand(), "Composer should default to expanded");
  check(collapse().getBoundingClientRect().height >= 36, "Collapse target must be at least 36 px");
  container.scrollTop = container.scrollHeight;
  await paint();
  const expandedHeight = find(".composer-card").getBoundingClientRect().height;
  collapse().focus();
  collapse().click();
  await until(() => expand() && document.activeElement === expand(), "focus transferred to collapse bar");
  await finishTransition();
  const bar = expand().getBoundingClientRect();
  check(bar.height === 40 && expandedHeight > bar.height, "Collapsed composer should reclaim conversation space");
  await until(() => distanceFromBottom() <= 2, "collapse tail follow");
  check(find(".composer-card-slot").inert, "Collapsed controls should be removed from the focus order");
  check(find(".user-question-form").getBoundingClientRect().bottom <= bar.top, "Approval should remain above the composer");
  check(find(".composer-queue-item").getBoundingClientRect().bottom <= bar.top, "Queue should remain above the composer");
  check(find(".composer-foot").getBoundingClientRect().top >= bar.bottom, "Footer should remain below the composer");
  check(expand().textContent.includes(draft), "Collapsed bar should show the active draft");

  expand().dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer("paste.txt"), bubbles: true, cancelable: true }));
  await until(() => !expand() && document.activeElement === editor() && attachments().length === 1, "collapsed file paste");
  await finishTransition();
  await until(() => distanceFromBottom() <= 2, "expand tail follow");
  check(getComputedStyle(find(".composer-card-slot")).overflow === "visible", "Expanded composer must let popovers extend past its bounds");

  collapse().click();
  await until(() => expand() && expand().querySelector(".composer-collapsed-pending"), "pending draft and attachment");
  await switchSession(children[0].name);
  check(expand() && !expand().querySelector(".composer-collapsed-pending"), "Draft and files must not appear in another session");
  check(attachments().length === 0, "Another session must have no pending attachment");
  await switchSession(channel.name);
  check(expand() && attachments().length === 1, "Switching back must restore the pending file");

  const data = transfer("drop.txt");
  container.dispatchEvent(new DragEvent("dragenter", { dataTransfer: data, bubbles: true, cancelable: true }));
  await paint();
  check(expand(), "A file drag outside the composer must not open it");
  const shell = find(".composer-card-shell");
  expand().dispatchEvent(new DragEvent("dragenter", { dataTransfer: data, bubbles: true, cancelable: true }));
  await until(() => !expand(), "file drag into the collapsed composer");
  shell.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
  await until(() => attachments().length === 2, "one attachment added per paste and drop");
  check(editor().textContent === draft, "Draft must survive the round trip");

  collapse().click();
  await until(() => expand(), "composer ready for focus shortcut");
  const modKey = /Mac/i.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  expand().dispatchEvent(new KeyboardEvent("keydown", { key: "l", ...modKey, bubbles: true, cancelable: true }));
  await until(() => !expand() && document.activeElement === editor(), "focus shortcut opens composer");

  collapse().click();
  await until(() => expand(), "composer ready for approval notification");
  emit(channel.id, { type: "notification.created", notification: {
    id: "composer-notification", channelId: channel.id, botId: approval.botId, kind: "approval_requested",
    priority: "normal", title: approval.summary, body: "", refId: approval.id,
    actionable: true, meta: {}, createdAt: date, readAt: date, resolvedAt: "",
  } });
  await until(() => find(".rail-btn .rail-badge"), "pending notification badge");
  find(".rail-btn:has(.rail-badge)").click();
  await until(() => find(".notif-item-actions button"), "approval notification shortcut");
  find(".notif-item-actions button").click();
  await until(() => !expand() && find(".user-question-form"), "notification reopens composer and selects the approval");

  collapse().click();
  await until(() => localStorage.getItem(COMPOSER_COLLAPSED_STORAGE_KEY) === "1", "persisted closed preference");
  root.unmount();
  createRoot(find("#root")).render(React.createElement(App));
  await until(() => expand(), "restored folded composer on App remount");
}

async function run() {
  localStorage.setItem(WORKSPACE_TABS_STORAGE_KEY, JSON.stringify({ openTabIds: [channel.id], activeChannelId: channel.id }));
  const root = createRoot(document.querySelector("#root"));
  root.render(React.createElement(App));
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
  const { scrollHeight, clientHeight } = container;
  await verifyComposer(container, root, typed);
  return { typed, input, tick, historyCount, railCount, scrollHeld, prependDrift, counts,
    streamOrder, completedEditVisible, dispatchProgressVisible,
    scrollable: scrollHeight > clientHeight,
    scrollHeight, clientHeight,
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
