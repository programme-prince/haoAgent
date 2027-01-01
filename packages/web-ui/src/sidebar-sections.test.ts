import type { BotConfig, ChannelRecord } from "@haoagent/shared";
import { describe, expect, it } from "vitest";
import {
  filterSidebarBots,
  filterSidebarGroupChats,
  isSidebarSectionOpen,
  parseSidebarSectionState,
  resolveBotsEmptyKey,
  resolveGroupChatsEmptyKey,
  resolveSidebarRevealTarget,
  serializeSidebarSectionState,
} from "./sidebar-sections.js";

const NOW = "2026-12-08T10:00:00.000Z";

function makeChannel(overrides: Partial<ChannelRecord> & { id: string }): ChannelRecord {
  const base: ChannelRecord = {
    id: overrides.id,
    type: "dm",
    name: overrides.id,
    masterBotId: null,
    memberBotIds: ["bot_a"],
    workspaceRoot: "",
    maxHops: 4,
    archived: false,
    createdAt: NOW,
    updatedAt: NOW,
  };
  return { ...base, ...overrides };
}

function makeBot(overrides: Partial<BotConfig> & { id: string }): BotConfig {
  const base: BotConfig = {
    id: overrides.id,
    name: overrides.id,
    avatar: "",
    role: "",
    persona: "",
    personaPath: "",
    memoryPath: "",
    isMaster: false,
    runtimeType: "claude-sdk",
    runtimeConfig: {},
    workspaceRoot: "",
    approvalPolicy: "auto-safe",
    extraMcpServers: [],
    enabled: true,
    createdAt: NOW,
    updatedAt: NOW,
  };
  return { ...base, ...overrides };
}

describe("sidebar sections", () => {
  it("keeps group chats and Bots collapse state independent and auto-opens both during search", () => {
    expect(isSidebarSectionOpen(true, "")).toBe(true);
    expect(isSidebarSectionOpen(false, "")).toBe(false);
    expect(isSidebarSectionOpen(false, "query")).toBe(true);
    expect(isSidebarSectionOpen(true, "query")).toBe(true);
  });

  it("persists sidebar section collapse state and tolerates malformed stored values", () => {
    expect(parseSidebarSectionState(null)).toEqual({ groupChatsOpen: true, botsOpen: true });
    expect(parseSidebarSectionState("not json")).toEqual({ groupChatsOpen: true, botsOpen: true });
    expect(parseSidebarSectionState("[]")).toEqual({ groupChatsOpen: true, botsOpen: true });
    expect(parseSidebarSectionState(JSON.stringify({ botsOpen: false }))).toEqual({
      groupChatsOpen: true,
      botsOpen: false,
    });
    expect(parseSidebarSectionState(JSON.stringify({ botsOpen: "no", groupChatsOpen: false }))).toEqual({
      groupChatsOpen: false,
      botsOpen: true,
    });
    const saved = serializeSidebarSectionState({ groupChatsOpen: false, botsOpen: false });
    expect(parseSidebarSectionState(saved)).toEqual({ groupChatsOpen: false, botsOpen: false });
  });

  it("reveals the category that owns a navigated channel", () => {
    expect(
      resolveSidebarRevealTarget(makeChannel({ id: "ch_group", type: "group", memberBotIds: ["b1", "b2"] }))
    ).toBe("groupChats");
    expect(resolveSidebarRevealTarget(makeChannel({ id: "ch_dm_b1", memberBotIds: ["b1"] }))).toBe("bots");
    expect(resolveSidebarRevealTarget(makeChannel({ id: "ch_group_proj", type: "group", projectId: "p1" }))).toBeNull();
    expect(resolveSidebarRevealTarget(makeChannel({ id: "ch_dm_empty", memberBotIds: [] }))).toBeNull();
    expect(resolveSidebarRevealTarget(undefined)).toBeNull();
  });

  it("filters group chats by name and keeps pinned/updated ordering only without a query", () => {
    const channels = [
      makeChannel({ id: "ch_dm", type: "dm", name: "Design DM" }),
      makeChannel({ id: "ch_alpha", type: "group", name: "Alpha", updatedAt: "2026-12-08T12:00:00.000Z" }),
      makeChannel({
        id: "ch_design",
        type: "group",
        name: "Design",
        pinnedAt: "2026-12-08T09:00:00.000Z",
        updatedAt: "2026-12-01T12:00:00.000Z",
      }),
      makeChannel({ id: "ch_beta", type: "group", name: "Beta", updatedAt: "2026-12-08T11:00:00.000Z" }),
    ];

    expect(filterSidebarGroupChats(channels, "").map((c) => c.id)).toEqual([
      "ch_design",
      "ch_alpha",
      "ch_beta",
    ]);
    expect(filterSidebarGroupChats(channels, "design").map((c) => c.id)).toEqual(["ch_design"]);
    expect(filterSidebarGroupChats(channels, "missing")).toEqual([]);
    expect(filterSidebarGroupChats(channels, "").every((c) => c.type === "group")).toBe(true);
  });

  it("keeps Bot filtering, paused hiding, session-name matching, and sorting", () => {
    const bots = [
      makeBot({ id: "bot_zeta", name: "Zeta", role: "Reviewer" }),
      makeBot({ id: "bot_alpha", name: "Alpha", role: "Coder", enabled: false }),
      makeBot({ id: "bot_beta", name: "Beta", role: "Writer" }),
      makeBot({ id: "bot_gamma", name: "Gamma", role: "Ops" }),
    ];
    const dmChannels = [
      makeChannel({ id: "ch_dm_bot_gamma", name: "Gamma Home", memberBotIds: ["bot_gamma"] }),
      makeChannel({ id: "ch_sess_beta", name: "Quarterly Report", memberBotIds: ["bot_beta"] }),
    ];

    const all = filterSidebarBots({ bots, dmChannels, query: "", hidePaused: false, sort: true });
    expect(all.map((b) => b.name)).toEqual(["Alpha", "Beta", "Gamma", "Zeta"]);

    const visible = filterSidebarBots({ bots, dmChannels, query: "", hidePaused: true, sort: false });
    expect(visible.map((b) => b.id)).toEqual(["bot_zeta", "bot_beta", "bot_gamma"]);

    expect(
      filterSidebarBots({ bots, dmChannels, query: "writer", hidePaused: true, sort: false }).map((b) => b.id)
    ).toEqual(["bot_beta"]);
    expect(
      filterSidebarBots({ bots, dmChannels, query: "coder", hidePaused: true, sort: false }).map((b) => b.id)
    ).toEqual(["bot_alpha"]);
    expect(
      filterSidebarBots({ bots, dmChannels, query: "quarterly", hidePaused: false, sort: false }).map((b) => b.id)
    ).toEqual(["bot_beta"]);
    // The default home DM is owned by the Bot itself and cannot make the Bot match by session name.
    expect(filterSidebarBots({ bots, dmChannels, query: "home", hidePaused: false, sort: false })).toEqual([]);
    expect(filterSidebarBots({ bots, dmChannels, query: "missing", hidePaused: false, sort: false })).toEqual([]);
  });

  it("resolves distinct empty-state messages for group chats and Bots", () => {
    expect(resolveGroupChatsEmptyKey(0, "")).toBe("sidebar.noGroupChats");
    expect(resolveGroupChatsEmptyKey(0, "q")).toBe("sidebar.noMatchingGroupChats");
    expect(resolveGroupChatsEmptyKey(1, "")).toBeNull();
    expect(resolveGroupChatsEmptyKey(1, "q")).toBeNull();

    expect(resolveBotsEmptyKey({ visibleCount: 0, botCount: 0, query: "" })).toBe("sidebar.noBots");
    expect(resolveBotsEmptyKey({ visibleCount: 0, botCount: 0, query: "q" })).toBe("sidebar.noBots");
    expect(resolveBotsEmptyKey({ visibleCount: 0, botCount: 2, query: "q" })).toBe("sidebar.noMatchingBots");
    expect(resolveBotsEmptyKey({ visibleCount: 0, botCount: 2, query: "" })).toBe("sidebar.allBotsPaused");
    expect(resolveBotsEmptyKey({ visibleCount: 1, botCount: 2, query: "" })).toBeNull();
  });
});
