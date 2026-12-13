import { describe, expect, it } from "vitest";
import {
  channelTabKey,
  computeClosableTabKeys,
  fileTabKey,
  orderWorkspaceTabs,
  parsePersistedWorkspaceTabs,
  reconcileWorkspaceTabs,
  serializePersistedWorkspaceTabs,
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

  it("round-trips persisted workspace session and file tabs while resetting dirty flags", () => {
    const raw = serializePersistedWorkspaceTabs({
      openTabIds: ["ch_1", "ch_2"],
      activeChannelId: "ch_1",
      openFileTabs: [
        {
          tabId: "file:maomao:README.md",
          scope: "bot",
          botId: "maomao",
          botName: "maomao",
          relPath: "README.md",
          fileName: "README.md",
          isPreview: false,
          isDirty: true,
        },
      ],
      activeFileTabId: "file:maomao:README.md",
    });

    const restored = parsePersistedWorkspaceTabs(raw);
    expect(restored.openTabIds).toEqual(["ch_1", "ch_2"]);
    expect(restored.activeChannelId).toBe("ch_1");
    expect(restored.activeFileTabId).toBe("file:maomao:README.md");
    expect(restored.openFileTabs).toHaveLength(1);
    expect(restored.openFileTabs[0].isDirty).toBe(false);
  });

  it("handles corrupt storage gracefully and reconciles deleted channels/bots with fallback", () => {
    expect(parsePersistedWorkspaceTabs("{bad json")).toEqual({
      openTabIds: [],
      activeChannelId: "",
      openFileTabs: [],
      activeFileTabId: "",
    });

    const reconciled = reconcileWorkspaceTabs(
      {
        openTabIds: ["ch_keep", "ch_deleted"],
        activeChannelId: "ch_deleted",
        openFileTabs: [
          {
            tabId: "file:bot_ok:a.ts",
            scope: "bot",
            botId: "bot_ok",
            botName: "ok",
            relPath: "a.ts",
            fileName: "a.ts",
          },
          {
            tabId: "chfile:ch_deleted:b.ts",
            scope: "channel",
            botId: "",
            botName: "deleted",
            channelId: "ch_deleted",
            relPath: "b.ts",
            fileName: "b.ts",
          },
        ],
        activeFileTabId: "chfile:ch_deleted:b.ts",
      },
      new Set(["ch_keep"]),
      new Set(["bot_ok"])
    );

    expect(reconciled.openTabIds).toEqual(["ch_keep"]);
    expect(reconciled.activeChannelId).toBe("ch_keep");
    expect(reconciled.openFileTabs.map((t) => t.tabId)).toEqual(["file:bot_ok:a.ts"]);
    expect(reconciled.activeFileTabId).toBe("");
  });

  it("persists and restores git-changes tab scope and baseRef without transient focus state", () => {
    const raw = serializePersistedWorkspaceTabs({
      openTabIds: ["ch_1"],
      activeChannelId: "ch_1",
      openFileTabs: [
        {
          tabId: "gitchanges:ch_1",
          scope: "git-changes",
          botId: "",
          botName: "Demo",
          channelId: "ch_1",
          channelName: "Demo",
          relPath: "__git_changes__",
          fileName: "Changes",
          isPreview: false,
          isDirty: false,
          gitChanges: {
            scope: "compare",
            baseRef: "origin/main",
            focusPath: "src/index.ts",
            focusNonce: 12345,
          },
        },
      ],
      activeFileTabId: "gitchanges:ch_1",
    });

    const restored = parsePersistedWorkspaceTabs(raw);
    expect(restored.openFileTabs).toHaveLength(1);
    expect(restored.openFileTabs[0].gitChanges).toEqual({
      scope: "compare",
      baseRef: "origin/main",
    });
  });
});
