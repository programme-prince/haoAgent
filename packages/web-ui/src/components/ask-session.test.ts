import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearAskSession,
  loadAskHistory,
  loadAskSession,
  migrateAskSessions,
  removeAskHistoryItem,
  saveAskHistory,
  saveAskSession,
  upsertAskHistoryItem,
} from "./ask-session.js";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    key: (i: number) => [...values.keys()][i] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

const ask = {
  dialog: {
    messageId: "msg1", selectedText: "$x$", prefixContext: "", suffixContext: "",
    rect: { top: 10, bottom: 24, left: 20, width: 50 },
  },
  answerReply: "这是变量 $x$。", lastAskedInstruction: "这是什么意思？", instruction: "继续解释", compact: true,
};

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("sessionStorage", memoryStorage());
});
afterEach(() => vi.unstubAllGlobals());

it("restores the latest question, draft and compact state only for the same channel after restart", () => {
  saveAskSession("a", "first", { ...ask, answerReply: "旧回答" });
  saveAskSession("a", "first", ask);
  vi.stubGlobal("sessionStorage", memoryStorage());
  expect(loadAskSession("a", "first")).toEqual(ask);
  expect(loadAskSession("b", "first")).toBeNull();
  expect(loadAskSession("a", "recreated")).toBeNull();
  clearAskSession("a");
  expect(loadAskSession("a", "first")).toBeNull();
});

it("migrates inactive legacy tabs without overwriting newer answers or touching unrelated keys", () => {
  const legacy = JSON.stringify({ ...ask, answerReply: '{"mode":"answer","reply":"解释","patches":[]}' });
  saveAskSession("b", "first", ask);
  sessionStorage.setItem("other", "keep");
  for (const id of ["a", "b", "c"]) sessionStorage.setItem("haoagent:ask-popover:" + id, legacy);
  migrateAskSessions();
  expect(sessionStorage.length).toBe(1);
  expect(sessionStorage.getItem("other")).toBe("keep");
  expect(loadAskSession("a", "first")?.answerReply).toBe("解释");
  expect(loadAskSession("c", "first")?.answerReply).toBe("解释");
  expect(loadAskSession("b", "first")).toEqual(ask);
  saveAskSession("a", "first", null);
  migrateAskSessions();
  expect(loadAskSession("a", "first")).toBeNull();
});

it("ignores damaged data and retains a temporary draft if persistence fails", () => {
  localStorage.setItem("haoagent:ask-popover:broken", "{");
  expect(loadAskSession("broken", "first")).toBeNull();
  vi.stubGlobal("localStorage", { setItem: () => { throw new Error("storage disabled"); } });
  expect(saveAskSession("a", "first", ask)).toBe(false);
  migrateAskSessions();
  expect(loadAskSession("a", "first")).toEqual(ask);
});

it("persists multiple ask items per channel, upgrades legacy single entries, and supports deletion", () => {
  saveAskSession("multi", "first", ask);
  const upgraded = loadAskHistory("multi", "first");
  expect(upgraded.items).toHaveLength(1);
  expect(upgraded.compact).toBe(true);

  const first = { ...ask, id: "ask_1", lastAskedInstruction: "第一个问题", answerReply: "第一个回答" };
  const second = { ...ask, id: "ask_2", lastAskedInstruction: "第二个问题", answerReply: "第二个回答" };
  let items = upsertAskHistoryItem([], first);
  items = upsertAskHistoryItem(items, second);
  expect(saveAskHistory("multi", "first", { items, compact: false })).toBe(true);

  const restored = loadAskHistory("multi", "first");
  expect(restored.items.map((item) => item.id)).toEqual(["ask_2", "ask_1"]);
  expect(restored.items[1].answerReply).toBe("第一个回答");

  const afterRemove = removeAskHistoryItem(restored.items, "ask_2");
  saveAskHistory("multi", "first", { items: afterRemove, compact: false });
  expect(loadAskHistory("multi", "first").items.map((item) => item.id)).toEqual(["ask_1"]);
});
