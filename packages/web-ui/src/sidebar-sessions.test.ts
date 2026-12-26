import type { ChannelRecord } from "@haoagent/shared";
import { describe, expect, it } from "vitest";
import {
  buildProjectSidebarModel,
  countTopLevelSessions,
  formatSubsessionToggleTitle,
  isBotPrimarySession,
  isLinkedHistorySession,
  normalizeStoredProjectWorktreeKey,
  resolveBotClickSessionId,
  resolvePrimarySessionForChannel,
  resolveProjectSessionGrouping,
  resolveRootSubsessionState,
  sliceVisibleBotSessions,
  sliceVisibleProjectSessions,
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

  it("slices collapsed bot sessions by top-level count so the 5th root can expand its sub-sessions", () => {
    const roots = Array.from({ length: 10 }, (_, idx) =>
      makeChannel({
        id: `ch_root_${idx + 1}`,
        name: `主会话 ${idx + 1}`,
        session: { runtimeType: "claude-sdk", approvalPolicy: "auto-safe", primary: true, busy: false },
      })
    );

    const collapsed = sliceVisibleBotSessions({
      primaryRoots: roots,
      orphanDmChildren: [],
      showAll: false,
      queryActive: false,
    });
    expect(collapsed.visiblePrimaryRoots.map((r) => r.id)).toEqual([
      "ch_root_1",
      "ch_root_2",
      "ch_root_3",
      "ch_root_4",
      "ch_root_5",
    ]);
    expect(collapsed.hiddenSessionCount).toBe(5);
    expect(collapsed.sessionListCanToggle).toBe(true);

    const expanded = sliceVisibleBotSessions({
      primaryRoots: roots,
      orphanDmChildren: [],
      showAll: true,
      queryActive: false,
    });
    expect(expanded.visiblePrimaryRoots).toHaveLength(10);
    expect(expanded.hiddenSessionCount).toBe(0);
    expect(expanded.sessionListCanToggle).toBe(true);

    const searching = sliceVisibleBotSessions({
      primaryRoots: roots,
      orphanDmChildren: [],
      showAll: true,
      queryActive: true,
    });
    expect(searching.sessionListCanToggle).toBe(false);
  });

  it("defaults project session grouping to flat and respects explicit worktree setting", () => {
    expect(resolveProjectSessionGrouping(undefined)).toBe("flat");
    expect(resolveProjectSessionGrouping({})).toBe("flat");
    expect(resolveProjectSessionGrouping({ sessionGrouping: "bot" })).toBe("flat");
    expect(resolveProjectSessionGrouping({ sessionGrouping: "flat" })).toBe("flat");
    expect(resolveProjectSessionGrouping({ sessionGrouping: "worktree" })).toBe("worktree");
  });

  it("keeps project sessions from multiple bots in one flat list", () => {
    const root = "D:\\Desktop\\Agent\\haoAgent";
    const a1 = makeChannel({ id: "ch_a1", memberBotIds: ["haohao"], workspaceRoot: root });
    const b1 = makeChannel({ id: "ch_b1", memberBotIds: ["maomao"], workspaceRoot: root });
    const a1Sub = makeChannel({
      id: "ch_a1_sub",
      memberBotIds: ["maomao"],
      workspaceRoot: root,
      session: {
        runtimeType: "claude-sdk",
        approvalPolicy: "auto-safe",
        primary: false,
        parentSessionId: "ch_a1",
        busy: false,
      },
    });
    const a2 = makeChannel({ id: "ch_a2", memberBotIds: ["haohao"], workspaceRoot: root });

    const model = buildProjectSidebarModel({
      project: { root },
      allSessions: [a1, a1Sub, b1, a2],
      visibleRows: [a1, a1Sub, b1, a2],
    });
    expect(model.hasWorktrees).toBe(false);
    expect(model.groups).toHaveLength(1);
    expect(model.groups[0].key).toBe("main");
    expect(model.groups[0].rows.map((r) => r.id)).toEqual(["ch_a1", "ch_a1_sub", "ch_b1", "ch_a2"]);
  });

  it("groups by worktree with main directory first and keeps rows flat inside each group", () => {
    const root = "D:\\Desktop\\Agent\\haoAgent";
    const wtA = makeChannel({
      id: "ch_wt_a",
      memberBotIds: ["haohao"],
      workspaceRoot: `${root}\\.haoagent\\worktrees\\feat-ui`,
      worktreeBranch: "feat/ui",
    });
    const mainSessionA = makeChannel({
      id: "ch_main_a",
      memberBotIds: ["maomao"],
      workspaceRoot: "d:/desktop/Agent/haoAgent/",
    });
    const mainSessionB = makeChannel({
      id: "ch_main_b",
      memberBotIds: ["haohao"],
      workspaceRoot: root,
    });
    const wtB = makeChannel({
      id: "ch_wt_b",
      memberBotIds: ["haohao"],
      workspaceRoot: `${root}\\.haoagent\\worktrees\\fix-api`,
      worktreeBranch: "fix/api",
    });

    const model = buildProjectSidebarModel({
      project: { root },
      allSessions: [wtA, mainSessionA, mainSessionB, wtB],
      visibleRows: [wtA, mainSessionA, mainSessionB, wtB],
    });
    expect(model.hasWorktrees).toBe(true);
    expect(model.groups.map((g) => ({
      label: g.label,
      isWorktree: g.isWorktree,
      ids: g.rows.map((r) => r.id),
    }))).toEqual([
      {
        label: "主目录",
        isWorktree: false,
        ids: ["ch_main_a", "ch_main_b"],
      },
      {
        label: "feat/ui",
        isWorktree: true,
        ids: ["ch_wt_a"],
      },
      {
        label: "fix/api",
        isWorktree: true,
        ids: ["ch_wt_b"],
      },
    ]);
  });

  it.each([
    {
      kind: "drive-letter",
      root: "D:\\Desktop\\Agent\\haoAgent",
      backslashPath: "D:\\Desktop\\Agent\\haoAgent\\.haoagent\\worktrees\\haohao-ci-daemon-locale",
      forwardSlashPath: "d:/desktop/Agent/haoAgent/.haoagent/worktrees/HAOHAO-ci-daemon-locale/",
    },
    {
      kind: "UNC",
      root: "\\\\server\\share\\haoAgent",
      backslashPath: "\\\\server\\share\\haoAgent\\worktrees\\haohao-ci-daemon-locale\\",
      forwardSlashPath: "//SERVER/share/haoAgent/worktrees/haohao-ci-daemon-locale",
    },
  ])("groups equivalent $kind paths into one worktree", ({ root, backslashPath, forwardSlashPath }) => {
    const worktreeBranch = "haohao/ci-daemon-locale";
    const rows = [
      makeChannel({ id: "ch_wt_backslash", workspaceRoot: backslashPath, worktreeBranch }),
      makeChannel({ id: "ch_wt_forward_slash", workspaceRoot: forwardSlashPath, worktreeBranch }),
    ];

    const model = buildProjectSidebarModel({ project: { root }, allSessions: rows, visibleRows: rows });

    expect(model.hasWorktrees).toBe(true);
    expect(model.groups).toHaveLength(1);
    expect(model.groups[0]).toMatchObject({ label: worktreeBranch, isWorktree: true, rows });

    const legacyKey = `project:wt:${backslashPath.replace(/[\\/]+$/, "").toLowerCase()}`;
    expect(normalizeStoredProjectWorktreeKey(legacyKey)).toBe(`project:${model.groups[0].key}`);
  });

  it("preserves case and literal backslashes in POSIX workspace paths", () => {
    const root = "/srv/project";
    const rows = [
      makeChannel({ id: "ch_wt_uppercase", workspaceRoot: `${root}/worktrees/Feature` }),
      makeChannel({ id: "ch_wt_lowercase", workspaceRoot: `${root}/worktrees/feature/` }),
      makeChannel({ id: "ch_wt_backslash", workspaceRoot: `${root}/worktrees\\feature` }),
    ];

    const model = buildProjectSidebarModel({ project: { root }, allSessions: rows, visibleRows: rows });

    expect(model.groups.map((group) => group.rows)).toEqual(rows.map((row) => [row]));
  });

  it("identifies sessions restored from external agent history so they can hide Bot avatars", () => {
    const now = "2026-12-08T10:00:00.000Z";
    const linked = makeChannel({
      id: "ch_ext",
      session: {
        runtimeType: "claude-sdk",
        approvalPolicy: "auto-safe",
        primary: true,
        busy: false,
        linkedHistory: { id: "ahs_linked", agent: "claude", providerSessionId: "provider-1", linkedAt: now },
      },
    });
    const native = makeChannel({
      id: "ch_native",
      session: { runtimeType: "claude-sdk", approvalPolicy: "auto-safe", primary: true, busy: false },
    });
    expect(isLinkedHistorySession(linked)).toBe(true);
    expect(isLinkedHistorySession(native)).toBe(false);
    expect(isLinkedHistorySession(makeChannel({ id: "ch_plain" }))).toBe(false);
  });

  it("slices collapsed project sessions to 5 top-level roots and keeps each root's sub-sessions grouped for logo strips", () => {
    const rows: ChannelRecord[] = [];
    for (let i = 1; i <= 8; i += 1) {
      rows.push(
        makeChannel({
          id: `ch_proj_root_${i}`,
          projectId: "proj_1",
          name: `项目会话 ${i}`,
          session: { runtimeType: "claude-sdk", approvalPolicy: "auto-safe", primary: true, busy: false },
        })
      );
      if (i <= 2 || i === 5 || i === 6) {
        rows.push(
          makeChannel({
            id: `ch_proj_child_${i}`,
            projectId: "proj_1",
            name: `分会话 ${i}`,
            session: {
              runtimeType: "codex-app",
              approvalPolicy: "auto-safe",
              primary: false,
              parentSessionId: `ch_proj_root_${i}`,
              busy: false,
            },
          })
        );
      }
    }

    const collapsed = sliceVisibleProjectSessions({
      rows,
      showAll: false,
      queryActive: false,
    });
    expect(collapsed.visibleRoots.map((r) => r.id)).toEqual([
      "ch_proj_root_1",
      "ch_proj_root_2",
      "ch_proj_root_3",
      "ch_proj_root_4",
      "ch_proj_root_5",
    ]);
    expect(collapsed.visibleRows.map((r) => r.id)).toEqual([
      "ch_proj_root_1",
      "ch_proj_child_1",
      "ch_proj_root_2",
      "ch_proj_child_2",
      "ch_proj_root_3",
      "ch_proj_root_4",
      "ch_proj_root_5",
      "ch_proj_child_5",
    ]);
    // Hidden: top-level roots 6-8 only (sub-sessions ride along with their root).
    expect(collapsed.hiddenSessionCount).toBe(3);
    expect(collapsed.hiddenSessionCount).toBe(8 - collapsed.visibleRoots.length);
    expect(countTopLevelSessions(rows)).toBe(8);
    expect(collapsed.sessionListCanToggle).toBe(true);
    expect(collapsed.descendantIdsByRoot.ch_proj_root_1).toEqual(["ch_proj_child_1"]);
    expect(collapsed.descendantIdsByRoot.ch_proj_root_3).toEqual([]);
    expect(collapsed.descendantIdsByRoot.ch_proj_root_6).toEqual(["ch_proj_child_6"]);

    const expanded = sliceVisibleProjectSessions({
      rows,
      showAll: true,
      queryActive: false,
    });
    expect(expanded.visibleRoots).toHaveLength(8);
    expect(expanded.visibleRows.map((r) => r.id)).toEqual(rows.map((r) => r.id));
    expect(expanded.hiddenSessionCount).toBe(0);
    expect(expanded.sessionListCanToggle).toBe(true);

    const searching = sliceVisibleProjectSessions({
      rows,
      showAll: false,
      queryActive: true,
    });
    expect(searching.visibleRows.map((r) => r.id)).toEqual(rows.map((r) => r.id));
    expect(searching.sessionListCanToggle).toBe(false);

    const small = sliceVisibleProjectSessions({
      rows: rows.slice(0, 4),
      showAll: false,
      queryActive: false,
    });
    expect(small.visibleRoots.map((r) => r.id)).toEqual([
      "ch_proj_root_1",
      "ch_proj_root_2",
    ]);
    expect(small.visibleRows).toHaveLength(4);
    expect(small.hiddenSessionCount).toBe(0);
    expect(small.sessionListCanToggle).toBe(false);
  });

  it("auto-collapses inactive root subsessions and opens when the root, descendant, or query is active", () => {
    const busySub = makeChannel({
      id: "ch_sub_busy",
      session: {
        runtimeType: "codex-app",
        approvalPolicy: "auto-safe",
        primary: false,
        parentSessionId: "ch_s1",
        busy: true,
      },
    });
    const attentionSub = makeChannel({
      id: "ch_sub_attn",
      session: {
        runtimeType: "claude-sdk",
        approvalPolicy: "auto-safe",
        primary: false,
        parentSessionId: "ch_s1",
        busy: false,
      },
    });
    const descendants = [busySub, attentionSub];
    const attention = new Set(["ch_sub_attn"]);

    // Inactive root -> collapsed by default, but exposes child busy/attention counts
    const inactive = resolveRootSubsessionState({
      rootId: "ch_s1",
      descendants,
      activeChannelId: "ch_s2",
      attention,
      queryActive: false,
    });
    expect(inactive).toEqual({
      isOpen: false,
      hasActiveDescendant: false,
      busyCount: 1,
      attentionCount: 1,
    });

    // Active root -> automatically expanded
    expect(
      resolveRootSubsessionState({
        rootId: "ch_s1",
        descendants,
        activeChannelId: "ch_s1",
        attention,
        queryActive: false,
      }).isOpen
    ).toBe(true);

    // Active child subsession -> automatically expanded
    const activeChild = resolveRootSubsessionState({
      rootId: "ch_s1",
      descendants,
      activeChannelId: "ch_sub_busy",
      attention,
      queryActive: false,
    });
    expect(activeChild.isOpen).toBe(true);
    expect(activeChild.hasActiveDescendant).toBe(true);

    // Manual override can expand an inactive root or collapse an active root
    expect(
      resolveRootSubsessionState({
        rootId: "ch_s1",
        descendants,
        activeChannelId: "ch_s2",
        attention,
        queryActive: false,
        manualOverride: true,
      }).isOpen
    ).toBe(true);
    expect(
      resolveRootSubsessionState({
        rootId: "ch_s1",
        descendants,
        activeChannelId: "ch_s1",
        attention,
        queryActive: false,
        manualOverride: false,
      }).isOpen
    ).toBe(false);

    // Search query forces open regardless of manual override
    expect(
      resolveRootSubsessionState({
        rootId: "ch_s1",
        descendants,
        activeChannelId: "ch_s2",
        attention,
        queryActive: true,
        manualOverride: false,
      }).isOpen
    ).toBe(true);

    expect(
      formatSubsessionToggleTitle({ count: 2, isOpen: false, busyCount: 1, attentionCount: 1 })
    ).toBe("2 个分会话 · 1 个等待处理 · 1 个运行中 · 点击展开");
    expect(
      formatSubsessionToggleTitle({ count: 2, isOpen: true, busyCount: 1, attentionCount: 1 })
    ).toBe("收起分会话 (2)");
  });
});
