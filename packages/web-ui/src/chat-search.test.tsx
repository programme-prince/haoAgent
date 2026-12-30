import "./test-setup.js";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "i18next";
import { describe, expect, it } from "vitest";
import zhCNEditor from "./locales/zh-CN/editor.json";
import enUSEditor from "./locales/en-US/editor.json";
import {
  findCaseInsensitiveRanges,
  isFindShortcut,
  shouldYieldFindShortcut,
} from "./chat-search.js";
import { ChatSearchBar } from "./components/ChatSearchBar.js";

describe("chat-search helpers", () => {
  it("finds case-insensitive non-overlapping ranges and handles empty query", () => {
    expect(findCaseInsensitiveRanges("Hello HELLO hello", "heLLo")).toEqual([
      [0, 5],
      [6, 11],
      [12, 17],
    ]);
    expect(findCaseInsensitiveRanges("abcabc", "abcabcx")).toEqual([]);
    expect(findCaseInsensitiveRanges("aaaa", "aa")).toEqual([
      [0, 2],
      [2, 4],
    ]);
    expect(findCaseInsensitiveRanges("内容 内容", "内容")).toEqual([
      [0, 2],
      [3, 5],
    ]);
    expect(findCaseInsensitiveRanges("abc", "   ")).toEqual([]);
    expect(findCaseInsensitiveRanges("İ [SIGMA] σς", "[sigma]")).toEqual([[2, 9]]);
    expect(findCaseInsensitiveRanges("Σσς", "σ")).toEqual([[0, 1], [1, 2], [2, 3]]);
  });

  it("recognizes Ctrl+F or Cmd+F without Shift/Alt", () => {
    expect(isFindShortcut({ key: "f", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })).toBe(true);
    expect(isFindShortcut({ key: "F", ctrlKey: false, metaKey: true, shiftKey: false, altKey: false })).toBe(true);
    expect(isFindShortcut({ key: "f", ctrlKey: true, metaKey: false, shiftKey: true, altKey: false })).toBe(false);
    expect(isFindShortcut({ key: "f", ctrlKey: true, metaKey: false, shiftKey: false, altKey: true })).toBe(false);
    expect(isFindShortcut({ key: "g", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })).toBe(false);
    expect(isFindShortcut({ key: "f", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false })).toBe(false);
  });

  it("yields Ctrl+F safely in non-DOM and non-matching targets", () => {
    expect(shouldYieldFindShortcut(null)).toBe(false);
    expect(shouldYieldFindShortcut({} as EventTarget)).toBe(false);
  });

});

describe("ChatSearchBar rendering and i18n", () => {
  it("renders count, prev/next and close buttons in Chinese and English", async () => {
    const markup = renderToStaticMarkup(
      <ChatSearchBar
        open={true}
        query="keyword"
        current={2}
        total={5}
        onQueryChange={() => {}}
        onNext={() => {}}
        onPrev={() => {}}
        onClose={() => {}}
      />
    );
    expect(markup).toContain("chat-search-bar");
    expect(markup).toContain("2 / 5");
    expect(markup).toContain(zhCNEditor.chatSearch.prev);
    expect(markup).toContain(zhCNEditor.chatSearch.next);

    expect(zhCNEditor.chatSearch.noMatches).toBe("无匹配");
    expect(enUSEditor.chatSearch.noMatches).toBe("No matches");
    expect(zhCNEditor.revision.toolbar.copy).toBe("复制");
    expect(enUSEditor.revision.toolbar.copy).toBe("Copy");
    expect(zhCNEditor.revision.toolbar.copied).toBe("已复制");
    expect(enUSEditor.revision.toolbar.copied).toBe("Copied");
  });

  it("renders no-matches hint when total is zero and hides when closed", () => {
    const html = renderToStaticMarkup(
      <ChatSearchBar
        open={true}
        query="zzz"
        current={0}
        total={0}
        onQueryChange={() => {}}
        onNext={() => {}}
        onPrev={() => {}}
        onClose={() => {}}
      />
    );
    expect(html).toContain("无匹配");
    const closed = renderToStaticMarkup(
      <ChatSearchBar
        open={false}
        query="zzz"
        current={0}
        total={0}
        onQueryChange={() => {}}
        onNext={() => {}}
        onPrev={() => {}}
        onClose={() => {}}
      />
    );
    expect(closed).toBe("");
    expect(i18n.isInitialized).toBe(true);
  });

  it("keeps zh/en chatSearch keys structurally identical", () => {
    expect(Object.keys(zhCNEditor.chatSearch).sort()).toEqual(Object.keys(enUSEditor.chatSearch).sort());
    expect(Object.keys(zhCNEditor.revision.toolbar).sort()).toEqual(
      Object.keys(enUSEditor.revision.toolbar).sort()
    );
  });
});
