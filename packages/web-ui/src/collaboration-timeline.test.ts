import { describe, expect, it } from "vitest";
import type { BotConfig, BotDispatchTimelineBlock, ChannelRecord, MessageRecord, SubsessionTimelineBlock } from "@haoagent/shared";
import {
  buildCollaborationTimeline,
  formatTimelineDuration,
} from "./collaboration-timeline.js";

function makeBot(id: string, name: string, runtimeType: BotConfig["runtimeType"] = "codex-app"): BotConfig {
  return {
    id,
    name,
    avatar: "",
    role: "测试",
    persona: "",
    personaPath: "",
    memoryPath: "",
    isMaster: false,
    runtimeType,
    runtimeConfig: {},
    workspaceRoot: "",
    approvalPolicy: "auto-safe",
    extraMcpServers: [],
    enabled: true,
    createdAt: "2026-12-11T14:00:00.000Z",
    updatedAt: "2026-12-11T14:00:00.000Z",
  };
}

function makeChannel(overrides: Partial<ChannelRecord> & { id: string }): ChannelRecord {
  return {
    type: "dm",
    name: "主会话",
    masterBotId: null,
    memberBotIds: ["bot_main"],
    workspaceRoot: "",
    maxHops: 4,
    session: {
      runtimeType: "claude-sdk",
      approvalPolicy: "auto-safe",
      primary: true,
      busy: false,
    },
    archived: false,
    createdAt: "2026-12-11T14:00:00.000Z",
    updatedAt: "2026-12-11T14:00:00.000Z",
    ...overrides,
  };
}

function makeMessage(overrides: Partial<MessageRecord> & { id: string }): MessageRecord {
  return {
    channelId: "ch_dm_main",
    traceId: "trc_1",
    parentMessageId: null,
    senderType: "user",
    senderBotId: null,
    targetBotId: null,
    hopDepth: 0,
    content: "",
    thought: "",
    toolCalls: [],
    blocks: [],
    attachments: [],
    status: "done",
    sourceGateway: "desktop",
    createdAt: "2026-12-11T14:10:00.000Z",
    updatedAt: "2026-12-11T14:10:00.000Z",
    ...overrides,
  };
}

const primary = makeChannel({ id: "ch_dm_main" });
const sent: BotDispatchTimelineBlock = {
  type: "bot_dispatch", kind: "sent", dispatchId: "d", fromBotId: "lead", targetBotId: "worker",
  waitReply: false, summary: "check files", targetMessageId: "mirror",
};
const sub: SubsessionTimelineBlock = {
  type: "subsession", kind: "dispatched", sessionId: "child", taskId: "old", title: "review",
};
const carrier = (id: string, ...blocks: NonNullable<MessageRecord["blocks"]>) =>
  makeMessage({ id, senderType: "bot", senderBotId: "lead", blocks });
const mirror = makeMessage({
  id: "mirror", senderType: "bot", senderBotId: "lead", targetBotId: "worker",
  content: "**@Worker** check files", createdAt: "2026-12-11T14:11:00Z",
});
const target = makeMessage({
  id: "result", senderType: "bot", senderBotId: "worker", parentMessageId: mirror.id,
  content: "checked", createdAt: "2026-12-11T14:12:00Z", updatedAt: "2026-12-11T14:13:00Z",
});
const project = (messages: MessageRecord[], children: ChannelRecord[] = []) =>
  buildCollaborationTimeline({ activeChannel: primary, messages, channels: [primary, ...children], bots: [] });

describe("correlating collaboration history", () => {
  it("includes group collaboration, ordinary failed and cancelled turns, and cancelled children", () => {
    const replies = [carrier("first"), carrier("relay"), carrier("failed"), carrier("cancelled")];
    replies[1].hopDepth = 1;
    replies[2].status = "error";
    replies[3].status = "cancelled";
    const group = { ...primary, type: "group" as const, memberBotIds: ["lead", "helper"] };
    const view = (activeChannel: ChannelRecord, filter: "collab" | "issues", channels: ChannelRecord[] = []) =>
      buildCollaborationTimeline({ activeChannel, messages: replies, channels, bots: [], taskView: {}, filter }).nodes;
    expect(view(group, "collab").map(n => n.messageId)).toEqual(["first", "relay", "failed", "cancelled"]);
    expect(view(group, "issues").map(n => n.messageId)).toEqual(["failed", "cancelled"]);
    const child = makeChannel({ id: "orphan", session: { ...primary.session!, primary: false, parentSessionId: primary.id,
      taskProgress: { taskId: "missing-dispatch", state: "cancelled", activity: "", updatedAt: primary.createdAt } } });
    expect(view(primary, "issues", [child])).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: child.id, statusText: "已中断", isIssue: true }),
      expect.objectContaining({ messageId: "failed" }),
      expect.objectContaining({ messageId: "cancelled", statusText: "已中断", isIssue: true }),
    ]));
  });

  it("counts a cancelled current task even when only earlier tasks in its session are loaded", () => {
    const child = makeChannel({ id: sub.sessionId, session: { ...primary.session!, primary: false, parentSessionId: primary.id,
      taskProgress: { taskId: "current", state: "cancelled", activity: "", updatedAt: target.updatedAt } } });
    const result = buildCollaborationTimeline({ activeChannel: primary, channels: [primary, child], bots: [], taskView: {},
      filter: "issues", messages: [carrier("old-start", sub), carrier("old-report", { ...sub, kind: "report", state: "done" })] });
    expect(result.counts.issues).toBe(1);
    expect(result.nodes).toMatchObject([{ kind: "child_fork", sessionId: child.id, taskId: "current", statusText: "已中断" }]);
  });

  it("shows live plan progress only while its turn is active", () => {
    const plan = carrier("plan", { type: "plan", steps: [
      { title: "built", status: "completed" }, { title: "verify", status: "inProgress" },
    ] });
    const statuses = () => buildCollaborationTimeline({ activeChannel: primary, messages: [plan], channels: [primary], bots: [], taskView: {} })
      .nodes.filter(n => n.kind === "local_task").map(n => n.statusText);
    expect(statuses()).toEqual(["已完成", "回合已结束 · 未确认完成"]);
    plan.status = "streaming";
    expect(statuses()).toEqual(["已完成", "进行中"]);
    plan.status = "cancelled";
    expect(statuses()).toEqual(["已完成", "已中断"]);
  });

  it("recognizes update_steps tool calls and done/skipped/failed statuses", () => {
    const msg = makeMessage({
      id: "agy-steps",
      senderType: "bot",
      status: "streaming",
      toolCalls: [
        {
          callId: "step-4",
          toolName: "update_steps",
          status: "completed",
          args: {
            steps: [
              { title: "Inspect working tree", status: "done" },
              { title: "Skip optional check", status: "skipped" },
              { title: "Run broken test", status: "failed" },
              { title: "Push changes", status: "in_progress" },
            ],
          },
        },
      ],
    });
    const nodes = buildCollaborationTimeline({
      activeChannel: primary,
      messages: [msg],
      channels: [primary],
      bots: [],
      taskView: {},
    }).nodes.filter((n) => n.kind === "local_task");
    expect(nodes.map((n) => [n.title, n.statusText, n.isIssue])).toEqual([
      ["Inspect working tree", "已完成", false],
      ["Skip optional check", "已跳过", false],
      ["Run broken test", "执行失败", true],
      ["Push changes", "进行中", false],
    ]);
  });
  it("tracks two reviews in place, distinguishes findings from input requests, and scopes local plans", () => {
    const review = carrier("review", sub, { ...sub, title: "backend", taskId: "back", sessionId: "other" });
    review.parentMessageId = "request";
    const rows = [makeMessage({ id: "request", content: "审查代码" }), review, carrier("chat"),
      carrier("result", { ...sub, kind: "report", state: "done", summary: "front result" }),
      carrier("finding", { ...sub, taskId: "back", sessionId: "other", kind: "blocker", summary: "missing receipt" }),
      carrier("local", { type: "plan", steps: [{ title: "汇总结论", status: "pending" }] }),
      makeMessage({ ...carrier("foreign", { type: "plan", steps: [{ title: "hidden", status: "completed" }] }), channelId: "foreign" })];
    const child = makeChannel({ id: "other", session: { ...primary.session!, primary: false, busy: true,
      taskProgress: { taskId: "back", state: "running", activity: "审查中", updatedAt: target.updatedAt } } });
    const build = (attentionChannels: Set<string>) => buildCollaborationTimeline({ activeChannel: primary, messages: rows,
      channels: [primary, child, makeChannel({ id: "unused" })], bots: [], taskView: { attentionChannels } });
    const data = build(new Set());
    expect(data.counts).toEqual({ all: 3, collab: 2, issues: 1 });
    expect(data.nodes.find(n => n.taskId === "old")).toMatchObject({ summary: "front result", batchLabel: "审查代码 · 1/2 已结束" });
    expect(data.nodes.find(n => n.taskId === "back")).toMatchObject({ finding: "missing receipt", statusText: "仍在执行" });
    expect(data.nodes.find(n => n.kind === "local_task")?.title).toBe("汇总结论");
    expect(build(new Set(["other"])).nodes.find(n => n.taskId === "back")?.statusText).toBe("等待你处理");
  });
  it.each([false, true])("closes a mirrored dispatch with out-of-order input (explicit reply: %s)", explicit => {
    const callback = carrier("callback", { ...sent, kind: "reply", targetMessageId: target.id });
    const rows = [target, ...(explicit ? [callback] : []), mirror, carrier("lead-turn", sent)];
    const data = project(rows);
    expect(data.nodes.map(n => [n.kind, n.messageId, n.timestamp])).toEqual([
      ["bot_dispatch_sent", mirror.id, mirror.createdAt], ["bot_dispatch_reply", target.id, target.updatedAt],
    ]);
    expect(data.edges).toMatchObject([{ kind: "roundtrip", startNodeId: data.nodes[0].id, endNodeId: data.nodes[1].id }]);
  });

  it("keeps mixed block order and matches an earlier report by exact task ID", () => {
    const data = project([carrier("callback", { ...sub, kind: "report", state: "done" }),
      carrier("lead-turn", { ...sent, targetMessageId: undefined }, sub)]);
    expect(data.nodes.map(n => n.kind)).toEqual(["bot_dispatch_sent", "subsession_dispatch", "subsession_report"]);
    expect(data.edges.find(e => e.kind === "roundtrip")).toMatchObject({
      startNodeId: data.nodes[1].id, endNodeId: data.nodes[2].id,
    });
  });

  it("never closes a different task on a reused session", () => {
    const data = project([carrier("new-turn", { ...sub, taskId: "new" }),
      carrier("old-report", { ...sub, kind: "report", state: "error" })]);
    expect(data.nodes.find(n => n.kind === "subsession_dispatch")).toMatchObject({ isIssue: false });
    expect(data.edges.map(e => e.kind)).not.toContain("roundtrip");
  });

  it("closes a returned task back onto the spine when its reply row is folded in task view", () => {
    const start = { ...carrier("start", sub), createdAt: "2026-12-11T14:10:00.000Z" };
    const report = { ...carrier("report", { ...sub, kind: "report", state: "done", summary: "ok" }),
      createdAt: "2026-12-11T14:20:00.000Z", updatedAt: "2026-12-11T14:20:00.000Z" };
    const data = buildCollaborationTimeline({ activeChannel: primary, messages: [start, report],
      channels: [primary], bots: [], taskView: {} });
    expect(data.nodes.map(n => n.kind)).toEqual(["subsession_dispatch"]);
    expect(data.edges).toMatchObject([{ kind: "roundtrip", foldedEnd: true, endNodeId: undefined,
      startNodeId: data.nodes[0].id, durationLabel: "10 分钟" }]);

    const child = makeChannel({ id: "child", session: { ...primary.session!, primary: false, parentSessionId: primary.id,
      taskProgress: { taskId: "old", state: "done", activity: "", updatedAt: target.updatedAt } } });
    const viaProgress = buildCollaborationTimeline({ activeChannel: primary, messages: [start],
      channels: [primary, child], bots: [], taskView: {} });
    expect(viaProgress.nodes[0].statusText).toBe("已完成");
    expect(viaProgress.edges).toMatchObject([{ kind: "roundtrip", foldedEnd: true, endNodeId: undefined }]);
  });

  it("keeps an unidentified finding separate from the latest dispatch on a reused session", () => {
    const old = carrier("old-notice", { ...sub, kind: "blocker", taskId: undefined, summary: "earlier problem" });
    const latest = carrier("next", { ...sub, kind: "reused", taskId: "next-task" });
    const view = buildCollaborationTimeline({ activeChannel: primary, messages: [old, latest], channels: [primary], bots: [], taskView: {} });
    expect(view.nodes.find(n => n.messageId === old.id)?.kind).toBe("subsession_blocker");
    expect(view.nodes.find(n => n.messageId === latest.id)).toMatchObject({ isIssue: false });
  });

  it("applies latest progress only to its task, including a failure without a report", () => {
    const rows = [carrier("old-turn", sub), carrier("new-turn", { ...sub, taskId: "new", kind: "reused" })];
    for (const state of ["running", "error"]) {
      const progress = { taskId: "new", state, activity: "new activity", updatedAt: target.updatedAt };
      const child = makeChannel({ id: "child", session: {
        ...primary.session!, primary: false, busy: state === "running", parentSessionId: primary.id, taskProgress: progress,
      } });
      const data = project(rows, [child]);
      expect(data.nodes[0]).toMatchObject({ statusText: "已派发", isIssue: false });
      if (state === "running") expect(data.edges.filter(e => e.kind === "running")).toHaveLength(1);
      else {
        const issues = buildCollaborationTimeline({ activeChannel: primary, messages: rows, channels: [primary, child], bots: [], filter: "issues" });
        expect(issues.nodes.map(n => n.messageId)).toEqual(["new-turn"]);
      }
    }
  });

  it.each([["cancelled", "已取消"], ["error", "执行失败"]] as const)("links a delivered %s result separately from its dispatch", (status, label) => {
    const data = project([carrier("lead-turn", sent), mirror, { ...target, status },
      carrier("callback", { ...sent, kind: "failed", status, error: "stopped", targetMessageId: target.id })]);
    expect(data.nodes.find(n => n.kind === "bot_dispatch_sent")?.messageId).toBe(mirror.id);
    expect(data.nodes.find(n => n.kind === "bot_dispatch_failed")).toMatchObject({
      messageId: target.id, isIssue: true, statusText: expect.stringContaining(label),
    });
  });

  it("distinguishes a rejection from a timeout after dispatch", () => {
    const fail = { ...sent, kind: "failed", status: "error", error: "refused", targetMessageId: undefined } as const;
    expect(project([carrier("reject", fail)]).nodes[0].statusText).toContain("没有送达");
    const data = project([carrier("start", sent), mirror, carrier("timeout", { ...fail, status: "timeout" })]);
    expect(data.nodes.find(n => n.kind === "bot_dispatch_failed")).toMatchObject({ messageId: "timeout", statusText: expect.stringContaining("超时") });
  });

  it("deduplicates a copied mirror and never links to its original channel", () => {
    const origin = "msg_fork_0000000000";
    const copy = { ...mirror, id: "msg_fork_0000000001" };
    const reply = { ...sent, kind: "reply", targetMessageId: target.id, summary: target.content } as const;
    const rows = [carrier(origin, sent, reply), copy, { ...target, id: "msg_fork_0000000002", parentMessageId: null }];
    expect(project(rows).nodes).toMatchObject([
      { kind: "bot_dispatch_sent", messageId: origin }, { kind: "bot_dispatch_reply", messageId: origin },
    ]);
    expect(project([carrier(origin, sent)]).nodes[0].messageId).toBe(origin);
  });

  it("preserves unrelated mirrors when a referenced message is outside the loaded history", () => {
    const other = { ...mirror, id: "unrelated", content: "**@Worker** also check files for another task" };
    expect(project([carrier("lead-turn", sent), other]).nodes.map(n => n.messageId)).toEqual(["lead-turn", other.id]);
  });

  it("recovers the unique copied mirror of a legacy block without a summary", () => {
    const origin = "msg_fork_0000000000";
    const rows = [carrier(origin, { ...sent, summary: undefined }), { ...mirror, id: "msg_fork_0000000001" }];
    expect(project(rows).nodes).toMatchObject([{ kind: "bot_dispatch_sent", messageId: origin }]);
  });

  it("matches the target's parent ID even if the mirror itself is outside the loaded page", () => {
    const data = project([target, carrier("lead-turn", sent)]);
    expect(data.nodes.map(n => [n.kind, n.messageId])).toEqual([
      ["bot_dispatch_sent", "lead-turn"], ["bot_dispatch_reply", target.id],
    ]);
    expect(data.edges).toMatchObject([{ kind: "roundtrip" }]);
  });

  it("can match an ID-less report on legacy histories", () => {
    const data = project([carrier("old-turn", sub), carrier("old-report", { ...sub, kind: "report", taskId: undefined })]);
    expect(data.edges).toMatchObject([{ kind: "roundtrip", startNodeId: data.nodes[0].id, endNodeId: data.nodes[1].id }]);
  });

  it.each(["queued", "streaming"] as const)("does not close a legacy dispatch while its reply is %s", status => {
    const data = project([mirror, { ...target, status }]);
    expect(data.edges.map(e => e.kind)).toEqual(["running"]);
    expect(data.nodes[0].statusText).not.toContain("已回复");
  });

  it("keeps the terminal reply while a repositioned streaming placeholder is still visible", () => {
    const data = project([{ ...target, id: "placeholder", status: "streaming" }, mirror, target]);
    expect(data.nodes.map(n => n.messageId)).toEqual([mirror.id, target.id]);
    expect(data.edges.map(e => e.kind)).toEqual(["roundtrip"]);
  });
});

describe("collaboration-timeline", () => {
  it("formats durations concisely", () => {
    expect(formatTimelineDuration(500)).toBe("< 1 秒");
    expect(formatTimelineDuration(42_000)).toBe("42 秒");
    expect(formatTimelineDuration(360_000)).toBe("6 分钟");
    expect(formatTimelineDuration(5_400_000)).toBe("1.5 小时");
  });

  it("includes ordinary Q&A in 'all' filter and isolates collaboration events in 'collab' filter", () => {
    const primary = makeChannel({ id: "ch_dm_main" });
    const child = makeChannel({
      id: "ch_sub_1",
      name: "限流排查",
      session: {
        runtimeType: "codex-app",
        approvalPolicy: "auto-safe",
        primary: false,
        parentSessionId: "ch_dm_main",
        busy: false,
      },
    });
    const bots = [makeBot("bot_main", "架构师", "claude-sdk")];

    const messages: MessageRecord[] = [
      makeMessage({
        id: "m1",
        senderType: "user",
        content: "登录页算限流吗？",
        createdAt: "2026-12-11T14:13:00.000Z",
      }),
      makeMessage({
        id: "m2",
        senderType: "bot",
        senderBotId: "bot_main",
        content: "我先派 Codex 分会话确认一下代码。",
        createdAt: "2026-12-11T14:14:00.000Z",
        blocks: [
          {
            type: "subsession",
            kind: "dispatched",
            sessionId: "ch_sub_1",
            taskId: "task_1",
            title: "限流排查",
            runtimeType: "codex-app",
            summary: "登录页算限流吗？",
          },
          { type: "text", text: "我先派 Codex 分会话确认一下代码。" },
        ],
      }),
      makeMessage({
        id: "m3",
        senderType: "system",
        content: "[分会话回报] 限流排查 (done, ch_sub_1)\n只限 /api/* 接口，登录页不算限流。",
        createdAt: "2026-12-11T14:20:00.000Z",
        blocks: [
          {
            type: "subsession",
            kind: "report",
            sessionId: "ch_sub_1",
            taskId: "task_1",
            title: "限流排查",
            runtimeType: "codex-app",
            state: "done",
            summary: "只限 /api/* 接口，登录页不算限流。",
            durationMs: 360_000,
          },
        ],
      }),
    ];

    const allData = buildCollaborationTimeline({
      activeChannel: primary,
      messages,
      channels: [primary, child],
      bots,
      filter: "all",
    });

    expect(allData.counts.all).toBe(4); // user, subsession_dispatch, bot_reply, subsession_report
    expect(allData.counts.collab).toBe(2); // dispatch + report
    expect(allData.edges).toHaveLength(1);
    expect(allData.edges[0].kind).toBe("roundtrip");
    expect(allData.edges[0].durationLabel).toBe("6 分钟");

    const dispatchNode = allData.nodes.find((n) => n.kind === "subsession_dispatch");
    expect(dispatchNode?.statusText).toBe("已回复，用时 6 分钟");

    const collabOnly = buildCollaborationTimeline({
      activeChannel: primary,
      messages,
      channels: [primary, child],
      bots,
      filter: "collab",
    });
    expect(collabOnly.nodes.map((n) => n.kind)).toEqual(["subsession_dispatch", "subsession_report"]);
    expect(collabOnly.edges[0].kind).toBe("roundtrip");
  });

  it("renders BotDispatchTimelineBlock roundtrips, failures, and allocates non-overlapping lanes for parallel dispatches", () => {
    const group = makeChannel({
      id: "ch_grp_1",
      type: "group",
      name: "联调群",
      masterBotId: "bot_lead",
      memberBotIds: ["bot_lead", "bot_codex", "bot_anti", "bot_ds"],
      session: undefined,
    });
    const bots = [
      makeBot("bot_lead", "主控"),
      makeBot("bot_codex", "Codex"),
      makeBot("bot_anti", "Antigravity"),
      makeBot("bot_ds", "DeepSeek"),
    ];

    const messages: MessageRecord[] = [
      makeMessage({
        id: "g1",
        channelId: "ch_grp_1",
        senderType: "bot",
        senderBotId: "bot_lead",
        content: "",
        createdAt: "2026-12-11T14:14:00.000Z",
        blocks: [
          {
            type: "bot_dispatch",
            kind: "sent",
            dispatchId: "dsp_1",
            fromBotId: "bot_lead",
            targetBotId: "bot_codex",
            waitReply: false,
            notifyOnComplete: true,
            summary: "登录页算限流吗？",
          },
          {
            type: "bot_dispatch",
            kind: "sent",
            dispatchId: "dsp_2",
            fromBotId: "bot_lead",
            targetBotId: "bot_ds",
            waitReply: false,
            notifyOnComplete: true,
            summary: "定价页要带回跳吗？",
          },
          {
            type: "bot_dispatch",
            kind: "failed",
            dispatchId: "dsp_3",
            fromBotId: "bot_lead",
            targetBotId: "bot_anti",
            waitReply: true,
            status: "error",
            summary: "通知设置页带上回跳",
            error: "Antigravity 没有打开这个会话",
          },
        ],
      }),
      makeMessage({
        id: "g2",
        channelId: "ch_grp_1",
        senderType: "bot",
        senderBotId: "bot_lead",
        content: "",
        createdAt: "2026-12-11T14:20:00.000Z",
        updatedAt: "2026-12-11T14:20:00.000Z",
        blocks: [
          {
            type: "bot_dispatch",
            kind: "reply",
            dispatchId: "dsp_1",
            fromBotId: "bot_lead",
            targetBotId: "bot_codex",
            waitReply: false,
            summary: "只限 /api/* 接口，登录页不算限流。",
            durationMs: 360_000,
          },
        ],
      }),
      makeMessage({
        id: "g3",
        channelId: "ch_grp_1",
        senderType: "bot",
        senderBotId: "bot_lead",
        content: "",
        createdAt: "2026-12-11T14:22:00.000Z",
        updatedAt: "2026-12-11T14:22:00.000Z",
        blocks: [
          {
            type: "bot_dispatch",
            kind: "reply",
            dispatchId: "dsp_2",
            fromBotId: "bot_lead",
            targetBotId: "bot_ds",
            waitReply: false,
            summary: "带上就行，统一走 redirect.ts。",
            durationMs: 480_000,
          },
        ],
      }),
    ];

    const data = buildCollaborationTimeline({
      activeChannel: group,
      messages,
      channels: [group],
      bots,
      filter: "all",
    });

    expect(data.counts.issues).toBe(1);
    const failedEdge = data.edges.find((e) => e.kind === "failed");
    expect(failedEdge).toBeTruthy();

    const roundtrips = data.edges.filter((e) => e.kind === "roundtrip");
    expect(roundtrips).toHaveLength(2);
    // Overlapping roundtrips must get distinct lanes!
    expect(roundtrips[0].lane).not.toBe(roundtrips[1].lane);
    expect(data.laneCount).toBeGreaterThanOrEqual(2);

    const issuesOnly = buildCollaborationTimeline({
      activeChannel: group,
      messages,
      channels: [group],
      bots,
      filter: "issues",
    });
    expect(issuesOnly.nodes).toHaveLength(1);
    expect(issuesOnly.nodes[0].statusText).toContain("Antigravity 没有打开这个会话");
  });

  it("shows unrepresented child sessions as fork branches", () => {
    const primary = makeChannel({ id: "ch_dm_main" });
    const child = makeChannel({
      id: "ch_fork_1",
      name: "补登录测试",
      createdAt: "2026-12-11T14:32:00.000Z",
      session: {
        runtimeType: "codex-app",
        approvalPolicy: "auto-safe",
        primary: false,
        parentSessionId: "ch_dm_main",
        busy: true,
        taskProgress: {
          activity: "补登录回跳与同源校验单测",
          createdAt: "2026-12-11T14:32:00.000Z",
          updatedAt: "2026-12-11T14:33:00.000Z",
          state: "running",
        },
      },
    });

    const data = buildCollaborationTimeline({
      activeChannel: primary,
      messages: [
        makeMessage({
          id: "m1",
          senderType: "user",
          content: "帮我查一下登录回跳",
          createdAt: "2026-12-11T14:30:00.000Z",
        }),
      ],
      channels: [primary, child],
      bots: [makeBot("bot_main", "主控")],
      filter: "all",
    });

    const forkNode = data.nodes.find((n) => n.kind === "child_fork");
    expect(forkNode?.subtitle).toBe("分会话 · 补登录测试");
    expect(data.edges.some((e) => e.kind === "fork" && e.sessionId === "ch_fork_1")).toBe(true);
  });
});
