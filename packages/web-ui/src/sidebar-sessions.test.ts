import type { ChannelRecord } from "@haoagent/shared";
import { describe, expect, it } from "vitest";
import {
  isBotPrimarySession,
  resolveBotClickSessionId,
  resolvePrimarySessionForChannel,
} from "./sidebar-sessions.js";

function makeChannel(overrides: Partial<ChannelRecord> & { id: string }): ChannelRecord {
  const now = "2026-12-08T10:00:00.000Z";
  return {
    type: "dm",
    name: overrides.id,
    masterBotId: null,
    memberBotIds: ["bot_a"],
    workspaceRoot: "",
    maxHops: 4,
    archived: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("sidebar-sessions helpers", () => {
  const home = makeChannel({
    id: "ch_dm_bot_a",
    name: "haohao",
    updatedAt: "2026-12-08T09:00:00.000Z",
    session: { runtimeType: "codex-app", approvalPolicy: "auto-safe", primary: true, busy: false },
  });
  const primaryOld = makeChannel({
    id: "ch_s1",
    name: "审代码",
    updatedAt: "2026-12-08T09:30:00.000Z",
    session: { runtimeType: "codex-app", approvalPolicy: "auto-safe", primary: true, busy: false },
  });
  const primaryRecent = makeChannel({
    id: "ch_s2",
    name: "Claude Code 会话 8",
    updatedAt: "2026-12-08T10:30:00.000Z",
    session: { runtimeType: "claude-sdk", approvalPolicy: "auto-safe", primary: true, busy: false },
  });
  const subSession = makeChannel({
    id: "ch_sub1",
    name: "分会话 1 · 出题",
    updatedAt: "2026-12-08T10:35:00.000Z",
    session: {
      runtimeType: "codex-app",
      approvalPolicy: "auto-safe",
      primary: false,
      parentSessionId: "ch_s1",
      busy: false,
    },
  });
  const otherBotHome = makeChannel({
    id: "ch_dm_bot_b",
    name: "maomao",
    memberBotIds: ["bot_b"],
    updatedAt: "2026-12-08T10:40:00.000Z",
    session: { runtimeType: "claude-sdk", approvalPolicy: "auto-safe", primary: true, busy: false },
  });

  const allChannels = [home, primaryOld, primaryRecent, subSession, otherBotHome];
  const channelMap = new Map(allChannels.map((c) => [c.id, c]));

  it("identifies primary sessions including home DM and excludes sub-sessions", () => {
    expect(isBotPrimarySession(home, "bot_a")).toBe(true);
    expect(isBotPrimarySession(primaryOld, "bot_a")).toBe(true);
    expect(isBotPrimarySession(subSession, "bot_a")).toBe(false);
    expect(isBotPrimarySession(otherBotHome, "bot_a")).toBe(false);
  });

  it("maps active primary session to itself and active sub-session to its parent primary session", () => {
    expect(resolvePrimarySessionForChannel(primaryOld, channelMap)).toEqual({
      botId: "bot_a",
      primaryId: "ch_s1",
    });
    expect(resolvePrimarySessionForChannel(subSession, channelMap)).toEqual({
      botId: "bot_a",
      primaryId: "ch_s1",
    });
    expect(resolvePrimarySessionForChannel(home, channelMap)).toEqual({
      botId: "bot_a",
      primaryId: "ch_dm_bot_a",
    });
  });

  it("returns the previously visited primary session when clicking a bot", () => {
    const target = resolveBotClickSessionId({
      botId: "bot_a",
      channels: allChannels,
      lastPrimarySessionByBot: { bot_a: "ch_s1" },
    });
    expect(target).toBe("ch_s1");
  });

  it("falls back to the most recently updated primary session (not sub-session or stale home) when no history exists", () => {
    const target = resolveBotClickSessionId({
      botId: "bot_a",
      channels: allChannels,
      lastPrimarySessionByBot: {},
    });
    expect(target).toBe("ch_s2");
  });

  it("falls back cleanly if the remembered session was deleted", () => {
    const target = resolveBotClickSessionId({
      botId: "bot_a",
      channels: allChannels,
      lastPrimarySessionByBot: { bot_a: "ch_deleted" },
    });
    expect(target).toBe("ch_s2");
  });

  it("falls back to default home DM when the bot has no other primary sessions", () => {
    const target = resolveBotClickSessionId({
      botId: "bot_b",
      channels: allChannels,
      lastPrimarySessionByBot: {},
    });
    expect(target).toBe("ch_dm_bot_b");
  });
});
