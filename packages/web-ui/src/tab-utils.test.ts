import { describe, expect, it } from "vitest";
import {
  channelTabKey,
  computeClosableTabKeys,
  fileTabKey,
  orderWorkspaceTabs,
} from "./tab-utils.js";

describe("tab-utils", () => {
  it("orders pinned tabs before unpinned tabs while preserving relative order", () => {
    const items = [
      { key: channelTabKey("a") },
      { key: channelTabKey("b") },
      { key: fileTabKey("f1") },
      { key: channelTabKey("c") },
    ];
    const pinned = new Set([fileTabKey("f1"), channelTabKey("c")]);
    expect(orderWorkspaceTabs(items, pinned).map((x) => x.key)).toEqual([
      fileTabKey("f1"),
      channelTabKey("c"),
      channelTabKey("a"),
      channelTabKey("b"),
    ]);
  });

  it("computes closable tabs for others, left, right, and all while preserving pinned tabs", () => {
    const ordered = ["ch:p1", "ch:a", "ch:b", "ft:f1", "ch:c"];
    const pinned = new Set(["ch:p1"]);

    expect(computeClosableTabKeys(ordered, pinned, "others", "ch:b")).toEqual([
      "ch:a",
      "ft:f1",
      "ch:c",
    ]);
    expect(computeClosableTabKeys(ordered, pinned, "left", "ch:b")).toEqual(["ch:a"]);
    expect(computeClosableTabKeys(ordered, pinned, "right", "ch:b")).toEqual([
      "ft:f1",
      "ch:c",
    ]);
    expect(computeClosableTabKeys(ordered, pinned, "all")).toEqual([
      "ch:a",
      "ch:b",
      "ft:f1",
      "ch:c",
    ]);
  });

  it("returns empty array for unknown target key on scoped operations", () => {
    expect(computeClosableTabKeys(["ch:a", "ch:b"], new Set(), "others", "ch:missing")).toEqual([]);
    expect(computeClosableTabKeys(["ch:a", "ch:b"], new Set(), "left")).toEqual([]);
  });
});
