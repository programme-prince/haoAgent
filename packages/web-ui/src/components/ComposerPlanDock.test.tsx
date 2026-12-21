import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { MessageRecord } from "@haoagent/shared";
import { resolveActiveChannelPlan } from "../plan-steps.js";
import { ComposerPlanDock } from "./ComposerPlanDock.js";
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
  it("resolves live agy update_steps plan, hides after new user prompt, and renders progress bar", () => {
    const botMsg = makeMsg({
      id: "b1",
      status: "streaming",
      blocks: [
        {
          type: "plan",
          steps: [
            { title: "Inspect working tree changes", status: "done" },
            { title: "Review modified and added code", status: "done" },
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
      { title: "Step 2", status: "done" },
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
