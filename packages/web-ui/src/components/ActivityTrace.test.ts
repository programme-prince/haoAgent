import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MessageTimeline } from "./ActivityTrace.js";

function renderTimeline(overrides: Partial<React.ComponentProps<typeof MessageTimeline>> = {}) {
  return renderToStaticMarkup(React.createElement(MessageTimeline, {
    messageId: "test-message",
    status: "done",
    content: "已用搜索结果完成回答。",
    thought: "先搜索，再尝试抓取。",
    toolCalls: [
      { callId: "search", toolName: "WebSearch", args: {}, status: "completed" },
      { callId: "fetch", toolName: "WebFetch", args: {}, status: "error" },
    ],
    mentionTokens: [],
    ...overrides,
  }));
}

describe("MessageTimeline turn outcome", () => {
  it("renders historical empty turns and offers retry for a failed empty response without a trace", () => {
    const blank = { content: "", thought: "", toolCalls: [] };
    expect(renderTimeline(blank)).toContain("未生成回复");
    const html = renderTimeline({ ...blank, status: "error", content: "引擎未返回有效回复", onRetryEmpty: async () => {} });
    expect(html).toContain("重试本轮");
    expect(html).toContain("引擎未返回有效回复");
  });
  it("offers a retry action for a busy Codex thread error", () => {
    const content = "会话正被另一个 Codex 客户端占用（thread 01a28314-72b6-7a83-a73d-e252516b23cb）";
    const withRetry = renderTimeline({ status: "error", content, onRetryBusy: async () => {} });
    expect(withRetry).toContain("重试");
    expect(withRetry).toContain("会话正被另一个 Codex 客户端占用");
    const withoutRetry = renderTimeline({ status: "error", content });
    expect(withoutRetry).not.toContain(">重试<");
  });
  it("keeps the summary neutral when a tool failed and the Bot finished with a reply", () => {
    const html = renderTimeline();
    expect(html).toContain('class="activity-status-dot ok"');
    expect(html).toContain("执行 1 次思考，调用 2 次工具");
    expect(html).toContain("已用搜索结果完成回答。");
    expect(html).not.toContain("activity-summary-outcome");
  });

  it.each([
    { status: "error", content: "任务失败", tone: "err", label: "执行失败" },
    { status: "cancelled", content: "已有部分内容", tone: "warn", label: "已中断" },
    { status: "done", content: "", tone: "warn", label: "未生成回复" },
  ] as const)("shows $label from the turn outcome", ({ status, content, tone, label }) => {
    const html = renderTimeline({ status, content });
    expect(html).toContain(`class="activity-status-dot ${tone}"`);
    expect(html).toContain(label);
  });

  it("counts an attachment as a result without a text reply", () => {
    const html = renderTimeline({ content: "", hasAttachments: true });
    expect(html).toContain('class="activity-status-dot ok"');
    expect(html).not.toContain("未生成回复");
  });
});

describe("MessageTimeline completed collapse & streaming expansion", () => {
  it.each(["", "已有部分输出"])("shows the upstream notice while the daemon is connected (%s)", content => {
    const html = renderTimeline({ status: "streaming", content, thought: "", toolCalls: [],
      runtimeNotice: "Codex 正在重连（1/3）" });
    expect(html).toContain("Codex 正在重连（1/3）");
    expect(html).not.toContain("思考中...");
    expect(html).not.toContain("立即重连");
  });

  it("renders a neutral notice for long-running tools and a warn notice with retry for model stalls", () => {
    const toolHtml = renderTimeline({
      status: "streaming",
      content: "",
      thought: "",
      toolCalls: [{ callId: "t1", toolName: "Bash", args: { command: "pnpm test" }, status: "running" }],
      runtimeNotice: "工具「Bash: pnpm test」已持续运行超过 90 秒",
      runtimeNoticeMeta: { kind: "stall_tool", sinceAt: new Date(Date.now() - 95_000).toISOString(), toolName: "Bash: pnpm test" },
      onStopTurn: () => {},
      onStopAndRetry: () => {},
    });
    expect(toolHtml).toContain("msg-conn-notice neutral");
    expect(toolHtml).toContain("停止");
    expect(toolHtml).not.toContain("停止并重试");

    const modelHtml = renderTimeline({
      status: "streaming",
      content: "",
      thought: "",
      toolCalls: [],
      runtimeNotice: "超过 90 秒未检测到新输出或步骤推进",
      runtimeNoticeMeta: { kind: "stall_model", sinceAt: new Date(Date.now() - 95_000).toISOString() },
      onStopTurn: () => {},
      onStopAndRetry: () => {},
    });
    expect(modelHtml).toContain("msg-conn-notice warn");
    expect(modelHtml).toContain("停止");
    expect(modelHtml).toContain("停止并重试");

    const compactHtml = renderTimeline({
      status: "streaming",
      content: "",
      thought: "",
      toolCalls: [],
      runtimeNotice: "压缩上下文",
      runtimeNoticeMeta: { kind: "compacting", sinceAt: new Date(Date.now() - 8_000).toISOString() },
      onStopTurn: () => {},
      onStopAndRetry: () => {},
    });
    expect(compactHtml).toContain("trace-entry-status running compacting");
    expect(compactHtml).toContain("trace-row-label");
    expect(compactHtml).toContain("activity-spinner");
    expect(compactHtml).toContain("压缩上下文");
    expect(compactHtml).not.toContain("msg-conn-notice");

    const thinkHtml = renderTimeline({
      status: "streaming",
      content: "",
      thought: "",
      toolCalls: [{ callId: "t2", toolName: "Bash", args: { command: "pnpm build" }, status: "completed" }],
      runtimeNotice: "等待下一步响应",
      runtimeNoticeMeta: { kind: "thinking", sinceAt: new Date(Date.now() - 5_000).toISOString() },
      onStopTurn: () => {},
      onStopAndRetry: () => {},
    });
    expect(thinkHtml).toContain("trace-entry-status running thinking");
    expect(thinkHtml).toContain("等待下一步响应");
    expect(thinkHtml).not.toContain("msg-conn-notice");
  });

  it("collapses all pre-final thoughts, tools, and intermediate narration into one summary after completion", () => {
    const html = renderTimeline({
      blocks: [
        { type: "thought", text: "检查题源文件。" },
        { type: "text", text: "好，我来提交并推送。先确认代理端口和 git 状态：" },
        { type: "thought", text: "准备运行命令检查目录。" },
        { type: "tool", callId: "c1" },
        { type: "tool", callId: "c2" },
        { type: "text", text: "已完成全部处理。" },
      ],
      toolCalls: [
        { callId: "c1", toolName: "Bash", args: { command: "ls -la" }, status: "completed", resultPreview: "ok" },
        { callId: "c2", toolName: "Read", args: { path: "a/b.docx" }, status: "completed" },
      ],
    });

    expect(html).toContain("执行 2 次思考，调用 2 次工具");
    expect(html).not.toContain("好，我来提交并推送");
    expect(html).toContain("已完成全部处理。");
  });

  it("keeps all process segments and intermediate text expanded while streaming", () => {
    const html = renderTimeline({
      status: "streaming",
      blocks: [
        { type: "thought", text: "先确认状态。" },
        { type: "text", text: "先确认代理端口和 git 状态：" },
        { type: "tool", callId: "c1" },
        { type: "thought", text: "正在分析输出结果并准备下一步。" },
      ],
      toolCalls: [
        {
          callId: "c1",
          toolName: "Bash",
          args: { command: "Get-ChildItem" },
          status: "completed",
          resultPreview: "Name Length",
        },
      ],
    });

    expect(html).toContain("trace-group-list");
    expect(html).toContain("先确认代理端口和 git 状态：");
    expect(html).toContain("运行命令");
    expect(html).toContain("Get-ChildItem");
    expect(html).toContain("正在思考");
    expect(html).toContain("trace-thought-body");
  });

  it("keeps mid-turn context compaction in chronological order between collapsed process segments after completion", () => {
    const html = renderTimeline({
      status: "done",
      blocks: [
        { type: "thought", text: "压缩前先读取文件。" },
        { type: "tool", callId: "c1" },
        { type: "compaction", before: 120000, after: 18000 },
        { type: "thought", text: "压缩后继续检查并验证。" },
        { type: "tool", callId: "c2" },
        { type: "tool", callId: "c3" },
        { type: "text", text: "全部检查通过。" },
      ],
      toolCalls: [
        { callId: "c1", toolName: "Read", args: { path: "a.ts" }, status: "completed" },
        { callId: "c2", toolName: "Edit", args: { path: "a.ts" }, status: "completed" },
        { callId: "c3", toolName: "Bash", args: { command: "pnpm test" }, status: "completed" },
      ],
    });

    const firstSummaryIdx = html.indexOf("执行 1 次思考，调用 1 次工具");
    const compactionIdx = html.indexOf("上下文已压缩 · 120k → 18k 个 token");
    const secondSummaryIdx = html.indexOf("执行 1 次思考，调用 2 次工具");
    const finalReplyIdx = html.indexOf("全部检查通过。");

    expect(firstSummaryIdx).toBeGreaterThan(-1);
    expect(compactionIdx).toBeGreaterThan(firstSummaryIdx);
    expect(secondSummaryIdx).toBeGreaterThan(compactionIdx);
    expect(finalReplyIdx).toBeGreaterThan(secondSummaryIdx);
  });

  it("keeps leading context compaction at the top and attaches turn failure outcome only to the final process segment", () => {
    const leadingHtml = renderTimeline({
      status: "done",
      blocks: [
        { type: "compaction" },
        { type: "thought", text: "开始执行。" },
        { type: "text", text: "完成。" },
      ],
      toolCalls: [],
    });
    expect(leadingHtml.indexOf("上下文已压缩")).toBeLessThan(leadingHtml.indexOf("执行 1 次思考"));

    const failedHtml = renderTimeline({
      status: "error",
      content: "运行出错",
      blocks: [
        { type: "thought", text: "前半段。" },
        { type: "compaction" },
        { type: "thought", text: "后半段。" },
        { type: "text", text: "运行出错" },
      ],
      toolCalls: [],
    });
    expect(failedHtml.match(/activity-summary-outcome err/g)).toHaveLength(1);
    expect(failedHtml.indexOf("上下文已压缩")).toBeLessThan(failedHtml.indexOf("执行失败"));
  });

  it("renders a resume action button for interrupted cancelled turns without a live spinner", () => {
    const html = renderTimeline({
      status: "cancelled",
      content: "",
      thought: "正在执行脚本。",
      toolCalls: [
        { callId: "cmd-1", toolName: "Bash", args: { command: "python sculpt.py" }, status: "running" },
      ],
      onResumeTask: async () => {},
    });
    expect(html).toContain('class="activity-status-dot warn"');
    expect(html).toContain("已中断");
    expect(html).toContain("继续任务");
    expect(html).not.toContain("activity-spinner");
  });

  it("renders a thumbnail when a tool reads an image inside a known root", () => {
    const html = renderTimeline({
      status: "streaming",
      content: "",
      thought: "",
      imageRoots: { botsDir: "C:\\Users\\me\\.haoagent\\bots", channelId: "ch_dm_maomao" },
      blocks: [{ type: "tool", callId: "read-img" }],
      toolCalls: [{
        callId: "read-img",
        toolName: "Read",
        args: { file_path: "C:\\Users\\me\\.haoagent\\bots\\maomao\\workspace\\uploads\\shot.png" },
        status: "completed",
      }],
    });
    expect(html).toContain('class="trace-image-strip single"');
    expect(html).toContain("/api/v1/bots/maomao/file/raw?path=workspace%2Fuploads%2Fshot.png");
    expect(html).toContain("查看图片 shot.png");
  });

  it("keeps read images visible as thumbnails after the process steps collapse", () => {
    const html = renderTimeline({
      status: "done",
      content: "图片看完了。",
      thought: "",
      imageRoots: { botsDir: "C:\\Users\\me\\.haoagent\\bots", channelId: "ch_dm_maomao" },
      blocks: [
        { type: "tool", callId: "read-img" },
        { type: "text", text: "图片看完了。" },
      ],
      toolCalls: [{
        callId: "read-img",
        toolName: "Read",
        args: { file_path: "C:\\Users\\me\\.haoagent\\bots\\maomao\\workspace\\uploads\\shot.png" },
        status: "completed",
      }],
    });
    expect(html).toContain('class="trace-image-strip single"');
    expect(html).toContain("查看图片 shot.png");
  });

  it("collects a batch of read images into one strip", () => {
    const html = renderTimeline({
      status: "streaming",
      content: "",
      thought: "",
      imageRoots: { botsDir: "C:\\Users\\me\\.haoagent\\bots", channelId: "ch_dm_maomao" },
      blocks: [
        { type: "tool", callId: "read-a" },
        { type: "tool", callId: "read-b" },
        { type: "tool", callId: "read-c" },
      ],
      toolCalls: [
        { callId: "read-a", toolName: "Read", args: { file_path: "C:\\Users\\me\\.haoagent\\bots\\maomao\\workspace\\uploads\\a.png" }, status: "completed" },
        { callId: "read-b", toolName: "Read", args: { file_path: "C:\\Users\\me\\.haoagent\\bots\\maomao\\workspace\\uploads\\b.png" }, status: "completed" },
        { callId: "read-c", toolName: "Read", args: { file_path: "C:\\Users\\me\\.haoagent\\bots\\maomao\\workspace\\uploads\\c.png" }, status: "completed" },
      ],
    });
    expect(html.match(/class="trace-image-strip/g)).toHaveLength(1);
    expect(html).toContain("本轮读取的 3 张图片");
    expect(html).not.toContain("trace-image-strip single");
  });

  it("keeps the plain path row when an image cannot be served from a known root", () => {
    const html = renderTimeline({
      status: "streaming",
      content: "",
      thought: "",
      imageRoots: { botsDir: "C:\\Users\\me\\.haoagent\\bots", channelId: "ch_dm_maomao" },
      blocks: [{ type: "tool", callId: "read-img" }],
      toolCalls: [{
        callId: "read-img",
        toolName: "Read",
        args: { file_path: "C:\\Windows\\shot.png" },
        status: "completed",
      }],
    });
    expect(html).not.toContain("trace-image");
    expect(html).toContain("读取文件");
  });

  it("shows live pill only for running commands and uses subtle hover icon for finished commands", () => {
    const html = renderTimeline({
      status: "streaming",
      content: "",
      thought: "",
      blocks: [
        { type: "tool", callId: "cmd-done" },
        { type: "tool", callId: "cmd-live" },
      ],
      toolCalls: [
        { callId: "cmd-done", toolName: "Bash", args: { command: "echo hi" }, status: "completed", resultPreview: "hi" },
        { callId: "cmd-live", toolName: "Bash", args: { command: "pnpm test" }, status: "running", supportsLiveOutput: true },
      ],
      onOpenToolOutput: () => {},
    });
    expect(html).toContain('class="trace-output-btn subtle" data-call-id="cmd-done"');
    expect(html).toContain('class="trace-output-btn live" data-call-id="cmd-live"');
    expect(html).toContain("查看实时输出");
    expect(html).not.toContain(">终端视图<");
  });
});
