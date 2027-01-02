import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MessageTimeline, parseConversationSearchHits, parseConversationSearchResult } from "./ActivityTrace.js";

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
    const structured = renderTimeline({
      ...blank,
      status: "error",
      error: { code: "EMPTY_REPLY", params: { runtimeType: "claude-sdk", attempt: 1, unsafe: "0", wake: "0" } },
      onRetryEmpty: async () => {},
    });
    expect(structured).toContain("引擎未返回有效回复（claude-sdk）。本轮未生成正文。");
    expect(structured).toContain("重试本轮");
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

  it("parses search_conversations results and renders clickable source jump buttons", () => {
    const payload = JSON.stringify({
      scope: "all_bots",
      queries: ["学校", "大学", "本科"],
      total_found: 1,
      hits: [
        {
          message_id: "msg_school_1",
          channel_id: "ch_dm_other",
          channel_name: "和前端助手聊学历",
          archived: true,
          sender_name: "用户",
          created_at: "2026-03-10T08:00:00.000Z",
          snippet: "我本科在复旦大学读计算机",
          matched_by: ["fts", "vector"],
        },
      ],
    });
    const tc = {
      callId: "conv-search-1",
      toolName: "mcp__haoagent-hub__search_conversations",
      args: { queries: ["学校", "大学", "本科"], sender: "user" },
      status: "completed" as const,
      resultPreview: payload,
    };
    const parsed = parseConversationSearchHits(tc);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      messageId: "msg_school_1",
      channelId: "ch_dm_other",
      channelName: "和前端助手聊学历",
      archived: true,
    });

    const html = renderTimeline({
      status: "streaming",
      content: "",
      thought: "",
      blocks: [{ type: "tool", callId: "conv-search-1" }],
      toolCalls: [tc],
      onJumpToMessage: () => {},
    });
    expect(html).toContain("检索历史会话");
    expect(html).toContain("trace-conv-hits");
    expect(html).toContain("和前端助手聊学历");
    expect(html).toContain("已归档");
    expect(html).toContain("语义");
    expect(html).toContain("我本科在复旦大学读计算机");
  });

  it("salvages truncated search_conversations previews and keeps hits parseable", () => {
    const payload = JSON.stringify({
      scope: "all_bots",
      queries: ["学校"],
      total_found: 3,
      hits: [
        {
          message_id: "msg_trunc_1",
          channel_id: "ch_dm_a",
          channel_name: "频道甲",
          archived: false,
          sender_name: "用户",
          created_at: "2026-03-10T08:00:00.000Z",
          snippet: "第一条命中内容，长度较长一些以便构造截断场景",
          matched_by: ["fts"],
        },
        {
          message_id: "msg_trunc_2",
          channel_id: "ch_dm_b",
          channel_name: "频道乙",
          archived: false,
          sender_name: "haohao",
          created_at: "2026-03-11T08:00:00.000Z",
          snippet: "第二条命中内容，同样比较长，后面会被预览预算截断",
          matched_by: ["fts"],
        },
        {
          message_id: "msg_trunc_3",
          channel_id: "ch_dm_c",
          channel_name: "频道丙",
          archived: true,
          sender_name: "用户",
          created_at: "2026-03-12T08:00:00.000Z",
          snippet: "第三条命中内容，位于被截断的尾部，解析时应被丢弃",
          matched_by: ["vector"],
        },
      ],
    });
    // Simulate the runtime adapter's resultPreview truncation: the tail
    // (including the closing braces) is cut mid-object.
    const truncated = payload.slice(0, payload.length - 60);
    expect(truncated.length).toBeLessThan(payload.length);
    const tc = {
      callId: "conv-search-trunc",
      toolName: "mcp__haoagent-hub__search_conversations",
      args: { queries: ["学校"] },
      status: "completed" as const,
      resultPreview: truncated,
    };
    const { hits, totalFound } = parseConversationSearchResult(tc);
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits.length).toBeLessThan(3);
    expect(totalFound).toBe(3);
    for (const hit of hits) {
      expect(hit.messageId).toMatch(/^msg_trunc_[12]$/);
      expect(hit.snippet).not.toContain("}");
    }
  });

  it("reports the backend total_found count even when the card list is capped", () => {
    const payload = JSON.stringify({
      scope: "all_bots",
      queries: ["GitHub"],
      total_found: 8,
      hits: Array.from({ length: 8 }, (_, i) => ({
        message_id: `msg_cap_${i}`,
        channel_id: `ch_dm_${i}`,
        channel_name: `频道 ${i}`,
        archived: false,
        sender_name: "用户",
        created_at: "2026-03-10T08:00:00.000Z",
        snippet: `第 ${i} 条命中，内容较短`,
        matched_by: ["fts"],
      })),
    });
    const tc = {
      callId: "conv-search-cap",
      toolName: "mcp__haoagent-hub__search_conversations",
      args: { queries: ["GitHub"] },
      status: "completed" as const,
      resultPreview: payload,
    };
    const { hits, totalFound } = parseConversationSearchResult(tc);
    expect(hits).toHaveLength(6);
    expect(totalFound).toBe(8);

    const html = renderTimeline({
      status: "streaming",
      content: "",
      thought: "",
      blocks: [{ type: "tool", callId: "conv-search-cap" }],
      toolCalls: [tc],
      onJumpToMessage: () => {},
    });
    expect(html).toContain("命中 8 条");
    expect(html).not.toContain("命中 6 条");
  });

  it("parses search_conversations hits wrapped in MCP text content blocks", () => {
    const inner = JSON.stringify({
      queries: ["学校"],
      total_found: 1,
      hits: [
        {
          message_id: "msg_mcp_wrap",
          channel_id: "ch_dm_wrap",
          channel_name: "包装频道",
          archived: false,
          sender_name: "用户",
          created_at: "2026-03-10T08:00:00.000Z",
          snippet: "MCP 包装层的命中",
          matched_by: ["fts"],
        },
      ],
    });
    const wrapped = JSON.stringify({ content: [{ type: "text", text: inner }] });
    const tc = {
      callId: "conv-search-wrap",
      toolName: "mcp__haoagent-hub__search_conversations",
      args: { queries: ["学校"] },
      status: "completed" as const,
      resultPreview: wrapped,
    };
    const parsed = parseConversationSearchHits(tc);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ messageId: "msg_mcp_wrap", channelId: "ch_dm_wrap" });
  });

  it("renders invoke_subagent with role summary and clickable toggle when subagent_info args exist", () => {
    const html = renderTimeline({
      status: "streaming",
      content: "",
      thought: "",
      blocks: [{ type: "tool", callId: "step-3" }],
      toolCalls: [
        {
          callId: "step-3",
          toolName: "invoke_subagent",
          args: {
            role: "Code Researcher",
            typeName: "research",
            prompt: "Inspect runtime adapters and report back.",
            conversationId: "child-abc-123",
          },
          status: "completed",
          resultPreview: "Code Researcher (child-abc-123)",
        },
      ],
    });
    expect(html).toContain("调用子智能体");
    expect(html).toContain("Code Researcher (research)");
    expect(html).toContain("trace-row clickable");
    expect(html).toContain('aria-expanded="false"');
  });

  it("renders collapsed context_injection block at the top of both completed and streaming timelines without treating it as a reply", () => {
    const initialBlock = {
      type: "context_injection" as const,
      mode: "initial" as const,
      delivery: "mixed" as const,
      totalTokens: 2450,
      totalChars: 6100,
      sections: [
        { kind: "base_rules" as const, layer: "static" as const, chars: 3500, estimatedTokens: 1600, content: "## 指令优先级与安全边界" },
        { kind: "persona" as const, layer: "static" as const, title: "Codex", chars: 800, estimatedTokens: 350, content: "## 当前身份与人设" },
        { kind: "memory" as const, layer: "dynamic" as const, count: 3, chars: 1800, estimatedTokens: 500, content: "<long_term_memory />" },
      ],
    };

    const doneHtml = renderTimeline({
      status: "done",
      content: "处理完成。",
      thought: "分析问题",
      toolCalls: [],
      blocks: [
        initialBlock,
        { type: "thought", text: "分析问题" },
        { type: "text", text: "处理完成。" },
      ],
    });
    expect(doneHtml).toContain("已注入初始上下文");
    expect(doneHtml).toContain("基础规范 · 身份与人设 (SOUL.md) · 长期记忆 (3)");
    expect(doneHtml).toContain("约 2.5k tokens");
    expect(doneHtml).toContain('data-injection-mode="initial"');
    expect(doneHtml).toContain('aria-expanded="false"');
    expect(doneHtml).not.toContain("context-injection-panel");
    expect(doneHtml.indexOf("已注入初始上下文")).toBeLessThan(doneHtml.indexOf("执行 1 次思考"));
    expect(doneHtml).toContain("处理完成。");

    // A streaming turn that only has context_injection so far must still show the waiting indicator.
    const liveWaitingHtml = renderTimeline({
      status: "streaming",
      content: "",
      thought: "",
      toolCalls: [],
      blocks: [initialBlock],
    });
    expect(liveWaitingHtml).toContain("已注入初始上下文");
    expect(liveWaitingHtml).toContain("activity-spinner");

    // A completed turn with ONLY context_injection and no reply still reports empty reply outcome.
    const emptyDoneHtml = renderTimeline({
      status: "done",
      content: "",
      thought: "",
      toolCalls: [],
      blocks: [
        {
          ...initialBlock,
          mode: "delta",
          sections: [initialBlock.sections[2]],
          totalTokens: 500,
          totalChars: 1800,
        },
      ],
    });
    expect(emptyDoneHtml).toContain("已注入本轮上下文");
    expect(emptyDoneHtml).toContain("未生成回复");
  });

  it("renders background Agent row with nested steps, red error reason on failure, and background_wait notice with stop warning", () => {
    const failedAgentHtml = renderTimeline({
      status: "streaming",
      content: "",
      thought: "",
      runtimeNotice: "正在等待 2 个后台子代理完成",
      runtimeNoticeMeta: {
        kind: "background_wait",
        sinceAt: new Date(Date.now() - 12_000).toISOString(),
        backgroundTaskCount: 2,
      },
      onStopTurn: () => {},
      toolCalls: [
        {
          callId: "tu_bg_ok",
          toolName: "Agent",
          args: { description: "Analyze daemon", subagent_type: "Explore", run_in_background: true },
          status: "running",
          backgroundTaskId: "t_1",
          backgroundState: "running",
          backgroundSummary: "Reading collab-engine.ts",
        },
        {
          callId: "tu_bg_fail",
          toolName: "Agent",
          args: { description: "Run audit", subagent_type: "Explore", run_in_background: true, prompt: "Audit config" },
          status: "error",
          backgroundTaskId: "t_2",
          backgroundState: "failed",
          backgroundError: "Permission denied on config.json",
          backgroundUsage: { totalTokens: 1200, toolUses: 2, durationMs: 3400 },
        },
        {
          callId: "tu_child_1",
          toolName: "Read",
          args: { file_path: "config.json" },
          status: "error",
          parentCallId: "tu_bg_fail",
          durationMs: 420,
        },
      ],
    });

    // Nested child tool call is grouped under parent Agent, NOT double-counted in top-level summary
    expect(failedAgentHtml).toContain("调用 2 次工具");
    expect(failedAgentHtml).toContain("后台子代理");
    expect(failedAgentHtml).toContain("Reading collab-engine.ts");
    // Failed background subagent auto-expands with explicit red status & reason + nested step
    expect(failedAgentHtml).toContain("trace-subagent-status is-error");
    expect(failedAgentHtml).toContain("执行失败");
    expect(failedAgentHtml).toContain("trace-subagent-error");
    expect(failedAgentHtml).toContain("Permission denied on config.json");
    expect(failedAgentHtml).toContain("config.json");
    // background_wait notice renders neutral banner + Stop warning mentioning N background subagents
    expect(failedAgentHtml).toContain("msg-conn-notice neutral");
    expect(failedAgentHtml).toContain("正在等待 2 个后台子代理完成");
    expect(failedAgentHtml).toContain("停止（同时终止 2 个后台子代理）");

    // Completed turn with a failed subagent still keeps overall neutral/ok outcome (User Decision #4)
    const doneWithFailedSubagentHtml = renderTimeline({
      status: "done",
      content: "已完成汇报，其中一个子代理因权限不足失败。",
      thought: "",
      toolCalls: [
        {
          callId: "tu_bg_fail",
          toolName: "Agent",
          args: { description: "Run audit", run_in_background: true },
          status: "error",
          backgroundTaskId: "t_2",
          backgroundState: "failed",
          backgroundError: "Permission denied on config.json",
        },
      ],
    });
    expect(doneWithFailedSubagentHtml).toContain('class="activity-status-dot ok"');
    expect(doneWithFailedSubagentHtml).toContain("已完成汇报");

    // Interrupted turn shows structured CLAUDE_BG_TASK_INTERRUPTED message
    const interruptedHtml = renderTimeline({
      status: "error",
      content: "",
      thought: "",
      toolCalls: [],
      error: { code: "CLAUDE_BG_TASK_INTERRUPTED", params: { count: 2 } },
    });
    expect(interruptedHtml).toContain("有 2 个后台子代理尚未完成，Claude Code 进程已提前退出");
  });

  it("renders multi-level nested subagent steps without dropping grandchildren and shows empty hint when no nested steps exist", () => {
    const nestedHtml = renderTimeline({
      status: "streaming",
      content: "",
      thought: "",
      toolCalls: [
        {
          callId: "tu_outer",
          toolName: "Agent",
          args: { description: "Outer agent", run_in_background: true },
          status: "error",
          backgroundTaskId: "t_outer",
          backgroundState: "failed",
          backgroundError: "Inner step failed",
        },
        {
          callId: "tu_inner_agent",
          toolName: "Agent",
          args: { description: "Inner agent", run_in_background: true },
          status: "error",
          parentCallId: "tu_outer",
        },
        {
          callId: "tu_grandchild_read",
          toolName: "Read",
          args: { file_path: "deep/secret.ts" },
          status: "error",
          parentCallId: "tu_inner_agent",
        },
      ],
    });
    // Only tu_outer is counted at top level; both inner agent and grandchild Read are visible
    expect(nestedHtml).toContain("调用 1 次工具");
    expect(nestedHtml).toContain("Inner agent");
    expect(nestedHtml).toContain("deep/secret.ts");
    expect(nestedHtml).toContain("padding-left:14px");

    const emptyNestedHtml = renderTimeline({
      status: "streaming",
      content: "",
      thought: "",
      toolCalls: [
        {
          callId: "tu_empty_bg",
          toolName: "Agent",
          args: { description: "Empty bg", run_in_background: true },
          status: "error",
          backgroundTaskId: "t_empty",
          backgroundState: "stopped",
          backgroundError: "Stopped early",
        },
      ],
    });
    expect(emptyNestedHtml).toContain("暂无嵌套工具调用记录");
  });
});
