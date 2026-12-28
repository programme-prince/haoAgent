import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { MessageRecord } from "@haoagent/shared";
import { resolveActiveChannelPlan } from "../plan-steps.js";
import { ComposerPlanDock, resolveStepBadge } from "./ComposerPlanDock.js";
import { MessageTimeline } from "./ActivityTrace.js";

function makeMsg(overrides: Partial<MessageRecord> = {}): MessageRecord {
  return {
    id: "m1",
    channelId: "ch1",
    traceId: "tr1",
    parentMessageId: null,
    senderType: "bot",
    senderBotId: "b1",
    targetBotId: null,
    hopDepth: 0,
    content: "",
    thought: "",
    toolCalls: [],
    blocks: [],
    attachments: [],
    status: "streaming",
    sourceGateway: "desktop",
    createdAt: "2026-12-21T07:00:00.000Z",
    updatedAt: "2026-12-21T07:00:00.000Z",
    ...overrides,
  };
}

describe("ComposerPlanDock & plan-steps", () => {
  it("renders plan blocks with Hub and native statuses and hides them after a new user prompt", () => {
    const botMsg = makeMsg({
      id: "b1",
      status: "streaming",
      blocks: [
        {
          type: "plan",
          steps: [
            { title: "Inspect working tree changes", status: "done" },
            { title: "Review modified and added code", status: "completed" },
            { title: "Fix any bugs found", status: "in_progress" },
            { title: "Run build, typecheck, and tests", status: "pending" },
            { title: "Commit and push to GitHub", status: "pending" },
          ],
        },
      ],
    });

    const livePlan = resolveActiveChannelPlan([botMsg]);
    expect(livePlan).not.toBeNull();
    expect(livePlan?.doneCount).toBe(2);
    expect(livePlan?.totalCount).toBe(5);
    expect(livePlan?.inProgressStep?.title).toBe("Fix any bugs found");

    const html = renderToStaticMarkup(React.createElement(ComposerPlanDock, { plan: livePlan! }));
    expect(html).toContain("2/5");
    expect(html).toContain("Fix any bugs found");
    expect(html).toContain("tone-running");
    expect(html).not.toContain("隐藏步骤栏");

    const doneMsg = { ...botMsg, status: "done" as const, blocks: [{ type: "plan" as const, steps: [
      { title: "Step 1", status: "done" },
      { title: "Step 2", status: "completed" },
    ] }] };
    const donePlan = resolveActiveChannelPlan([doneMsg]);
    expect(donePlan?.allCompleted).toBe(true);
    const doneHtml = renderToStaticMarkup(
      React.createElement(ComposerPlanDock, { plan: donePlan!, onDismiss: () => {} })
    );
    expect(doneHtml).toContain("2/2");
    expect(doneHtml).toContain("已完成全部步骤");
    expect(doneHtml).toContain("隐藏步骤栏");

    // Once the user starts a new turn, the previous turn's plan disappears automatically.
    const nextUserMsg = makeMsg({ id: "u2", senderType: "user", status: "done", content: "Next task" });
    expect(resolveActiveChannelPlan([doneMsg, nextUserMsg])).toBeNull();

    // Streaming plan with a failed step and no remaining in_progress/pending steps shows error headline.
    const failedStreamingMsg = makeMsg({
      id: "b2",
      status: "streaming",
      blocks: [
        {
          type: "plan",
          steps: [
            { title: "Step 1", status: "done" },
            { title: "Run migration", status: "failed" },
          ],
        },
      ],
    });
    const failedPlan = resolveActiveChannelPlan([failedStreamingMsg]);
    const failedHtml = renderToStaticMarkup(
      React.createElement(ComposerPlanDock, { plan: failedPlan! })
    );
    expect(failedHtml).toContain("步骤失败 · Run migration");
    expect(failedHtml).toContain("tone-error");
  });

  it("labels unclosed in_progress steps calmly as 未收尾 when a turn ends normally", () => {
    const endedMsg = makeMsg({
      id: "b-ended",
      status: "done",
      blocks: [
        {
          type: "plan",
          steps: [
            { title: "Build", status: "done" },
            { title: "Commit and push", status: "in_progress" },
          ],
        },
      ],
    });
    const endedPlan = resolveActiveChannelPlan([endedMsg])!;
    const collapsedHtml = renderToStaticMarkup(React.createElement(ComposerPlanDock, { plan: endedPlan }));
    expect(collapsedHtml).toContain("tone-idle");
    expect(collapsedHtml).toContain("回合已结束 · Commit and push");
    expect(collapsedHtml).toContain("Agent 未回写此步骤状态");
    expect(collapsedHtml).not.toContain("未确认");

    expect(resolveStepBadge(endedPlan.steps[1], false, false)).toEqual({
      label: "未收尾",
      cls: "is-muted",
      title: "本轮已正常结束，Agent 未回写此步骤状态（不代表执行失败或需要你确认）",
    });
    expect(resolveStepBadge(endedPlan.steps[1], false, true)).toEqual({
      label: "已中断",
      cls: "is-warn",
    });
    expect(resolveStepBadge(endedPlan.steps[1], true, false)).toEqual({
      label: "进行中",
      cls: "is-running",
    });

    const cancelledPlan = resolveActiveChannelPlan([{ ...endedMsg, status: "cancelled" }])!;
    const cancelledHtml = renderToStaticMarkup(React.createElement(ComposerPlanDock, { plan: cancelledPlan }));
    expect(cancelledHtml).toContain("tone-warn");
    expect(cancelledHtml).toContain("已中断 · Commit and push");
  });

  it("hides non-error update_steps/update_focus rows from ActivityTrace while keeping failed calls visible", () => {
    const html = renderToStaticMarkup(
      React.createElement(MessageTimeline, {
        messageId: "m-trace",
        status: "streaming",
        content: "",
        thought: "",
        mentionTokens: [],
        toolCalls: [
          {
            callId: "c1",
            toolName: "update_steps",
            status: "completed",
            args: { steps: [{ title: "Step A", status: "done" }] },
          },
          {
            callId: "c2",
            toolName: "update_focus",
            status: "completed",
            args: { focus: "Working" },
          },
          {
            callId: "c3",
            toolName: "read_file",
            status: "completed",
            args: { path: "src/app.ts" },
          },
          {
            callId: "c4",
            toolName: "update_steps",
            status: "error",
            args: { steps: [{ title: "Broken", status: "in_progress" }] },
          },
        ],
      })
    );
    expect(html).toContain("读取文件");
    expect(html).toContain("更新执行步骤");
    expect(html).not.toContain("update_focus");
    expect(html).toContain("调用 2 次工具");
  });
});
