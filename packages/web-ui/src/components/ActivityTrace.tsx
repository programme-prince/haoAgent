import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  isInteractiveRuntimeType,
  type ChannelRecord,
  type CompactionBlock,
  type MessageRecord,
  type MessageRevisionRecord,
  type MessageStatus,
  type MessageTimelineBlock,
  type RuntimeNoticeMeta,
  type RuntimeType,
  type SteeringTimelineBlock,
  type SubsessionTimelineBlock,
  type ToolCallSnapshot,
} from "@haoagent/shared";
import type { WsConnectionState } from "../api.js";
import {
  IconBrain,
  IconChevronDown,
  IconChevronUp,
  IconDeliverFile,
  IconEdit,
  IconFile,
  IconSearch,
  IconTerminal,
  IconThoughtNode,
  IconToolSpark,
} from "../icons.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { resolveChatFile, toolFilePaths, type ChatFiles } from "../chat-files.js";
import { detectLanguage, highlightCodeLines } from "../code-highlight.js";
import { fileChangeRows, fileChanges, type FileChange } from "../file-changes.js";
import { SubsessionCard } from "./SubsessionCard.js";
import { BotDispatchCapsule } from "./BotDispatchCapsule.js";
import type {
  ApprovalRecord,
  BotConfig,
  BotDispatchStatus,
  BotDispatchTimelineBlock,
  GroupMilestoneTimelineBlock,
} from "@haoagent/shared";
import { ThoughtBody } from "./ThoughtTranslation.js";
import { formatByteCount, formatInlineOutputPreview, type ToolOutputEntry } from "../tool-outputs.js";
import { isToolImagePath, resolveToolImage, type ToolImageRoots, type ToolImageTarget } from "../tool-image.js";
import {
  extractPlanStepsFromArgs,
  FOCUS_TOOL_NAME_RE,
  normalizePlanStepStatus,
  PLAN_TOOL_NAME_RE,
} from "../plan-steps.js";

type ToolCategory = "read" | "write" | "cmd" | "search" | "memory" | "collab" | "deliver" | "other";

interface FormattedToolStep {
  verb: string;
  target: string;
  fullTarget?: string;
  displayCommand?: string;
  category: ToolCategory;
}

interface ResolvedToolStep {
  tc: ToolCallSnapshot;
  changes: FileChange[];
  info: FormattedToolStep;
  effectiveStatus: ToolCallSnapshot["status"];
}

type CompactionItem = { kind: "compaction"; key: string; block: CompactionBlock };
function renderCompaction({ key, block: { before, after } }: CompactionItem) {
  const format = (n: number) => n >= 1000 ? `${Number((n / 1000).toFixed(1))}k` : String(n);
  const detail = before != null && after != null ? `${format(before)} → ${format(after)}`
    : before != null ? `压缩前 ${format(before)}` : after != null ? `压缩后 ${format(after)}` : "";
  return <div key={key} className="context-compaction">上下文已压缩{detail && ` · ${detail} 个 token`}</div>;
}

type SteeringItem = { kind: "steering"; key: string; block: SteeringTimelineBlock };
function renderSteering({ key, block }: SteeringItem, mentionTokens?: string[]) {
  return (
    <div key={key} className="timeline-steering-row" data-steering-id={block.id}>
      <div className="msg-user-bubble">
        <MarkdownContent
          content={block.content}
          mentionTokens={mentionTokens}
          preserveLineBreaks
          className="md-body-user"
        />
        {block.attachments && block.attachments.length > 0 && (
          <div className="timeline-steering-attachments">
            {block.attachments.map((att, idx) => (
              <span key={`${att.path}-${idx}`} className="timeline-steering-att">
                {att.name || att.path}
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

type TimelineItem =
  | CompactionItem
  | SteeringItem
  | { kind: "thought"; key: string; text: string }
  | { kind: "text"; key: string; text: string }
  | { kind: "tool"; key: string; step: ResolvedToolStep }
  | { kind: "subsession"; key: string; block: SubsessionTimelineBlock }
  | { kind: "bot_dispatch"; key: string; block: BotDispatchTimelineBlock }
  | { kind: "group_milestone"; key: string; block: GroupMilestoneTimelineBlock };

type ProcessEntry =
  | { kind: "thought"; key: string; text: string }
  | { kind: "tool"; key: string; step: ResolvedToolStep };

type TimelineSegment =
  | CompactionItem
  | SteeringItem
  | { kind: "process"; key: string; entries: ProcessEntry[] }
  | { kind: "text"; key: string; text: string }
  | { kind: "subsession"; key: string; block: SubsessionTimelineBlock }
  | { kind: "bot_dispatch"; key: string; block: BotDispatchTimelineBlock }
  | { kind: "group_milestone"; key: string; block: GroupMilestoneTimelineBlock };

function extractLegacySubsessionBlock(tc: ToolCallSnapshot): SubsessionTimelineBlock | null {
  const shortName = (tc.toolName || "").replace(/^mcp__[^_]+__/, "").replace(/^mcp__.*__/, "").toLowerCase();
  if (shortName !== "dispatch_subsession") return null;
  const preview = tc.resultPreview || "";
  let sessionId = "";
  let title = pickStr(tc.args ?? {}, ["title"]);
  let runtimeType: RuntimeType | undefined;
  let taskId: string | undefined;
  let model: string | undefined;
  let reasoningEffort: SubsessionTimelineBlock["reasoningEffort"];
  let profile: SubsessionTimelineBlock["profile"];
  let selectionReason: string | undefined;
  let routingNote: string | undefined;
  const isInteractiveRt = (v: unknown): v is RuntimeType => isInteractiveRuntimeType(v);
  const isValidEffort = (v: unknown): v is NonNullable<SubsessionTimelineBlock["reasoningEffort"]> =>
    v === "low" || v === "medium" || v === "high" || v === "xhigh" || v === "max";
  const isValidProfile = (v: unknown): v is NonNullable<SubsessionTimelineBlock["profile"]> =>
    v === "inherit" || v === "fast" || v === "coding" || v === "deep";

  try {
    const parsed = JSON.parse(preview) as Record<string, unknown>;
    if (typeof parsed.session_id === "string") sessionId = parsed.session_id;
    if (typeof parsed.title === "string" && parsed.title.trim()) title = parsed.title.trim();
    if (isInteractiveRt(parsed.runtime_type)) runtimeType = parsed.runtime_type;
    if (typeof parsed.task_id === "string") taskId = parsed.task_id;
    if (typeof parsed.model === "string" && parsed.model.trim()) model = parsed.model.trim();
    if (isValidEffort(parsed.reasoning_effort)) reasoningEffort = parsed.reasoning_effort;
    if (isValidProfile(parsed.profile)) profile = parsed.profile;
    if (typeof parsed.selection_reason === "string" && parsed.selection_reason.trim()) {
      selectionReason = parsed.selection_reason.trim();
    }
    if (typeof parsed.routing_note === "string" && parsed.routing_note.trim()) {
      routingNote = parsed.routing_note.trim();
    }
  } catch {
    const idMatch = preview.match(/\b(ch_dm_[A-Za-z0-9_]+)\b/);
    if (idMatch) sessionId = idMatch[1];
  }

  if (!sessionId) return null;
  const rawRt = pickStr(tc.args ?? {}, ["runtime_type", "runtimeType"]);
  if (!runtimeType && isInteractiveRt(rawRt)) {
    runtimeType = rawRt;
  }
  const rawModel = pickStr(tc.args ?? {}, ["model"]);
  if (!model && rawModel) model = rawModel;
  const rawEffort = pickStr(tc.args ?? {}, ["reasoning_effort", "reasoningEffort"]);
  if (!reasoningEffort && isValidEffort(rawEffort)) reasoningEffort = rawEffort;
  const rawProfile = pickStr(tc.args ?? {}, ["profile"]);
  if (!profile && isValidProfile(rawProfile)) profile = rawProfile;
  const rawReason = pickStr(tc.args ?? {}, ["selection_reason", "selectionReason"]);
  if (!selectionReason && rawReason) selectionReason = rawReason;
  const taskSnippet = pickStr(tc.args ?? {}, ["task"]).replace(/\s+/g, " ");
  return {
    type: "subsession",
    kind: pickStr(tc.args ?? {}, ["session_id", "sessionId"]) ? "reused" : "dispatched",
    sessionId,
    taskId,
    title: title || "分会话任务",
    runtimeType,
    model,
    reasoningEffort,
    profile,
    selectionReason,
    routingNote,
    summary: taskSnippet.length > 120 ? `${taskSnippet.slice(0, 120)}…` : taskSnippet || undefined,
  };
}

function basenameOf(rawPath: string): string {
  const cleaned = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length === 0) return rawPath;
  if (parts.length === 1) return parts[0];
  return parts.slice(-2).join("/");
}

function pickStr(args: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const val = args[k];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

function unwrapShellCommand(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  let inner = trimmed;
  const psMatch = trimmed.match(
    /^["']?(?:[A-Za-z]:\\[^"']*\\)?(?:powershell|pwsh)(?:\.exe)?["']?\s+(?:-[A-Za-z]+\s+)*-(?:Command|EncodedCommand|c)\s+([\s\S]+)$/i
  );
  if (psMatch) {
    inner = psMatch[1].trim();
  } else {
    const cmdMatch = trimmed.match(
      /^["']?(?:[A-Za-z]:\\[^"']*\\)?cmd(?:\.exe)?["']?\s+\/[cCkK]\s+([\s\S]+)$/i
    );
    if (cmdMatch) {
      inner = cmdMatch[1].trim();
    } else {
      const shMatch = trimmed.match(
        /^["']?(?:\/[\w./-]*\/)?(?:bash|zsh|sh)["']?\s+-[a-z]*c\s+([\s\S]+)$/i
      );
      if (shMatch) inner = shMatch[1].trim();
    }
  }

  if (
    inner.length >= 2 &&
    ((inner.startsWith('"') && inner.endsWith('"')) ||
      (inner.startsWith("'") && inner.endsWith("'")))
  ) {
    inner = inner.slice(1, -1).trim();
  }

  return inner.replace(/\s+/g, " ");
}

function looksLikeShellCommand(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/^["']?(?:[A-Za-z]:\\[^"']*\\)?(?:powershell|pwsh|cmd)(?:\.exe)?["']?\s+/i.test(t)) {
    return true;
  }
  if (/^["']?(?:\/[\w./-]*\/)?(?:bash|zsh|sh)["']?\s+-[a-z]*c\s+/i.test(t)) {
    return true;
  }
  return false;
}

function formatThoughtPreview(text: string): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  return compact.length > 180 ? `${compact.slice(0, 180)}…` : compact;
}

interface ParsedConvSearchHit {
  messageId: string;
  channelId: string;
  channelName: string;
  archived: boolean;
  senderName: string;
  createdAt: string;
  snippet: string;
  matchedBy: string[];
}

export interface ParsedConvSearchSummary {
  hits: ParsedConvSearchHit[];
  totalFound: number | null;
}

/** Close any brackets left open by a truncated JSON prefix; null if it ends mid-string. */
function autoCloseBrackets(prefix: string): string | null {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (const ch of prefix) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") stack.push(ch === "{" ? "}" : "]");
    else if (ch === "}" || ch === "]") stack.pop();
  }
  if (inString) return null;
  return prefix + stack.reverse().join("");
}

/** Truncated JSON salvage: cut back to the last complete structural boundary and retry. */
function salvageTruncatedJson(raw: string): unknown {
  for (let end = raw.length - 1; end > 0; end--) {
    const ch = raw[end];
    if (ch !== "}" && ch !== "]") continue;
    const candidate = autoCloseBrackets(raw.slice(0, end + 1));
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // keep scanning back
    }
  }
  return null;
}

function parseHitsPayload(parsed: unknown): ParsedConvSearchHit[] {
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { hits?: unknown[] }).hits)) {
    return [];
  }
  const out: ParsedConvSearchHit[] = [];
  for (const item of (parsed as { hits: Array<Record<string, unknown>> }).hits) {
    const messageId = typeof item.message_id === "string" ? item.message_id : "";
    const channelId = typeof item.channel_id === "string" ? item.channel_id : "";
    const snippet = typeof item.snippet === "string" ? item.snippet : "";
    if (!messageId || !channelId || !snippet) continue;
    out.push({
      messageId,
      channelId,
      channelName: typeof item.channel_name === "string" && item.channel_name ? item.channel_name : channelId,
      archived: item.archived === true,
      senderName: typeof item.sender_name === "string" && item.sender_name ? item.sender_name : "用户",
      createdAt: typeof item.created_at === "string" ? item.created_at : "",
      snippet,
      matchedBy: Array.isArray(item.matched_by) ? item.matched_by.map(String) : [],
    });
  }
  return out.slice(0, 6);
}

export function parseConversationSearchHits(tc: ToolCallSnapshot): ParsedConvSearchHit[] {
  return parseConversationSearchResult(tc).hits;
}

export function parseConversationSearchResult(tc: ToolCallSnapshot): ParsedConvSearchSummary {
  const shortName = (tc.toolName || "").replace(/^mcp__[^_]+__/, "").replace(/^mcp__.*__/, "").toLowerCase();
  if (shortName !== "search_conversations" || !tc.resultPreview) return { hits: [], totalFound: null };
  const tryParse = (raw: string): unknown => {
    try {
      return JSON.parse(raw);
    } catch {
      // resultPreview is truncated to a char budget by the runtime adapter, so the
      // tail of the JSON is often missing — salvage the complete prefix instead.
      return salvageTruncatedJson(raw);
    }
  };
  let parsed = tryParse(tc.resultPreview);
  if (
    parsed &&
    typeof parsed === "object" &&
    Array.isArray((parsed as { content?: unknown[] }).content)
  ) {
    const firstText = (parsed as { content: Array<{ type?: string; text?: string }> }).content.find(
      (c) => c?.type === "text" && typeof c.text === "string"
    );
    if (firstText?.text) parsed = tryParse(firstText.text);
  }
  const hits = parseHitsPayload(parsed);
  const totalRaw = parsed && typeof parsed === "object" ? (parsed as { total_found?: unknown }).total_found : undefined;
  const totalFound = typeof totalRaw === "number" && Number.isFinite(totalRaw) ? totalRaw : null;
  return { hits, totalFound };
}

function formatToolStep(tc: ToolCallSnapshot): FormattedToolStep {
  const rawName = (tc.toolName || "tool").trim();
  const shortName = rawName.replace(/^mcp__[^_]+__/, "").replace(/^mcp__.*__/, "");
  const lower = shortName.toLowerCase();
  const args = tc.args ?? {};
  const itemType = typeof args.type === "string" ? args.type.toLowerCase() : "";
  if (lower === "wait_subsessions" && tc.status === "completed") {
    const result = tc.resultPreview || JSON.stringify(args.result ?? "");
    if (result.includes("分会话仍在运行")) return { verb: "等待分会话结果", target: "分会话仍在运行", category: "collab" };
  }

  if (PLAN_TOOL_NAME_RE.test(shortName)) {
    const planSteps = extractPlanStepsFromArgs(args) ?? [];
    const done = planSteps.filter((s) => normalizePlanStepStatus(s.status) === "done").length;
    const active = planSteps.find((s) => normalizePlanStepStatus(s.status) === "in_progress");
    const target =
      planSteps.length > 0
        ? active
          ? `${done}/${planSteps.length} · ${active.title}`
          : `${done}/${planSteps.length} 已完成`
        : "";
    return { verb: "更新执行步骤", target, fullTarget: target || undefined, category: "other" };
  }
  if (FOCUS_TOOL_NAME_RE.test(shortName)) {
    const focus = pickStr(args, ["focus"]);
    return { verb: "更新当前状态", target: focus, fullTarget: focus || undefined, category: "other" };
  }

  if (lower === "read" || lower === "read_file" || lower === "view_file") {
    const p = pickStr(args, ["file_path", "path", "Path", "target_file", "TargetFile", "AbsolutePath"]);
    return { verb: "读取文件", target: p ? basenameOf(p) : "文件", fullTarget: p || undefined, category: "read" };
  }

  if (
    lower === "edit" ||
    lower === "multiedit" ||
    lower === "edit_file" ||
    lower === "replace_file_content" ||
    lower === "multi_replace_file_content"
  ) {
    const p = pickStr(args, ["file_path", "path", "Path", "target_file", "TargetFile", "AbsolutePath"]);
    return { verb: "编辑文件", target: p ? basenameOf(p) : "文件", fullTarget: p || undefined, category: "write" };
  }
  if (lower === "write" || lower === "write_file" || lower === "write_to_file" || lower === "filechange" || itemType === "filechange") {
    const p = pickStr(args, ["file_path", "path", "Path", "target_file", "TargetFile", "AbsolutePath"]);
    return { verb: "写入文件", target: p ? basenameOf(p) : "文件", fullTarget: p || undefined, category: "write" };
  }

  if (
    lower === "bash" ||
    lower === "commandexecution" ||
    lower === "run_command" ||
    lower === "shell" ||
    lower === "powershell" ||
    itemType === "commandexecution" ||
    looksLikeShellCommand(rawName)
  ) {
    const cmd = pickStr(args, ["command", "cmd", "CommandLine"]) || (looksLikeShellCommand(rawName) ? rawName : "");
    const unwrapped = unwrapShellCommand(cmd);
    const preview = unwrapped || cmd.replace(/\s+/g, " ");
    return {
      verb: "运行命令",
      target: preview ? (preview.length > 140 ? `${preview.slice(0, 140)}…` : preview) : "终端命令",
      fullTarget: cmd || undefined,
      displayCommand: unwrapped || cmd || undefined,
      category: "cmd",
    };
  }

  if (lower === "ls" || lower === "list_dir" || lower === "listdir") {
    const p = pickStr(args, ["path", "Path", "dir", "directory", "DirectoryPath"]);
    return { verb: "查看目录", target: p ? basenameOf(p) : ".", fullTarget: p || undefined, category: "read" };
  }
  if (lower === "grep" || lower === "glob" || lower === "search" || lower === "find_by_name" || lower === "grep_search") {
    const pat = pickStr(args, ["pattern", "Pattern", "query", "Query", "regex"]);
    const p = pickStr(args, ["path", "Path", "dir", "SearchPath", "SearchDirectory"]);
    const label = pat ? `"${pat.slice(0, 48)}"${p ? ` · ${basenameOf(p)}` : ""}` : p ? basenameOf(p) : "代码库";
    return { verb: "搜索", target: label, fullTarget: pat || p || undefined, category: "search" };
  }

  if (lower === "websearch" || lower === "search_web") {
    const q = pickStr(args, ["query", "Query", "q"]);
    return { verb: "检索网页", target: q ? q.slice(0, 64) : "网络信息", fullTarget: q || undefined, category: "search" };
  }
  if (lower === "webfetch" || lower === "fetch" || lower === "read_url_content") {
    const u = pickStr(args, ["url", "Url"]);
    return { verb: "抓取网页", target: u ? u.slice(0, 72) : "URL", fullTarget: u || undefined, category: "read" };
  }

  const hubMap: Record<string, { verb: string; keys: string[]; cat: ToolCategory }> = {
    search_memory: { verb: "检索记忆", keys: ["query"], cat: "memory" },
    save_memory: { verb: "保存记忆", keys: ["content"], cat: "memory" },
    forget_memory: { verb: "遗忘记忆", keys: ["query", "id"], cat: "memory" },
    search_memories: { verb: "检索记忆", keys: ["query"], cat: "memory" },
    search_experiences: { verb: "检索经历", keys: ["query"], cat: "memory" },
    list_facts: { verb: "列出事实", keys: ["category", "scope"], cat: "memory" },
    list_experiences: { verb: "列出经历", keys: ["scope"], cat: "memory" },
    save_fact: { verb: "保存事实", keys: ["text"], cat: "memory" },
    edit_fact: { verb: "编辑事实", keys: ["text", "id"], cat: "memory" },
    delete_fact: { verb: "删除事实", keys: ["text", "id"], cat: "memory" },
    save_experience: { verb: "保存经历", keys: ["title"], cat: "memory" },
    delete_experience: { verb: "删除经历", keys: ["id"], cat: "memory" },
    create_candidate: { verb: "提交记忆候选", keys: ["text"], cat: "memory" },
    list_candidates: { verb: "查看记忆候选", keys: ["scope"], cat: "memory" },
    memory_history: { verb: "查看记忆历史", keys: ["scope"], cat: "memory" },
    list_bots: { verb: "查看协作 Bot", keys: [], cat: "collab" },
    send_to_bot: { verb: "委派给", keys: ["target_bot_id", "message"], cat: "collab" },
    list_available_models: { verb: "查询可用模型", keys: ["runtime_type", "provider", "query"], cat: "read" },
    dispatch_subsession: { verb: "派发分会话", keys: ["title", "runtime_type", "model", "reasoning_effort"], cat: "collab" },
    wait_subsessions: { verb: "等待分会话结果", keys: [], cat: "collab" },
    list_subsessions: { verb: "查看分会话列表", keys: [], cat: "read" },
    post_to_channel: { verb: "发布频道消息", keys: ["content"], cat: "collab" },
    get_channel_context: { verb: "读取频道上下文", keys: [], cat: "read" },
    list_channels: { verb: "查看活跃频道", keys: [], cat: "read" },
    read_channel_messages: { verb: "读取其他频道", keys: ["channel_id", "around_message_id"], cat: "read" },
    search_conversations: { verb: "检索历史会话", keys: ["query"], cat: "search" },
    create_item: { verb: "创建工作项", keys: ["title"], cat: "collab" },
    update_item: { verb: "更新工作项", keys: ["status", "item_id"], cat: "collab" },
    get_item: { verb: "查看工作项", keys: ["item_id"], cat: "read" },
    list_items: { verb: "列出工作项", keys: [], cat: "read" },
    close_item: { verb: "关闭工作项", keys: ["item_id"], cat: "collab" },
    propose_action: { verb: "发起确认卡片", keys: ["title", "kind"], cat: "collab" },
    send_artifact: { verb: "交付文件", keys: ["path", "filename"], cat: "deliver" },
    create_automation: { verb: "创建自动化", keys: ["name"], cat: "collab" },
    list_automations: { verb: "查看自动化列表", keys: [], cat: "read" },
  };
  const hub = hubMap[lower];
  if (hub) {
    let val = pickStr(args, hub.keys);
    if (lower === "search_conversations") {
      const queriesArr = Array.isArray(args.queries)
        ? args.queries.map((q) => String(q || "").trim()).filter(Boolean)
        : [];
      const combined = queriesArr.length > 0 ? queriesArr.join(" / ") : val;
      const { hits, totalFound } = tc.status === "completed" ? parseConversationSearchResult(tc) : { hits: [], totalFound: null };
      // total_found is the backend count; the card list itself is capped at 6,
      // so report the backend total when present instead of hits.length.
      const hitCount = totalFound ?? (hits.length > 0 ? hits.length : null);
      const hitLabel = hitCount !== null ? ` · 命中 ${hitCount} 条` : "";
      val = combined ? `${combined}${hitLabel}` : hitLabel ? `命中 ${hitCount} 条` : "历史会话";
    }
    return {
      verb: hub.verb,
      target: val ? (val.length > 96 ? `${val.slice(0, 96)}…` : val) : "",
      fullTarget: val || undefined,
      category: hub.cat,
    };
  }

  const firstVal = Object.values(args).find((v) => typeof v === "string" && v.trim()) as string | undefined;
  if (shortName.length > 36 && /\s/.test(shortName)) {
    const compact = shortName.replace(/\s+/g, " ");
    return {
      verb: "执行操作",
      target: compact.length > 120 ? `${compact.slice(0, 120)}…` : compact,
      fullTarget: shortName,
      category: "other",
    };
  }
  return {
    verb: shortName.length > 36 ? `${shortName.slice(0, 36)}…` : shortName,
    target: firstVal ? (firstVal.length > 84 ? `${firstVal.slice(0, 84)}…` : firstVal) : "",
    fullTarget: firstVal || (shortName.length > 36 ? shortName : undefined),
    category: "other",
  };
}

function buildProcessSummary(entries: Array<{ kind: string }>): string {
  let thoughtCount = 0;
  let toolCount = 0;
  for (const entry of entries) {
    if (entry.kind === "thought") thoughtCount++;
    else if (entry.kind === "tool") toolCount++;
  }
  const parts: string[] = [];
  if (thoughtCount > 0) parts.push(`执行 ${thoughtCount} 次思考`);
  if (toolCount > 0) parts.push(`调用 ${toolCount} 次工具`);
  return parts.length > 0 ? parts.join("，") : "执行过程";
}

function renderCategoryIcon(category: ToolCategory) {
  switch (category) {
    case "read":
      return <IconFile size={13} />;
    case "write":
      return <IconEdit size={13} />;
    case "cmd":
      return <IconTerminal size={13} />;
    case "search":
      return <IconSearch size={13} />;
    case "memory":
      return <IconBrain size={13} />;
    case "deliver":
      return <IconDeliverFile size={13} />;
    default:
      return <IconToolSpark size={14} />;
  }
}

function CopyActionButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!text) return;
    navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(true);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => setCopied(false), 1400);
      },
      () => {}
    );
  };

  return (
    <button
      type="button"
      className={`trace-copy-btn ${copied ? "copied" : ""}`}
      onClick={handleCopy}
      title={copied ? "已复制" : "复制内容"}
    >
      {copied ? "已复制" : "复制"}
    </button>
  );
}

function TraceToolRow({ info, status, title, open, onToggle, suffix }: {
  info: FormattedToolStep;
  status: ToolCallSnapshot["status"];
  title: string;
  open: boolean;
  onToggle?: () => void;
  suffix?: React.ReactNode;
}) {
  const running = status === "running" || status === "pending";
  return (
    <button
      type="button"
      className={`trace-row ${onToggle ? "clickable" : ""}`}
      aria-expanded={onToggle ? open : undefined}
      onClick={onToggle}
      title={title}
    >
      <span className={`trace-row-icon ${status}`}>
        {running ? <span className="activity-spinner" /> :
          open ? <IconChevronUp size={13} /> : renderCategoryIcon(info.category)}
      </span>
      <span className="trace-row-label">{info.verb}</span>
      {info.target && <>
        <span className="trace-row-sep" aria-hidden="true">·</span>
        <span className={`trace-row-preview ${info.category === "cmd" ? "mono" : ""}`}>
          {info.target}{suffix}
        </span>
      </>}
      {status === "error" && <span className="trace-row-error-tag">失败</span>}
    </button>
  );
}

/**
 * Thumbnails for the images a process segment read. They stay visible after the
 * turn collapses its steps, and a whole batch wraps into one compact row instead
 * of stacking full-size previews — the click target opens the original.
 */
function TraceImageStrip({ targets, onOpen }: {
  targets: ToolImageTarget[];
  onOpen?: (target: ToolImageTarget, group: ToolImageTarget[]) => void;
}) {
  if (targets.length === 0) return null;
  return (
    <div
      className={`trace-image-strip ${targets.length === 1 ? "single" : ""}`}
      aria-label={`本轮读取的 ${targets.length} 张图片`}
    >
      {targets.map((target) => (
        <TraceImageThumb key={target.url} target={target} group={targets} onOpen={onOpen} />
      ))}
    </div>
  );
}

function TraceImageThumb({ target, group, onOpen }: {
  target: ToolImageTarget;
  group: ToolImageTarget[];
  onOpen?: (target: ToolImageTarget, group: ToolImageTarget[]) => void;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return (
    <button
      type="button"
      className="trace-image-thumb"
      title={`点击查看大图：${target.name}`}
      aria-label={`查看图片 ${target.name}`}
      onClick={() => onOpen?.(target, group)}
    >
      <img
        src={target.url}
        alt={target.name}
        loading="lazy"
        decoding="async"
        onError={() => setFailed(true)}
      />
    </button>
  );
}

/** Image targets among the tool entries of one process segment. */
function readImageTargets(
  entries: readonly { kind: string; step?: ResolvedToolStep }[],
  roots: ToolImageRoots
): ToolImageTarget[] {
  const seen = new Set<string>();
  const targets: ToolImageTarget[] = [];
  for (const entry of entries) {
    const step = entry.kind === "tool" ? entry.step : undefined;
    if (!step || step.info.category !== "read" || step.effectiveStatus === "error") continue;
    const target = resolveToolImage(step.info.fullTarget, roots);
    if (!target || seen.has(target.url)) continue;
    seen.add(target.url);
    targets.push(target);
  }
  return targets;
}

function FileChangePreview({ change, files, status }: { change: FileChange; files?: ChatFiles; status: ToolCallSnapshot["status"] }) {
  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [wrap, setWrap] = useState(false);
  const { path, lines } = change;
  const target = files && resolveChatFile(path, files);
  const rows = useMemo(() => fileChangeRows(change), [change]);
  const added = rows.filter(row => row.kind === "add").length;
  const removed = rows.filter(row => row.kind === "remove").length;
  const numbered = rows.some(row => "oldNumber" in row && (row.oldNumber !== undefined || row.newNumber !== undefined));
  const code = useMemo(() => {
    if (!open) return [];
    const language = detectLanguage(path).hljsLang;
    const highlightSide = (otherKind: "add" | "remove") => {
      const side = rows.filter(row => row.kind !== otherKind);
      return highlightCodeLines(side.map(row => row.kind === "hunk" || row.kind === "note" ? "" : row.text).join("\n"), language);
    };
    const previous = highlightSide("add");
    const current = highlightSide("remove");
    let oldIndex = 0;
    let newIndex = 0;
    return rows.map(row => {
      const old = row.kind !== "add" ? previous[oldIndex++] : undefined;
      return row.kind === "remove" ? old : current[newIndex++];
    });
  }, [open, path, rows]);
  const row = (line: (typeof rows)[number], index: number) => {
    if (line.kind === "hunk" || line.kind === "note") {
      return <div key={index} className="file-change-range">{line.text}</div>;
    }
    return (
      <div key={index} className={`file-change-line ${line.kind}`}>
        {numbered && !change.contentsOnly && removed > 0 && <span className="file-change-number" aria-hidden="true">{line.oldNumber}</span>}
        {numbered && (change.contentsOnly || added > 0 || removed === 0) && <span className="file-change-number" aria-hidden="true">{line.newNumber}</span>}
        {!change.contentsOnly && <span className="file-change-marker" aria-hidden="true">
          {line.kind === "add" ? "+" : line.kind === "remove" ? "−" : ""}
        </span>}
        <code className="file-change-code" dangerouslySetInnerHTML={{ __html: code[index] || " " }} />
      </div>
    );
  };
  const canFold = rows.length > 12;
  const normalizedPath = (target || path).replaceAll("\\", "/");
  const root = files?.root.replaceAll("\\", "/").replace(/\/+$/, "");
  const pathLabel = root && normalizedPath.toLowerCase().startsWith(root.toLowerCase() + "/")
    ? normalizedPath.slice(root.length + 1)
    : path.replaceAll("\\", "/");
  return (
    <div className={`trace-entry trace-entry-tool ${status} ${open ? "open" : ""}`}>
      <TraceToolRow
        info={{
          verb: change.label === "写入" || change.label === "编辑" || change.label === "删除" ? change.label + "文件" : change.label,
          target: basenameOf(path),
          category: "write",
        }}
        title={target || path}
        status={status}
        open={open}
        onToggle={() => setOpen(value => !value)}
        suffix={lines.length > 0 && <span className="file-change-counts">
          {change.contentsOnly ? `${lines.length} 行` : <>
            {added > 0 && <span className="file-add-count">+{added}</span>}
            {removed > 0 && <span className="file-remove-count">−{removed}</span>}
          </>}
        </span>}
      />
      {open && <div className="file-change" data-write={change.label === "写入" || undefined}>
        <div className="file-change-bar">
          {target && files ? <button type="button" className="chat-file-link" title={target} onClick={() => files.open(target)}>{pathLabel}</button>
            : <span title={path}>{pathLabel}</span>}
          {lines.length > 0 && <>
            <button type="button" className={`code-tool-btn ${wrap ? "active" : ""}`} aria-pressed={wrap} onClick={() => setWrap(!wrap)}>换行</button>
            <CopyActionButton text={change.contentsOnly ? rows.map(row => row.text).join("\n") : lines.join("\n")} />
          </>}
        </div>
        {lines.length > 0 && <div className={`file-change-lines${wrap ? " wrap" : ""}`}>
          {canFold ? <>
            {rows.slice(0, 4).map(row)}
            <button type="button" className="file-change-expand" aria-expanded={showAll} onClick={() => setShowAll(value => !value)}>
              {showAll ? "收起中间行" : `展开其余 ${rows.length - 8} 行`}
            </button>
            {showAll && rows.slice(4, -4).map((line, i) => row(line, i + 4))}
            {rows.slice(-4).map((line, i) => row(line, rows.length - 4 + i))}
          </> : rows.map(row)}
        </div>}
      </div>}
    </div>
  );
}

/** Extract the final visible reply text for clipboard copy (falling back to full content). */
export function extractFinalReplyText(message: MessageRecord): string {
  const blocks = message.blocks;
  if (blocks && blocks.length > 0) {
    let lastNonTextIdx = -1;
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (blocks[i].type === "thought" || blocks[i].type === "tool" || blocks[i].type === "subsession") {
        lastNonTextIdx = i;
        break;
      }
    }
    const trailing = blocks
      .slice(lastNonTextIdx + 1)
      .filter((b): b is { type: "text"; text: string } => b.type === "text" && Boolean(b.text.trim()))
      .map((b) => b.text.trim())
      .join("\n\n");
    if (trailing) return trailing;
  }
  return message.content?.trim() || "";
}

export function MessageTimeline(props: {
  messageId: string;
  status: MessageStatus;
  content: string;
  thought: string;
  toolCalls: ToolCallSnapshot[];
  blocks?: MessageTimelineBlock[];
  revisions?: MessageRevisionRecord[];
  onClickRevision?: (revisionId: string, rect: DOMRect) => void;
  hasAttachments?: boolean;
  mentionTokens: string[];
  channelMap?: Map<string, ChannelRecord>;
  botMap?: Map<string, BotConfig>;
  dispatchProgressMap?: Map<
    string,
    { status: BotDispatchStatus; activity?: string; pendingApprovals?: number; needsHumanInput?: boolean }
  >;
  pendingApprovals?: ApprovalRecord[];
  onCancelDispatch?: (dispatchId: string) => void | Promise<void>;
  onDecideApproval?: (approvalId: string, decision: "allow" | "deny", note?: string) => void | Promise<void>;
  onReworkDispatch?: (block: BotDispatchTimelineBlock) => void;
  onJumpToSession?: (sessionId: string, messageId?: string) => void;
  onJumpToMessage?: (channelId: string, messageId: string) => void;
  connectionState?: WsConnectionState;
  runtimeNotice?: string;
  runtimeNoticeMeta?: RuntimeNoticeMeta;
  workspace?: string;
  fileIndex?: ChatFiles["index"];
  onOpenFile?: (path: string, line?: number) => void;
  /** Roots used to turn a tool-read image path into a servable preview URL. */
  imageRoots?: ToolImageRoots;
  onOpenImage?: (target: ToolImageTarget, group: ToolImageTarget[]) => void;
  onReconnectNow?: () => void;
  onRefreshProgress?: () => void;
  onCopyPartial?: () => void;
  onStopTurn?: () => void;
  onStopAndRetry?: () => void;
  onRetryEmpty?: () => Promise<void>;
  onRetryBusy?: () => Promise<void>;
  onResumeTask?: () => Promise<void>;
  getToolOutput?: (messageId: string, callId: string) => ToolOutputEntry | undefined;
  onOpenToolOutput?: (messageId: string, tc: ToolCallSnapshot) => void;
}) {
  const isStreaming = props.status === "streaming";
  const [retrying, setRetrying] = useState(false);
  const [busyRetrying, setBusyRetrying] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [completedOpenOverrides, setCompletedOpenOverrides] = useState<Record<string, boolean>>({});
  const [groupOpenOverrides, setGroupOpenOverrides] = useState<Record<string, boolean>>({});
  const [expandedCallIds, setExpandedCallIds] = useState<Record<string, boolean>>({});
  const [thoughtOpenOverrides, setThoughtOpenOverrides] = useState<Record<string, boolean>>({});
  const [thoughtPinnedDuringStream, setThoughtPinnedDuringStream] = useState<Record<string, boolean>>({});
  const [showConnDetail, setShowConnDetail] = useState(false);
  const noticeSinceMs = useMemo(() => {
    const raw = props.runtimeNoticeMeta?.sinceAt;
    if (!raw) return null;
    const parsed = Date.parse(raw);
    return Number.isNaN(parsed) ? null : parsed;
  }, [props.runtimeNoticeMeta?.sinceAt]);
  const [noticeNowMs, setNoticeNowMs] = useState<number>(() => Date.now());
  React.useEffect(() => {
    if (!isStreaming || !props.runtimeNotice || noticeSinceMs === null) return;
    setNoticeNowMs(Date.now());
    const id = window.setInterval(() => setNoticeNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isStreaming, props.runtimeNotice, noticeSinceMs]);
  const files = useMemo(() => props.onOpenFile && ({
    root: props.workspace ?? "", paths: props.toolCalls.flatMap(toolFilePaths), open: props.onOpenFile, index: props.fileIndex,
  }), [props.workspace, props.toolCalls, props.onOpenFile, props.fileIndex]);

  const steps = useMemo<ResolvedToolStep[]>(() => {
    return props.toolCalls
      .filter((tc) => {
        if (tc.status === "error") return true;
        const shortName = (tc.toolName || "").trim().replace(/^mcp__[^_]+__/, "").replace(/^mcp__.*__/, "");
        return !PLAN_TOOL_NAME_RE.test(shortName) && !FOCUS_TOOL_NAME_RE.test(shortName);
      })
      .map((tc) => {
        const effectiveStatus: ToolCallSnapshot["status"] =
          !isStreaming && (tc.status === "running" || tc.status === "pending")
            ? props.status === "error" || props.status === "cancelled"
              ? "error"
              : "completed"
            : tc.status;
        return {
          tc,
          changes: fileChanges(tc),
          info: formatToolStep(tc),
          effectiveStatus,
        };
      });
  }, [props.toolCalls, isStreaming, props.status]);

  const items = useMemo<TimelineItem[]>(() => {
    const result: TimelineItem[] = [];
    const stepById = new Map(steps.map((s) => [s.tc.callId, s]));

    if (props.blocks && props.blocks.length > 0) {
      const emittedCalls = new Set<string>();
      const hasExplicitSubsession = props.blocks.some((b) => b.type === "subsession");
      props.blocks.forEach((block, idx) => {
        if (block.type === "compaction") {
          result.push({ kind: "compaction", key: `compact-${idx}`, block });
        } else if (block.type === "steering") {
          if (block.content.trim() || (block.attachments && block.attachments.length > 0)) {
            result.push({ kind: "steering", key: `b-str-${block.id || idx}`, block });
          }
        } else if (block.type === "thought") {
          const text = block.text.trim();
          if (text) result.push({ kind: "thought", key: `b-th-${idx}`, text });
        } else if (block.type === "text") {
          if (block.text.trim()) {
            result.push({ kind: "text", key: `b-tx-${idx}`, text: block.text });
          }
        } else if (block.type === "tool") {
          const step = stepById.get(block.callId);
          if (step && !emittedCalls.has(block.callId)) {
            emittedCalls.add(block.callId);
            result.push({ kind: "tool", key: `b-tc-${block.callId}`, step });
            if (!hasExplicitSubsession) {
              const legacySub = extractLegacySubsessionBlock(step.tc);
              if (legacySub) {
                result.push({ kind: "subsession", key: `b-sub-legacy-${block.callId}`, block: legacySub });
              }
            }
          }
        } else if (block.type === "subsession") {
          result.push({
            kind: "subsession",
            key: `b-sub-${block.taskId || block.sessionId}-${idx}`,
            block,
          });
        } else if (block.type === "bot_dispatch") {
          result.push({
            kind: "bot_dispatch",
            key: `b-dsp-${block.dispatchId}-${block.kind}-${idx}`,
            block,
          });
        } else if (block.type === "group_milestone") {
          result.push({
            kind: "group_milestone",
            key: `b-ms-${block.epochId}-${idx}`,
            block,
          });
        }
      });
      for (const step of steps) {
        if (!emittedCalls.has(step.tc.callId)) {
          result.push({ kind: "tool", key: `b-tc-extra-${step.tc.callId}`, step });
          if (!hasExplicitSubsession) {
            const legacySub = extractLegacySubsessionBlock(step.tc);
            if (legacySub) {
              result.push({ kind: "subsession", key: `b-sub-extra-${step.tc.callId}`, block: legacySub });
            }
          }
        }
      }
      return result;
    }

    // Legacy fallback: reconstruct timeline from thought + thoughtOffset + toolCalls + content
    const rawThought = props.thought || "";
    if (steps.length === 0) {
      if (rawThought.trim()) {
        result.push({ kind: "thought", key: "th-only", text: rawThought.trim() });
      }
    } else {
      const hasOffsets = steps.some((s) => typeof s.tc.thoughtOffset === "number");
      if (!hasOffsets) {
        if (rawThought.trim()) {
          result.push({ kind: "thought", key: "th-legacy", text: rawThought.trim() });
        }
        for (const step of steps) {
          result.push({ kind: "tool", key: step.tc.callId, step });
        }
      } else {
        let cursor = 0;
        steps.forEach((step, idx) => {
          const rawOffset = step.tc.thoughtOffset;
          const offset =
            typeof rawOffset === "number"
              ? Math.max(cursor, Math.min(rawOffset, rawThought.length))
              : cursor;
          const seg = rawThought.slice(cursor, offset).trim();
          if (seg) {
            result.push({ kind: "thought", key: `th-${idx}`, text: seg });
          }
          result.push({ kind: "tool", key: step.tc.callId, step });
          cursor = offset;
        });
        const tail = rawThought.slice(cursor).trim();
        if (tail) {
          result.push({ kind: "thought", key: "th-tail", text: tail });
        }
      }
    }

    if (props.content && props.content.trim()) {
      result.push({ kind: "text", key: "legacy-content", text: props.content });
    }
    return result;
  }, [props.blocks, props.thought, props.content, steps]);

  const segments = useMemo<TimelineSegment[]>(() => {
    const grouped: TimelineSegment[] = [];
    let currentEntries: ProcessEntry[] = [];
    let groupIndex = 0;

    const flushProcess = () => {
      if (currentEntries.length > 0) {
        grouped.push({
          kind: "process",
          key: `proc-${groupIndex++}-${currentEntries[0].key}`,
          entries: currentEntries,
        });
        currentEntries = [];
      }
    };

    for (const item of items) {
      if (item.kind === "thought" || item.kind === "tool") {
        currentEntries.push(item);
      } else {
        flushProcess();
        grouped.push(item);
      }
    }
    flushProcess();
    return grouped;
  }, [items]);

  const toggleGroup = (key: string, currentOpen: boolean) => {
    setGroupOpenOverrides((prev) => ({ ...prev, [key]: !currentOpen }));
  };

  const toggleCallDetail = (callId: string) => {
    setExpandedCallIds((prev) => ({ ...prev, [callId]: !prev[callId] }));
  };

  const toggleThoughtItem = (key: string, currentOpen: boolean) => {
    const nextOpen = !currentOpen;
    setThoughtOpenOverrides((prev) => ({ ...prev, [key]: nextOpen }));
    if (isStreaming) {
      setThoughtPinnedDuringStream((prev) => {
        if (nextOpen) return { ...prev, [key]: true };
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const connPhase = props.connectionState?.phase;
  const isReconnecting = connPhase === "reconnecting";
  const isDisconnected = connPhase === "disconnected";
  const hasPartialContent = Boolean(props.content.trim() || props.thought.trim());

  const renderConnectionNotice = () => {
    if (!isStreaming) return null;
    if (isReconnecting) {
      return (
        <div className="msg-conn-notice warn" role="status">
          <span className="msg-conn-dot warn" />
          <span>
            连接已断开，正在重连（第 {Math.max(1, props.connectionState?.attempt ?? 1)}/
            {props.connectionState?.maxAttempts ?? 5} 次）…
          </span>
          {props.onReconnectNow && (
            <button type="button" className="btn xs" onClick={props.onReconnectNow}>
              立即重连
            </button>
          )}
        </div>
      );
    }
    if (isDisconnected) {
      return (
        <div className="msg-conn-notice error" role="alert">
          <div className="msg-conn-notice-head">
            <span className="msg-conn-dot error" />
            <span className="msg-conn-notice-title">
              连接已中断，无法继续接收实时输出
            </span>
          </div>
          <div className="msg-conn-notice-desc">
            多次自动重连未成功。若服务端仍在继续处理，恢复连接或刷新后会自动补齐进度。
          </div>
          <div className="msg-conn-notice-actions">
            {props.onReconnectNow && (
              <button type="button" className="btn primary xs" onClick={props.onReconnectNow}>
                重新连接
              </button>
            )}
            {props.onRefreshProgress && (
              <button type="button" className="btn xs" onClick={props.onRefreshProgress}>
                刷新进度
              </button>
            )}
            {hasPartialContent && props.onCopyPartial && (
              <button type="button" className="btn xs" onClick={props.onCopyPartial}>
                复制已有内容
              </button>
            )}
            <button
              type="button"
              className="btn xs"
              onClick={() => setShowConnDetail((v) => !v)}
            >
              {showConnDetail ? "收起详情" : "查看详情"}
            </button>
          </div>
          {showConnDetail && (
            <div className="msg-conn-notice-detail">
              <div>原因：{props.connectionState?.lastError || "WebSocket 连接中断"}</div>
              {props.connectionState?.lastDisconnectedAt && (
                <div>
                  断线时间：{new Date(props.connectionState.lastDisconnectedAt).toLocaleTimeString()}
                </div>
              )}
            </div>
          )}
        </div>
      );
    }
    if (!props.runtimeNotice) return null;
    const kind = props.runtimeNoticeMeta?.kind;
    if (kind === "thinking" || kind === "compacting") return null;
    const isToolStall = kind === "stall_tool";
    const elapsedSec =
      noticeSinceMs !== null ? Math.max(0, Math.floor((noticeNowMs - noticeSinceMs) / 1000)) : null;
    const elapsedLabel =
      elapsedSec !== null && elapsedSec >= 1
        ? elapsedSec >= 60
          ? `${Math.floor(elapsedSec / 60)}m ${String(elapsedSec % 60).padStart(2, "0")}s`
          : `${elapsedSec}s`
        : "";
    const showStop = Boolean(props.onStopTurn) && (isToolStall || kind === "stall_model" || kind === "upstream_retry");
    const showRetry = Boolean(props.onStopAndRetry) && (kind === "stall_model" || kind === "upstream_retry");
    return (
      <div className={`msg-conn-notice ${isToolStall ? "neutral" : "warn"}`} role="status">
        <span className="msg-conn-notice-body">
          {props.runtimeNotice}
          {elapsedLabel && (
            <span className="msg-conn-elapsed">
              {isToolStall ? `已运行 ${elapsedLabel}` : `已静默 ${elapsedLabel}`}
            </span>
          )}
        </span>
        {(showStop || showRetry) && (
          <span className="msg-conn-inline-actions">
            {showStop && (
              <button type="button" className="btn xs" onClick={props.onStopTurn}>
                停止
              </button>
            )}
            {showRetry && (
              <button type="button" className="btn xs" onClick={props.onStopAndRetry}>
                停止并重试
              </button>
            )}
          </span>
        )}
      </div>
    );
  };

  const renderThoughtEntry = (entry: { kind: "thought"; key: string; text: string }, isLiveActive: boolean) => {
    const isOpen = thoughtOpenOverrides[entry.key] ?? isLiveActive;
    const useLiveTranslationChunks = isLiveActive || thoughtPinnedDuringStream[entry.key] === true;
    const preview = formatThoughtPreview(entry.text);

    return (
      <div
        key={entry.key}
        className={`trace-entry trace-entry-thought ${isOpen ? "open" : ""} ${isLiveActive ? "live" : ""}`}
      >
        <button
          type="button"
          className="trace-row clickable"
          aria-expanded={isOpen}
          onClick={() => toggleThoughtItem(entry.key, isOpen)}
        >
          <span className="trace-row-icon">
            {isOpen ? (
              <IconChevronUp size={13} />
            ) : isLiveActive ? (
              <span className="activity-spinner" aria-hidden="true" />
            ) : (
              <IconThoughtNode size={14} />
            )}
          </span>
          <span className="trace-row-label">{isLiveActive ? "正在思考" : "思考"}</span>
          {!isOpen && preview && (
            <>
              <span className="trace-row-sep" aria-hidden="true">·</span>
              <span className="trace-row-preview">{preview}</span>
            </>
          )}
        </button>

        {isOpen && (
          <ThoughtBody text={entry.text} live={useLiveTranslationChunks} />
        )}
      </div>
    );
  };

  const renderToolEntry = (step: ResolvedToolStep, key: string) => {
    const { tc, info, effectiveStatus } = step;
    if (effectiveStatus !== "error" && step.changes.length) {
      return <React.Fragment key={key}>
        {step.changes.map((change, index) => <FileChangePreview key={change.path + index}
          change={change} files={files} status={effectiveStatus} />)}
      </React.Fragment>;
    }
    const isStepOpen = Boolean(expandedCallIds[tc.callId]);
    const hasArgs = tc.args && Object.keys(tc.args).length > 0;
    const isCommand = info.category === "cmd";
    const outputEntry = isCommand ? props.getToolOutput?.(props.messageId, tc.callId) : undefined;
    const livePreview =
      outputEntry && outputEntry.output.length > 0
        ? formatInlineOutputPreview(outputEntry.output)
        : null;
    const hasCommand = isCommand && Boolean(info.displayCommand || info.fullTarget);
    const hasDetails = hasArgs || Boolean(tc.resultPreview) || hasCommand || Boolean(livePreview?.text);
    const commandText = info.displayCommand || info.fullTarget || "";
    const supportsLive = Boolean(tc.supportsLiveOutput || outputEntry?.live);
    const canOpenViewer =
      isCommand &&
      Boolean(props.onOpenToolOutput) &&
      (effectiveStatus === "running" || Boolean(outputEntry?.output) || Boolean(tc.resultPreview));
    const isRunningCmd = effectiveStatus === "running";
    const openViewerLabel = isRunningCmd
      ? supportsLive
        ? livePreview?.text
          ? "实时输出"
          : "查看实时输出"
        : "查看输出"
      : "在终端面板中查看命令输出";
    const exitCode = outputEntry?.exitCode ?? tc.exitCode;

    const convSearchHits = effectiveStatus === "completed" ? parseConversationSearchHits(tc) : [];

    return (
      <div
        key={key}
        className={`trace-entry trace-entry-tool ${effectiveStatus} ${isStepOpen ? "open" : ""}`}
      >
        <div className="trace-row-wrap">
          <TraceToolRow
            info={info}
            status={effectiveStatus}
            title={info.fullTarget || tc.toolName}
            open={isStepOpen}
            onToggle={hasDetails ? () => toggleCallDetail(tc.callId) : undefined}
          />
          {canOpenViewer && (
            <button
              type="button"
              className={`trace-output-btn${isRunningCmd ? (supportsLive ? " live" : "") : " subtle"}`}
              data-call-id={tc.callId}
              data-live={supportsLive ? "true" : undefined}
              aria-label={openViewerLabel}
              title={
                isRunningCmd && supportsLive
                  ? "在只读终端面板中查看实时命令输出"
                  : "在只读终端面板中查看命令输出"
              }
              onClick={() => props.onOpenToolOutput?.(props.messageId, tc)}
            >
              {isRunningCmd && supportsLive && (
                <span className="trace-live-dot" aria-hidden="true" />
              )}
              <IconTerminal size={isRunningCmd ? 12 : 13} />
              {isRunningCmd && <span>{openViewerLabel}</span>}
            </button>
          )}
        </div>

        {convSearchHits.length > 0 && (
          <div className="trace-conv-hits" aria-label="历史会话命中来源">
            {convSearchHits.map((hit) => {
              const dateLabel = hit.createdAt
                ? (() => {
                    const ms = Date.parse(hit.createdAt);
                    return Number.isFinite(ms) ? new Date(ms).toLocaleDateString() : "";
                  })()
                : "";
              const canJump = Boolean(props.onJumpToMessage || props.onJumpToSession);
              return (
                <button
                  key={`${hit.channelId}:${hit.messageId}`}
                  type="button"
                  className="trace-conv-hit"
                  disabled={!canJump}
                  title={`跳转到「${hit.channelName}」中的此条消息`}
                  onClick={() => {
                    if (props.onJumpToMessage) {
                      props.onJumpToMessage(hit.channelId, hit.messageId);
                    } else {
                      props.onJumpToSession?.(hit.channelId);
                    }
                  }}
                >
                  <span className="trace-conv-hit-head">
                    <span className="trace-conv-hit-title">{hit.channelName}</span>
                    {hit.archived && <span className="trace-conv-hit-badge">已归档</span>}
                    {hit.matchedBy.includes("vector") && <span className="trace-conv-hit-badge accent">语义</span>}
                    <span className="trace-conv-hit-meta">
                      {hit.senderName}
                      {dateLabel ? ` · ${dateLabel}` : ""}
                    </span>
                  </span>
                  <span className="trace-conv-hit-snippet">{hit.snippet}</span>
                </button>
              );
            })}
          </div>
        )}

        {isStepOpen && hasDetails && (
          isCommand ? (
            <div className="trace-detail-card trace-detail-cmd">
              <div className="trace-card-head">
                <span className={`trace-card-dot ${effectiveStatus}`} aria-hidden="true" />
                <code className="trace-cmd-line" title={info.fullTarget || commandText}>
                  <span className="trace-cmd-prompt">$</span> {commandText || tc.toolName}
                </code>
                {typeof exitCode === "number" && (
                  <span className={`trace-exit-tag ${exitCode === 0 ? "ok" : "err"}`}>
                    退出码 {exitCode}
                  </span>
                )}
                {canOpenViewer && (
                  <button
                    type="button"
                    className="trace-copy-btn trace-viewer-inline-btn"
                    title="在只读终端面板打开"
                    onClick={() => props.onOpenToolOutput?.(props.messageId, tc)}
                  >
                    <IconTerminal size={12} />
                    <span>终端视图</span>
                  </button>
                )}
                <CopyActionButton text={livePreview?.text || tc.resultPreview || commandText || ""} />
              </div>
              {livePreview?.text ? (
                <div className="trace-cmd-output">
                  {(livePreview.clipped || (outputEntry && outputEntry.droppedChars > 0)) && (
                    <div className="trace-cmd-clipped">
                      {outputEntry && outputEntry.droppedChars > 0
                        ? `输出较长（已省略前 ${formatByteCount(outputEntry.droppedChars)}），仅预览末尾片段`
                        : "输出较长，仅预览末尾片段；点击「终端视图」查看完整带颜色输出"}
                    </div>
                  )}
                  <pre className="trace-detail-pre trace-cmd-pre">{livePreview.text}</pre>
                </div>
              ) : effectiveStatus === "running" ? (
                <div className="trace-cmd-output">
                  <div className="trace-cmd-waiting">
                    {supportsLive
                      ? "命令运行中，等待实时输出…"
                      : "命令运行中… 当前引擎不支持实时输出流，完成后将显示结果预览。"}
                  </div>
                </div>
              ) : tc.resultPreview ? (
                <div className="trace-cmd-output">
                  <pre className="trace-detail-pre trace-cmd-pre">{tc.resultPreview}</pre>
                </div>
              ) : hasArgs ? (
                <div className="trace-card-body">
                  <div className="trace-detail-section">
                    <div className="trace-detail-label">参数</div>
                    <pre className="trace-detail-pre">{JSON.stringify(tc.args, null, 2)}</pre>
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="trace-detail-card">
              <div className="trace-card-head">
                <span className={`trace-card-dot ${effectiveStatus}`} aria-hidden="true" />
                <span className="trace-card-title" title={info.fullTarget || tc.toolName}>
                  {info.fullTarget || tc.toolName}
                </span>
                <CopyActionButton
                  text={tc.resultPreview || (hasArgs ? JSON.stringify(tc.args, null, 2) : tc.toolName)}
                />
              </div>
              <div className="trace-card-body">
                {hasArgs && (
                  <div className="trace-detail-section">
                    <div className="trace-detail-label">输入参数</div>
                    <pre className="trace-detail-pre">{JSON.stringify(tc.args, null, 2)}</pre>
                  </div>
                )}
                {tc.resultPreview && (
                  <div className="trace-detail-section">
                    <div className="trace-detail-label">输出预览</div>
                    <pre className="trace-detail-pre">{tc.resultPreview}</pre>
                  </div>
                )}
              </div>
            </div>
          )
        )}
      </div>
    );
  };

  const activePhaseKind = props.runtimeNoticeMeta?.kind;
  const isActivePhase =
    isStreaming &&
    !isReconnecting &&
    !isDisconnected &&
    Boolean(props.runtimeNotice) &&
    (activePhaseKind === "thinking" || activePhaseKind === "compacting");

  const renderActivePhaseRow = () => {
    if (!isActivePhase || !props.runtimeNotice) return null;
    const elapsedSec =
      noticeSinceMs !== null ? Math.max(0, Math.floor((noticeNowMs - noticeSinceMs) / 1000)) : null;
    const elapsedLabel =
      elapsedSec !== null && elapsedSec >= 1
        ? elapsedSec >= 60
          ? `${Math.floor(elapsedSec / 60)}m ${String(elapsedSec % 60).padStart(2, "0")}s`
          : `${elapsedSec}s`
        : "";
    return (
      // trace-entry-status is a semantic/test hook only; layout comes from the shared trace styles.
      <div className={`trace-entry trace-entry-status running ${activePhaseKind}`} role="status">
        <div className="trace-row">
          <span className="trace-row-icon running">
            <span className="activity-spinner" aria-hidden="true" />
          </span>
          <span className="trace-row-label">{props.runtimeNotice}</span>
          {elapsedLabel && (
            <>
              <span className="trace-row-sep" aria-hidden="true">·</span>
              <span className="trace-row-preview mono">{elapsedLabel}</span>
            </>
          )}
        </div>
      </div>
    );
  };

  // While streaming: keep all process steps & intermediate text expanded in real-time order.
  if (isStreaming) {
    if (segments.length === 0) {
      if (isActivePhase) {
        return <div className="msg-timeline-live">{renderActivePhaseRow()}</div>;
      }
      if (isReconnecting || isDisconnected || props.runtimeNotice) {
        return <div className="msg-timeline-live">{renderConnectionNotice()}</div>;
      }
      return (
        <div className="msg-bot-text">
          <span className="activity-spinner" aria-hidden="true" /> 等待智能体响应…
        </div>
      );
    }

    const lastSeg = segments[segments.length - 1];
    const embedActiveInLastGroup = Boolean(
      isActivePhase && lastSeg?.kind === "process" && (groupOpenOverrides[lastSeg.key] ?? true)
    );

    return (
      <div className="msg-timeline msg-timeline-live">
        {segments.map((seg, segIdx) => {
          if (seg.kind === "compaction") return renderCompaction(seg);
          if (seg.kind === "steering") return renderSteering(seg, props.mentionTokens);
          if (seg.kind === "process") {
            const isLastSegment = segIdx === segments.length - 1;
            const isLiveGroup = isLastSegment && !isDisconnected;
            const isOpen = groupOpenOverrides[seg.key] ?? true;
            const summaryText = buildProcessSummary(seg.entries);
            const imageStrip = (
              <TraceImageStrip
                targets={readImageTargets(seg.entries, props.imageRoots ?? {})}
                onOpen={props.onOpenImage}
              />
            );

            return (
              <div
                key={seg.key}
                className={`activity-trace ${isOpen ? "open" : ""} ${isLiveGroup ? "live" : ""}`}
              >
                <button
                  type="button"
                  className="activity-summary-btn"
                  aria-expanded={isOpen}
                  onClick={() => toggleGroup(seg.key, isOpen)}
                >
                  <span className="activity-chevron">
                    {isOpen ? <IconChevronUp size={13} /> : <IconChevronDown size={13} />}
                  </span>
                  {isLiveGroup ? (
                    <span className="activity-spinner" aria-hidden="true" />
                  ) : (
                    <span className="activity-status-dot ok" aria-hidden="true" />
                  )}
                  <span className="activity-summary-text">{summaryText}</span>
                </button>

                {imageStrip}

                {isOpen && (
                  <div className="trace-group-list">
                    {seg.entries.map((entry, entryIdx) => {
                      const isEntryLive =
                        isLiveGroup && !embedActiveInLastGroup && entryIdx === seg.entries.length - 1;
                      if (entry.kind === "thought") {
                        return renderThoughtEntry(entry, isEntryLive);
                      }
                      return renderToolEntry(entry.step, entry.key);
                    })}
                    {isLastSegment && embedActiveInLastGroup && renderActivePhaseRow()}
                  </div>
                )}
              </div>
            );
          }

          if (seg.kind === "subsession") {
            return (
              <div key={seg.key} className="subsession-card-inline">
                <SubsessionCard
                  block={seg.block}
                  targetChannel={props.channelMap?.get(seg.block.sessionId)}
                  mentionTokens={props.mentionTokens}
                  onJumpToSession={props.onJumpToSession}
                />
              </div>
            );
          }

          if (seg.kind === "bot_dispatch") {
            const matchedApprovals = (props.pendingApprovals ?? []).filter(
              (a) => a.dispatchId === seg.block.dispatchId
            );
            return (
              <div key={seg.key} className="dispatch-capsule-inline">
                <BotDispatchCapsule
                  block={seg.block}
                  targetBot={props.botMap?.get(seg.block.targetBotId)}
                  targetChannel={seg.block.targetChannelId ? props.channelMap?.get(seg.block.targetChannelId) : undefined}
                  liveProgress={props.dispatchProgressMap?.get(seg.block.dispatchId)}
                  pendingApprovals={matchedApprovals}
                  mentionTokens={props.mentionTokens}
                  onJumpToSession={props.onJumpToSession}
                  onCancelDispatch={props.onCancelDispatch}
                  onDecideApproval={props.onDecideApproval}
                  onRework={props.onReworkDispatch}
                />
              </div>
            );
          }

          if (seg.kind === "group_milestone") {
            return (
              <div key={seg.key} className="group-milestone-card">
                <div className="group-milestone-head">
                  <span className="group-milestone-badge">Epoch #{seg.block.epoch}</span>
                  <span className="group-milestone-title">{seg.block.title}</span>
                  <span className="group-milestone-meta">
                    归档 {seg.block.archivedMessageCount} 条消息
                  </span>
                </div>
                {seg.block.summary && (
                  <div className="group-milestone-summary">
                    <MarkdownContent content={seg.block.summary} mentionTokens={props.mentionTokens} />
                  </div>
                )}
              </div>
            );
          }

          return (
            <div key={seg.key} className="msg-bot-text timeline-text-step">
              <MarkdownContent content={seg.text} mentionTokens={props.mentionTokens} files={files} />
            </div>
          );
        })}
        {!embedActiveInLastGroup && renderActivePhaseRow()}
        {renderConnectionNotice()}
      </div>
    );
  }

  // After turn completes: collapse pre-final steps (thoughts, tools, intermediate narration)
  // into collapsible summaries while preserving context compaction dividers in chronological order.
  let lastProcessIdx = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].kind === "thought" || items[i].kind === "tool") {
      lastProcessIdx = i;
      break;
    }
  }
  const rawProcessItems = lastProcessIdx >= 0 ? items.slice(0, lastProcessIdx + 1) : [];
  const pinnedSubsessions = rawProcessItems.filter(
    (item): item is { kind: "subsession"; key: string; block: SubsessionTimelineBlock } =>
      item.kind === "subsession"
  );
  const pinnedDispatches = (() => {
    const allDispatches = items.filter(
      (item): item is { kind: "bot_dispatch"; key: string; block: BotDispatchTimelineBlock } =>
        item.kind === "bot_dispatch" && Boolean(item.block.targetChannelId)
    );
    // Deduplicate by dispatchId keeping the latest block (e.g. reply/failed supersedes sent)
    const latestById = new Map<string, { kind: "bot_dispatch"; key: string; block: BotDispatchTimelineBlock }>();
    for (const d of allDispatches) {
      const prev = latestById.get(d.block.dispatchId);
      latestById.set(d.block.dispatchId, prev ? { ...d, block: { ...prev.block, ...d.block } } : d);
    }
    return [...latestById.values()];
  })();
  type CompletedProcessItem = Exclude<
    TimelineItem,
    | CompactionItem
    | SteeringItem
    | { kind: "subsession"; key: string; block: SubsessionTimelineBlock }
    | { kind: "bot_dispatch"; key: string; block: BotDispatchTimelineBlock }
    | { kind: "group_milestone"; key: string; block: GroupMilestoneTimelineBlock }
  >;
  type CompletedSegment =
    | CompactionItem
    | SteeringItem
    | { kind: "process"; key: string; items: CompletedProcessItem[] };
  const completedSegments: CompletedSegment[] = [];
  let currentProcessChunk: CompletedProcessItem[] = [];
  let completedChunkIndex = 0;
  const flushCompletedChunk = () => {
    if (currentProcessChunk.length > 0) {
      completedSegments.push({
        kind: "process",
        key: `done-proc-${completedChunkIndex++}-${currentProcessChunk[0].key}`,
        items: currentProcessChunk,
      });
      currentProcessChunk = [];
    }
  };
  for (const item of rawProcessItems) {
    if (item.kind === "subsession" || item.kind === "bot_dispatch" || item.kind === "group_milestone") continue;
    if (item.kind === "compaction" || item.kind === "steering") {
      flushCompletedChunk();
      completedSegments.push(item);
    } else {
      currentProcessChunk.push(item);
    }
  }
  flushCompletedChunk();

  let lastCompletedProcessIdx = -1;
  for (let i = completedSegments.length - 1; i >= 0; i--) {
    if (completedSegments[i].kind === "process") {
      lastCompletedProcessIdx = i;
      break;
    }
  }
  const hasCompletedProcess = lastCompletedProcessIdx >= 0;

  const finalItems = lastProcessIdx >= 0 ? items.slice(lastProcessIdx + 1) : items;
  // Compaction notices and mid-turn steering bubbles are dividers/inputs, not bot replies.
  const replyItems = finalItems.filter((item) => item.kind !== "compaction" && item.kind !== "steering");

  const hasResult =
    replyItems.length > 0 || pinnedSubsessions.length > 0 || pinnedDispatches.length > 0 || Boolean(props.hasAttachments);
  const outcome =
    props.status === "error"
      ? { tone: "err", label: "执行失败" }
      : props.status === "cancelled"
        ? { tone: "warn", label: "已中断" }
        : props.status === "done" && !hasResult
          ? { tone: "warn", label: "未生成回复" }
          : null;

  return (
    <div className="msg-timeline">
      {completedSegments.map((seg, segIdx) => {
        if (seg.kind === "compaction") return renderCompaction(seg);
        if (seg.kind === "steering") return renderSteering(seg, props.mentionTokens);
        const segHasIntermediateText = seg.items.some((i) => i.kind === "text");
        const segDefaultOpen =
          replyItems.length === 0 && pinnedSubsessions.length === 0 && segHasIntermediateText;
        const open = completedOpenOverrides[seg.key] ?? segDefaultOpen;
        const summaryText = buildProcessSummary(seg.items);
        const segOutcome = segIdx === lastCompletedProcessIdx ? outcome : null;

        return (
          <div key={seg.key} className={`activity-trace ${open ? "open" : ""}`}>
            <button
              type="button"
              className="activity-summary-btn"
              aria-expanded={open}
              onClick={() =>
                setCompletedOpenOverrides((prev) => ({ ...prev, [seg.key]: !open }))
              }
            >
              <span className="activity-chevron">
                {open ? <IconChevronUp size={13} /> : <IconChevronDown size={13} />}
              </span>
              <span
                className={`activity-status-dot ${segOutcome?.tone ?? "ok"}`}
                aria-hidden="true"
              />
              <span className="activity-summary-text">{summaryText}</span>
              {segOutcome && (
                <span className={`activity-summary-outcome ${segOutcome.tone}`}>
                  {segOutcome.label}
                </span>
              )}
            </button>

            <TraceImageStrip
              targets={readImageTargets(seg.items, props.imageRoots ?? {})}
              onOpen={props.onOpenImage}
            />

            {open && (
              <div className="trace-group-list">
                {seg.items.map((item) => {
                  if (item.kind === "thought") {
                    return renderThoughtEntry(item, false);
                  }
                  if (item.kind === "tool") {
                    return renderToolEntry(item.step, item.key);
                  }
                  if (item.kind === "text") {
                    return (
                      <div key={item.key} className="trace-intermediate-note msg-bot-text">
                        <MarkdownContent content={item.text} mentionTokens={props.mentionTokens} files={files} />
                      </div>
                    );
                  }
                  return null;
                })}
              </div>
            )}
          </div>
        );
      })}
      {!hasCompletedProcess && !hasResult && outcome && (
        <div className={`msg-conn-notice ${outcome.tone === "err" ? "error" : "warn"}`} role="status">{outcome.label}</div>
      )}

      {pinnedSubsessions.length > 0 && (
        <div className="subsession-card-list">
          {pinnedSubsessions.map((item) => (
            <SubsessionCard
              key={item.key}
              block={item.block}
              targetChannel={props.channelMap?.get(item.block.sessionId)}
              mentionTokens={props.mentionTokens}
              onJumpToSession={props.onJumpToSession}
            />
          ))}
        </div>
      )}

      {pinnedDispatches.length > 0 && (
        <div className="dispatch-capsule-list">
          {pinnedDispatches.map((item) => {
            const matchedApprovals = (props.pendingApprovals ?? []).filter(
              (a) => a.dispatchId === item.block.dispatchId
            );
            return (
              <BotDispatchCapsule
                key={item.key}
                block={item.block}
                targetBot={props.botMap?.get(item.block.targetBotId)}
                targetChannel={item.block.targetChannelId ? props.channelMap?.get(item.block.targetChannelId) : undefined}
                liveProgress={props.dispatchProgressMap?.get(item.block.dispatchId)}
                pendingApprovals={matchedApprovals}
                mentionTokens={props.mentionTokens}
                onJumpToSession={props.onJumpToSession}
                onCancelDispatch={props.onCancelDispatch}
                onDecideApproval={props.onDecideApproval}
                onRework={props.onReworkDispatch}
              />
            );
          })}
        </div>
      )}

      {finalItems.length > 0 && (
        <>
          {finalItems.map((item) => {
            if (item.kind === "compaction") return renderCompaction(item);
            if (item.kind === "steering") return renderSteering(item, props.mentionTokens);
            if (item.kind === "text") {
              return (
                <div
                  key={item.key}
                  className="msg-bot-text"
                  data-revisable-body={props.status === "done" ? "true" : undefined}
                >
                  <MarkdownContent
                    files={files}
                    content={item.text}
                    mentionTokens={props.mentionTokens}
                    revisions={props.revisions}
                    onClickRevision={props.onClickRevision}
                  />
                </div>
              );
            }
            if (item.kind === "subsession") {
              return (
                <div key={item.key} className="subsession-card-inline">
                  <SubsessionCard
                    block={item.block}
                    targetChannel={props.channelMap?.get(item.block.sessionId)}
                    mentionTokens={props.mentionTokens}
                    onJumpToSession={props.onJumpToSession}
                  />
                </div>
              );
            }
            if (item.kind === "bot_dispatch") {
              if (pinnedDispatches.some((d) => d.block.dispatchId === item.block.dispatchId)) {
                return null;
              }
              const matchedApprovals = (props.pendingApprovals ?? []).filter(
                (a) => a.dispatchId === item.block.dispatchId
              );
              return (
                <div key={item.key} className="dispatch-capsule-inline">
                  <BotDispatchCapsule
                    block={item.block}
                    targetBot={props.botMap?.get(item.block.targetBotId)}
                    targetChannel={item.block.targetChannelId ? props.channelMap?.get(item.block.targetChannelId) : undefined}
                    liveProgress={props.dispatchProgressMap?.get(item.block.dispatchId)}
                    pendingApprovals={matchedApprovals}
                    mentionTokens={props.mentionTokens}
                    onJumpToSession={props.onJumpToSession}
                    onCancelDispatch={props.onCancelDispatch}
                    onDecideApproval={props.onDecideApproval}
                    onRework={props.onReworkDispatch}
                  />
                </div>
              );
            }
            if (item.kind === "group_milestone") {
              return (
                <div key={item.key} className="group-milestone-card">
                  <div className="group-milestone-head">
                    <span className="group-milestone-badge">Epoch #{item.block.epoch}</span>
                    <span className="group-milestone-title">{item.block.title}</span>
                    <span className="group-milestone-meta">
                      归档 {item.block.archivedMessageCount} 条消息
                    </span>
                  </div>
                  {item.block.summary && (
                    <div className="group-milestone-summary">
                      <MarkdownContent content={item.block.summary} mentionTokens={props.mentionTokens} />
                    </div>
                  )}
                </div>
              );
            }
            return null;
          })}
        </>
      )}
      {(props.onRetryEmpty || props.onRetryBusy || props.onResumeTask) && <div className="msg-conn-notice-actions">
        {props.onRetryEmpty && (
          <button type="button" className="btn xs" disabled={retrying} onClick={async () => {
            setRetrying(true);
            try { await props.onRetryEmpty?.(); } finally { setRetrying(false); }
          }}>{retrying ? "正在重试…" : "重试本轮"}</button>
        )}
        {props.onRetryBusy && (
          <button type="button" className="btn xs" disabled={busyRetrying} onClick={async () => {
            setBusyRetrying(true);
            try { await props.onRetryBusy?.(); } finally { setBusyRetrying(false); }
          }}>{busyRetrying ? "正在重试…" : "重试"}</button>
        )}
        {props.onResumeTask && (
          <button type="button" className="btn xs" disabled={resuming} onClick={async () => {
            setResuming(true);
            try { await props.onResumeTask?.(); } finally { setResuming(false); }
          }}>{resuming ? "正在继续…" : "继续任务"}</button>
        )}
      </div>}
    </div>
  );
}
