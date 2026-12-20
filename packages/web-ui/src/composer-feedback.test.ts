import { describe, expect, it } from "vitest";
import {
  applyFeedback,
  DISMISS_THRESHOLD,
  filterSuggestions,
  isSuppressed,
  parseFeedback,
  pruneFeedback,
} from "./composer-feedback.js";

describe("composer suggestion feedback", () => {
  it("suppresses suggestions dismissed twice and never accepted", () => {
    let map = applyFeedback({}, "跑一下单测", "dismissed");
    expect(isSuppressed(map, "跑一下单测")).toBe(false);
    map = applyFeedback(map, "跑一下单测", "dismissed");
    expect(isSuppressed(map, "跑一下单测")).toBe(true);
    // 一旦被采纳过就不再因忽略而隐藏。
    map = applyFeedback(map, "跑一下单测", "accepted");
    expect(isSuppressed(map, "跑一下单测")).toBe(false);
    expect(map["跑一下单测"]).toEqual({ accepted: 1, dismissed: DISMISS_THRESHOLD, lastSeen: expect.any(Number) });
  });

  it("normalizes whitespace and filters hidden suggestions", () => {
    let map = applyFeedback({}, " 跑一下  单测 ", "dismissed");
    map = applyFeedback(map, "跑一下 单测", "dismissed");
    map = applyFeedback(map, "同步到 GitHub", "dismissed");
    expect(isSuppressed(map, "跑一下 单测")).toBe(true);
    expect(filterSuggestions(map, [
      { text: "跑一下 单测", reason: "" },
      { text: "同步到 GitHub", reason: "" },
      { text: "整理成反馈草稿", reason: "" },
    ])).toEqual([{ text: "同步到 GitHub", reason: "" }, { text: "整理成反馈草稿", reason: "" }]);
  });

  it("survives corrupt or hostile stored data", () => {
    expect(parseFeedback(null)).toEqual({});
    expect(parseFeedback("not json")).toEqual({});
    expect(parseFeedback("[]")).toEqual({});
    expect(parseFeedback(JSON.stringify({
      "ok": { accepted: 2, dismissed: -1, lastSeen: 5 },
      "bad": { accepted: "x", dismissed: null },
      "": { accepted: 1 },
      "nested": "string",
    }))).toEqual({
      ok: { accepted: 2, dismissed: 0, lastSeen: 5 },
      bad: { accepted: 0, dismissed: 0, lastSeen: 0 },
    });
  });

  it("evicts the least recently seen entries when over capacity", () => {
    let map = applyFeedback({}, "old", "dismissed", 1);
    map = applyFeedback(map, "new", "dismissed", 2);
    const pruned = pruneFeedback(map, 1);
    expect(Object.keys(pruned)).toEqual(["new"]);
    // 超过上限后自动淘汰，不需要显式调用。
    let big = {};
    for (let i = 0; i < 205; i++) big = applyFeedback(big, `s${i}`, "dismissed", i);
    expect(Object.keys(big)).toHaveLength(200);
  });
});
