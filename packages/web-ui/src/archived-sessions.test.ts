import type { ChannelRecord } from "@haoagent/shared";
import { describe, expect, it } from "vitest";
import {
  buildArchivedMeta,
  deriveArchivedTitle,
  formatArchivedRelative,
  groupArchivedChannels,
  shortenBranch,
} from "./archived-sessions.js";

function makeChannel(overrides: Partial<ChannelRecord> & { id: string }): ChannelRecord {
  const now = "2026-12-08T10:00:00.000Z";
  return {
    type: "dm",
    name: overrides.id,
    masterBotId: null,
    memberBotIds: ["bot_a"],
    workspaceRoot: "",
    maxHops: 4,
    archived: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("archived-sessions helpers", () => {
  it("splits the scheduled stamp out of scheduled session titles", () => {
    expect(deriveArchivedTitle("[定时] 每日科技新闻 · 12-08 10:00")).toEqual({
      title: "每日科技新闻",
      fullTitle: "[定时] 每日科技新闻 · 12-08 10:00",
      scheduled: true,
      stamp: "12-08 10:00",
    });
  });

  it("keeps scheduled titles without a stamp intact", () => {
    expect(deriveArchivedTitle("[定时] 数据巡检")).toEqual({
      title: "数据巡检",
      fullTitle: "[定时] 数据巡检",
      scheduled: true,
    });
  });

  it("promotes the basename of path-like titles", () => {
    expect(deriveArchivedTitle("D:\\Desktop\\Agent\\haoAgent")).toEqual({
      title: "haoAgent",
      fullTitle: "D:\\Desktop\\Agent\\haoAgent",
      scheduled: false,
    });
    expect(deriveArchivedTitle("你好").title).toBe("你好");
  });

  it("shortens long branches and builds compact metadata", () => {
    expect(shortenBranch("feature/archive-polish")).toBe("feature/archive-polish");
    expect(shortenBranch("feature/team/archive-polish")).toBe("team/archive-polish");
    expect(buildArchivedMeta({ stamp: "12-08 10:00", botName: "maomao", projectName: "haoAgent", branch: "a/b/c" }))
      .toBe("12-08 10:00 · maomao · haoAgent · b/c");
  });

  it("formats relative archive times", () => {
    const now = Date.parse("2026-12-08T12:00:00.000Z");
    expect(formatArchivedRelative("2026-12-08T11:50:00.000Z", now)).toBe("10 分钟前");
    expect(formatArchivedRelative("2026-12-07T12:00:00.000Z", now)).toBe("1 天前");
    expect(formatArchivedRelative("2026-10-01T12:00:00.000Z", now)).toBe("10月1日");
  });

  it("groups archived sessions by local calendar day using archivedAt", () => {
    const now = new Date(2026, 11, 8, 15, 0, 0).getTime();
    const channels = [
      makeChannel({ id: "older", archivedAt: new Date(2026, 10, 20, 9, 0, 0).toISOString() }),
      makeChannel({ id: "today", archivedAt: new Date(2026, 11, 8, 9, 0, 0).toISOString() }),
      makeChannel({ id: "yesterday", archivedAt: new Date(2026, 11, 7, 22, 0, 0).toISOString() }),
      makeChannel({ id: "week", archivedAt: new Date(2026, 11, 4, 9, 0, 0).toISOString() }),
    ];
    const groups = groupArchivedChannels(channels, now);
    expect(groups.map((group) => [group.key, group.rows.map((row) => row.id)])).toEqual([
      ["today", ["today"]],
      ["yesterday", ["yesterday"]],
      ["week", ["week"]],
      ["earlier", ["older"]],
    ]);
  });

  it("falls back to updatedAt when archivedAt is missing", () => {
    const now = new Date(2026, 11, 8, 15, 0, 0).getTime();
    const groups = groupArchivedChannels([
      makeChannel({ id: "legacy", archivedAt: undefined, updatedAt: new Date(2026, 11, 8, 10, 0, 0).toISOString() }),
    ], now);
    expect(groups[0].key).toBe("today");
  });
});
