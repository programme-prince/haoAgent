import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BotDispatchCapsule } from "./BotDispatchCapsule.js";

describe("BotDispatchCapsule", () => {
  it("renders compact collapsed capsule with worktree badge, reuse tag, and git summary", () => {
    const html = renderToStaticMarkup(
      React.createElement(BotDispatchCapsule, {
        block: {
          type: "bot_dispatch",
          kind: "reply",
          dispatchId: "dsp_1",
          fromBotId: "master",
          targetBotId: "coder",
          waitReply: false,
          status: "completed",
          title: "实现 OAuth 登录回调",
          targetChannelId: "ch_dm_1",
          sessionMode: "reused_project_session",
          worktreeBranch: "feat/oauth",
          durationMs: 12_500,
          gitSummary: { filesChanged: 3, additions: 84, deletions: 12 },
          resultSummary: "已完成回调接口",
        },
        onJumpToSession: () => {},
      })
    );
    expect(html).toContain("实现 OAuth 登录回调");
    expect(html).toContain("复用会话");
    expect(html).toContain("feat/oauth");
    expect(html).toContain("+84");
    expect(html).toContain("-12");
    expect(html).toContain("进入主会话 ↗");
  });

  it("opens pending requests in the unified prompt area", () => {
    const html = renderToStaticMarkup(
      React.createElement(BotDispatchCapsule, {
        block: {
          type: "bot_dispatch",
          kind: "sent",
          dispatchId: "dsp_2",
          fromBotId: "master",
          targetBotId: "coder",
          waitReply: false,
          status: "running",
          title: "运行回归测试",
          promptPreview: "请跑 pnpm test",
          targetChannelId: "ch_dm_2",
          sessionMode: "new_project_session",
        },
        pendingApprovals: [
          {
            id: "apr_1",
            traceId: "tr_1",
            channelId: "ch_dm_2",
            botId: "coder",
            originGroupChannelId: "ch_grp_1",
            dispatchId: "dsp_2",
            actionType: "command",
            summary: "执行 pnpm test",
            detail: {},
            status: "pending",
            decidedBy: "",
            decisionNote: "",
            createdAt: new Date().toISOString(),
            decidedAt: "",
          },
        ],
        onOpenApproval: () => {},
      })
    );
    expect(html).toContain("等待审批 (1)");
    expect(html).toContain("执行 pnpm test");
    expect(html).toContain("查看待处理请求");
    expect(html).not.toContain("dispatch-approval-actions");
  });
});
