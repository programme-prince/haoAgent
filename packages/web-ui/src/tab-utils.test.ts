import { describe, expect, it } from "vitest";
import {
  channelTabKey,
  computeClosableTabKeys,
  fileTabKey,
  mergeRefreshedChannels,
  orderWorkspaceTabs,
  parsePersistedWorkspaceTabs,
  pruneChannelRefreshMutations,
  reconcileWorkspaceTabs,
  serializePersistedWorkspaceTabs,
  type ChannelRefreshMutation,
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

  it("preserves newly created session when a stale post-delete refreshCore snapshot resolves", () => {
    const mutations = new Map<string, ChannelRefreshMutation<{ id: string; name: string }>>();
    // Epoch 1: user deletes ch_deleted, then refreshCore() starts at epoch 1.
    mutations.set("ch_deleted", { epoch: 1, kind: "remove" });
    const refreshStartEpoch = 1;

    // Epoch 2: while refreshCore() is still in flight, user creates ch_new and switches to it.
    const chNew = { id: "ch_new", name: "新会话" };
    mutations.set("ch_new", { epoch: 2, kind: "upsert", channel: chNew });

    // Stale listChannels() response from epoch 1 only contains ch_prev.
    const staleFetched = [{ id: "ch_prev", name: "上一个会话" }];
    const merged = mergeRefreshedChannels(staleFetched, mutations, refreshStartEpoch);
    expect(merged.map((c) => c.id)).toEqual(["ch_new", "ch_prev"]);

    // Reconciling workspace tabs against merged channels keeps ch_new open and active.
    const reconciled = reconcileWorkspaceTabs(
      {
        openTabIds: ["ch_prev", "ch_new"],
        activeChannelId: "ch_new",
        openFileTabs: [],
        activeFileTabId: "",
      },
      new Set(merged.map((c) => c.id)),
      new Set(["bot_1"])
    );
    expect(reconciled.openTabIds).toEqual(["ch_prev", "ch_new"]);
    expect(reconciled.activeChannelId).toBe("ch_new");

    // Pruning up to refreshStartEpoch removes epoch 1, keeps epoch 2 until a newer refresh lands.
    pruneChannelRefreshMutations(mutations, refreshStartEpoch);
    expect(mutations.has("ch_deleted")).toBe(false);
    expect(mutations.has("ch_new")).toBe(true);
  });

  it("does not resurrect channels deleted after refreshCore started and updates existing channels", () => {
    const mutations = new Map<string, ChannelRefreshMutation<{ id: string; name: string }>>();
    const refreshStartEpoch = 3;
    // After refresh started: ch_b deleted, ch_a renamed, ch_c created then deleted.
    mutations.set("ch_b", { epoch: 4, kind: "remove" });
    mutations.set("ch_a", { epoch: 5, kind: "upsert", channel: { id: "ch_a", name: "已重命名" } });
    mutations.set("ch_c", { epoch: 6, kind: "upsert", channel: { id: "ch_c", name: "临时" } });
    mutations.set("ch_c", { epoch: 7, kind: "remove" });

    const staleFetched = [
      { id: "ch_a", name: "旧名字" },
      { id: "ch_b", name: "将被删" },
    ];
    const merged = mergeRefreshedChannels(staleFetched, mutations, refreshStartEpoch);
    expect(merged).toEqual([{ id: "ch_a", name: "已重命名" }]);
  });
});
