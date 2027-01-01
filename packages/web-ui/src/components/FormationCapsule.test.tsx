import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "i18next";
import { afterEach, describe, expect, it } from "vitest";
import type { FormationTimelineBlock } from "@haoagent/shared";
import { FormationCapsule } from "./FormationCapsule.js";
import { buildCollaborationTimeline } from "../collaboration-timeline.js";

afterEach(async () => {
  if (i18n.language !== "zh-CN") await i18n.changeLanguage("zh-CN");
});

const sampleBlock: FormationTimelineBlock = {
  type: "formation",
  formationId: "fmt_test1",
  template: "race",
  title: "编排序列优化竞速",
  status: "merging",
  goal: "让两个 Bot 并行实现同一目标并择优合并",
  winnerMemberId: "fmm_b",
  members: [
    {
      memberId: "fmm_a",
      botId: "bot_a",
      role: "implementer",
      step: 1,
      status: "completed",
      round: 1,
      verdict: "loser",
      worktreeBranch: "formation-abc-w1",
      summary: "方案 A 完成",
    },
    {
      memberId: "fmm_b",
      botId: "bot_b",
      role: "implementer",
      step: 1,
      status: "completed",
      verdict: "winner",
      worktreeBranch: "formation-abc-w2",
      targetChannelId: "ch_dm_b",
      summary: "方案 B 更简洁",
    },
    {
      memberId: "fmm_r",
      botId: "bot_r",
      role: "reviewer",
      step: 1,
      status: "completed",
      verdict: "winner",
    },
  ],
};

describe("FormationCapsule", () => {
  it("renders localized zh-CN status, winner, branches, verdicts and open-session button", async () => {
    await i18n.changeLanguage("zh-CN");
    const html = renderToStaticMarkup(
      React.createElement(FormationCapsule, {
        block: sampleBlock,
        defaultExpanded: true,
        onJumpToSession: () => {},
      })
    );
    expect(html).toContain('data-formation-id="fmt_test1"');
    expect(html).toContain("编排序列优化竞速");
    expect(html).toContain("竞速");
    expect(html).toContain("待合并");
    expect(html).toContain("胜者：bot_b");
    expect(html).toContain("formation-abc-w2");
    expect(html).toContain("未采用");
    expect(html).toContain("第 2 轮");
    expect(html).toContain("查看成员会话");
    expect(html).not.toMatch(/formation\.[a-zA-Z]/); // no raw i18n keys leaked
  });

  it("renders en-US strings and budget-blocked banner without raw keys", async () => {
    await i18n.changeLanguage("en-US");
    const html = renderToStaticMarkup(
      React.createElement(FormationCapsule, {
        block: { ...sampleBlock, title: undefined, status: "needs_you", blockedBy: "budget", winnerMemberId: undefined, mergeRef: "abc123" },
        defaultExpanded: true,
      })
    );
    expect(html).toContain("Formation · Race");
    expect(html).toContain("Needs you");
    expect(html).toContain("Daily budget limit reached");
    expect(html).toContain("abc123");
    expect(html).not.toMatch(/formation\.[a-zA-Z]/);
  });
});

describe("collaboration-timeline with formation blocks", () => {
  it("emits a formation collaboration node for system-carried formation card messages", async () => {
    await i18n.changeLanguage("zh-CN");
    const now = "2027-01-02T12:00:00.000Z";
    const group = {
      id: "ch_grp_fmt",
      type: "group" as const,
      name: "G",
      masterBotId: "bot_a",
      memberBotIds: ["bot_a"],
      workspaceRoot: "",
      maxHops: 4,
      archived: false,
      createdAt: now,
      updatedAt: now,
    };
    const msg = {
      id: "msg_fmt_card",
      channelId: group.id,
      traceId: "fmt_test1",
      parentMessageId: null,
      senderType: "system" as const,
      senderBotId: null,
      targetBotId: null,
      hopDepth: 0,
      content: "Formation race",
      thought: "",
      toolCalls: [],
      blocks: [sampleBlock],
      attachments: [],
      status: "done" as const,
      sourceGateway: "api" as const,
      createdAt: now,
      updatedAt: now,
    };
    const view = buildCollaborationTimeline({
      activeChannel: group,
      messages: [msg],
      channels: [group],
      bots: [],
    });
    const node = view.nodes.find((n) => n.id === "formation-fmt_test1");
    expect(node).toBeTruthy();
    expect(node!.isCollab).toBe(true);
    expect(node!.statusText).toBe("待合并");
  });
});
