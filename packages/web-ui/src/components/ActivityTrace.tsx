import { SUBSESSION_STILL_RUNNING_MARKER } from "@haoagent/shared";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { i18n } from "../i18n/index.js";
import { formatMessageError, localizeRuntimeNotice } from "../i18n/daemon-compat.js";
import {
  isInteractiveRuntimeType,
  type ChannelRecord,
  type CompactionBlock,
  type ContextInjectionSection,
  type ContextInjectionTimelineBlock,
  type MessageErrorInfo,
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
import {
  api,
  formatWsConnectionError,
  type AntigravitySubagentTrace,
  type WsConnectionState,
} from "../api.js";
import {
  IconBrain,
  IconChevronDown,
  IconChevronUp,
  IconDeliverFile,
  IconEdit,
  IconFile,
  IconLayers,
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
import { FormationCapsule } from "./FormationCapsule.js";
import type {
  ApprovalRecord,
  BotConfig,
  BotDispatchStatus,
  BotDispatchTimelineBlock,
  FormationTimelineBlock,
  GroupMilestoneTimelineBlock,
} from "@haoagent/shared";
import { ThoughtBody } from "./ThoughtTranslation.js";
import {
  formatByteCount,
  getCachedInlineOutputPreview,
  isCommandToolSnapshot,
  type ToolOutputEntry,
} from "../tool-outputs.js";
import { isToolImagePath, resolveToolImage, type ToolImageRoots, type ToolImageTarget } from "../tool-image.js";
import { FilePreviewThumbnail } from "./FilePreviewThumbnail.js";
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
    : before != null ? i18n.t("activity:compaction.before", { count: format(before) })
    : after != null ? i18n.t("activity:compaction.after", { count: format(after) }) : "";
  return (
    <div key={key} className="context-compaction">
      {detail
        ? i18n.t("activity:compaction.dividerWithDetail", { detail })
        : i18n.t("activity:compaction.divider")}
    </div>
  );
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

type ContextInjectionItem = { kind: "context_injection"; key: string; block: ContextInjectionTimelineBlock };

function formatApproxTokens(tokens: number): string {
  if (tokens >= 1000) return `${Number((tokens / 1000).toFixed(1))}k`;
  return String(tokens);
}

function formatContextInjectionSectionLabel(
  section: ContextInjectionSection,
  t: ReturnType<typeof useTranslation<"activity">>["t"]
): string {
  const base = t(`trace.contextInjection.sections.${section.kind}`, {
    defaultValue: section.title || section.kind,
  });
  if (section.count && section.count > 0) {
    return `${base} (${section.count})`;
  }
  return base;
}

function ContextInjectionTrace({ block }: { block: ContextInjectionTimelineBlock }) {
  const { t } = useTranslation("activity");
  const [open, setOpen] = useState(false);
  const [expandedSections, setExpandedSections] = useState<Record<string, boolean>>({});
  const sections = block.sections ?? [];
  const allCombinedText = useMemo(
    () => sections.map((s) => s.content).filter(Boolean).join("\n\n"),
    [sections]
  );

  if (sections.length === 0) return null;

  const title =
    block.mode === "initial"
      ? t("trace.contextInjection.initialTitle")
      : t("trace.contextInjection.deltaTitle");

  const summaryLabels = sections.map((section) => formatContextInjectionSectionLabel(section, t));
  const previewText = summaryLabels.join(" · ");
  const tokenText = t("trace.contextInjection.tokenEstimate", {
    tokens: formatApproxTokens(block.totalTokens),
  });
  const deliveryText = t("trace.contextInjection.deliveryLabel", {
    channel: t(`trace.contextInjection.delivery.${block.delivery}`),
  });

  const toggleSection = (key: string) => {
    setExpandedSections((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <div className={`context-injection-trace ${open ? "open" : ""}`} data-injection-mode={block.mode}>
      <button
        type="button"
        className="activity-summary-btn context-injection-btn"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="activity-chevron">
          {open ? <IconChevronUp size={13} /> : <IconChevronDown size={13} />}
        </span>
        <span className="context-injection-icon" aria-hidden="true">
          <IconLayers size={13} />
        </span>
        <span className="context-injection-title">{title}</span>
        {previewText && (
          <>
            <span className="trace-row-sep" aria-hidden="true">·</span>
            <span className="activity-summary-text context-injection-preview">{previewText}</span>
          </>
        )}
        <span className="context-injection-tokens">{tokenText}</span>
      </button>

      {open && (
        <div className="context-injection-panel">
          <div className="context-injection-panel-head">
            <span className="context-injection-meta">{deliveryText}</span>
            <span className="context-injection-meta">{tokenText}</span>
            <CopyActionButton text={allCombinedText} label={t("trace.contextInjection.copyAll")} />
          </div>
          <div className="context-injection-sections">
            {sections.map((section, idx) => {
              const secKey = `${section.kind}-${idx}`;
              const secOpen = Boolean(expandedSections[secKey]);
              const label = formatContextInjectionSectionLabel(section, t);
              const layerLabel = t(`trace.contextInjection.layer.${section.layer}`);
              return (
                <div key={secKey} className={`context-injection-section ${secOpen ? "open" : ""}`}>
                  <button
                    type="button"
                    className="context-injection-section-head"
                    aria-expanded={secOpen}
                    onClick={() => toggleSection(secKey)}
                  >
                    <span className="activity-chevron">
                      {secOpen ? <IconChevronUp size={12} /> : <IconChevronDown size={12} />}
                    </span>
                    <span className="context-injection-section-title">{label}</span>
                    {section.title && section.kind === "workspace" && (
                      <span className="context-injection-section-sub" title={section.title}>
                        {section.title}
                      </span>
                    )}
                    <span className={`context-injection-layer-badge ${section.layer}`}>
                      {layerLabel}
                    </span>
                    <span className="context-injection-section-tokens">
                      ~{formatApproxTokens(section.estimatedTokens)}
                    </span>
                  </button>
                  {secOpen && (
                    <div className="context-injection-section-body">
                      <div className="context-injection-section-actions">
                        {section.truncated && (
                          <span className="context-injection-truncated">
                            {t("trace.contextInjection.truncatedNotice")}
                          </span>
                        )}
                        <CopyActionButton text={section.content} />
                      </div>
                      <pre className="trace-detail-pre context-injection-pre">{section.content}</pre>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

type TimelineItem =
  | ContextInjectionItem
  | CompactionItem
  | SteeringItem
  | { kind: "thought"; key: string; text: string }
  | { kind: "text"; key: string; text: string }
  | { kind: "tool"; key: string; step: ResolvedToolStep }
  | { kind: "subsession"; key: string; block: SubsessionTimelineBlock }
  | { kind: "bot_dispatch"; key: string; block: BotDispatchTimelineBlock }
  | { kind: "formation"; key: string; block: FormationTimelineBlock }
  | { kind: "group_milestone"; key: string; block: GroupMilestoneTimelineBlock };

type ProcessEntry =
  | { kind: "thought"; key: string; text: string }
  | { kind: "tool"; key: string; step: ResolvedToolStep };

type TimelineSegment =
  | ContextInjectionItem
  | CompactionItem
  | SteeringItem
  | { kind: "process"; key: string; entries: ProcessEntry[] }
  | { kind: "text"; key: string; text: string }
  | { kind: "subsession"; key: string; block: SubsessionTimelineBlock }
  | { kind: "bot_dispatch"; key: string; block: BotDispatchTimelineBlock }
  | { kind: "formation"; key: string; block: FormationTimelineBlock }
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
    title: title || i18n.t("activity:trace.legacySubsessionTitle"),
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
      senderName: typeof item.sender_name === "string" && item.sender_name ? item.sender_name : "",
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

const HUB_TOOL_META: Record<string, { verbKey: string; keys: string[]; cat: ToolCategory }> = {
  search_memory: { verbKey: "activity:trace.toolSteps.hub.search_memory", keys: ["query"], cat: "memory" },
  save_memory: { verbKey: "activity:trace.toolSteps.hub.save_memory", keys: ["content"], cat: "memory" },
  forget_memory: { verbKey: "activity:trace.toolSteps.hub.forget_memory", keys: ["query", "id"], cat: "memory" },
  search_memories: { verbKey: "activity:trace.toolSteps.hub.search_memories", keys: ["query"], cat: "memory" },
  search_experiences: { verbKey: "activity:trace.toolSteps.hub.search_experiences", keys: ["query"], cat: "memory" },
  list_facts: { verbKey: "activity:trace.toolSteps.hub.list_facts", keys: ["category", "scope"], cat: "memory" },
  list_experiences: { verbKey: "activity:trace.toolSteps.hub.list_experiences", keys: ["scope"], cat: "memory" },
  save_fact: { verbKey: "activity:trace.toolSteps.hub.save_fact", keys: ["text"], cat: "memory" },
  edit_fact: { verbKey: "activity:trace.toolSteps.hub.edit_fact", keys: ["text", "id"], cat: "memory" },
  delete_fact: { verbKey: "activity:trace.toolSteps.hub.delete_fact", keys: ["text", "id"], cat: "memory" },
  save_experience: { verbKey: "activity:trace.toolSteps.hub.save_experience", keys: ["title"], cat: "memory" },
  delete_experience: { verbKey: "activity:trace.toolSteps.hub.delete_experience", keys: ["id"], cat: "memory" },
  create_candidate: { verbKey: "activity:trace.toolSteps.hub.create_candidate", keys: ["text"], cat: "memory" },
  list_candidates: { verbKey: "activity:trace.toolSteps.hub.list_candidates", keys: ["scope"], cat: "memory" },
  memory_history: { verbKey: "activity:trace.toolSteps.hub.memory_history", keys: ["scope"], cat: "memory" },
  list_bots: { verbKey: "activity:trace.toolSteps.hub.list_bots", keys: [], cat: "collab" },
  send_to_bot: { verbKey: "activity:trace.toolSteps.hub.send_to_bot", keys: ["target_bot_id", "message"], cat: "collab" },
  list_available_models: { verbKey: "activity:trace.toolSteps.hub.list_available_models", keys: ["runtime_type", "provider", "query"], cat: "read" },
  dispatch_subsession: { verbKey: "activity:trace.toolSteps.hub.dispatch_subsession", keys: ["title", "runtime_type", "model", "reasoning_effort"], cat: "collab" },
  wait_subsessions: { verbKey: "activity:trace.toolSteps.hub.wait_subsessions", keys: [], cat: "collab" },
  list_subsessions: { verbKey: "activity:trace.toolSteps.hub.list_subsessions", keys: [], cat: "read" },
  post_to_channel: { verbKey: "activity:trace.toolSteps.hub.post_to_channel", keys: ["content"], cat: "collab" },
  get_channel_context: { verbKey: "activity:trace.toolSteps.hub.get_channel_context", keys: [], cat: "read" },
  list_channels: { verbKey: "activity:trace.toolSteps.hub.list_channels", keys: [], cat: "read" },
  read_channel_messages: { verbKey: "activity:trace.toolSteps.hub.read_channel_messages", keys: ["channel_id", "around_message_id"], cat: "read" },
  search_conversations: { verbKey: "activity:trace.toolSteps.hub.search_conversations", keys: ["query"], cat: "search" },
  create_item: { verbKey: "activity:trace.toolSteps.hub.create_item", keys: ["title"], cat: "collab" },
  update_item: { verbKey: "activity:trace.toolSteps.hub.update_item", keys: ["status", "item_id"], cat: "collab" },
  get_item: { verbKey: "activity:trace.toolSteps.hub.get_item", keys: ["item_id"], cat: "read" },
  list_items: { verbKey: "activity:trace.toolSteps.hub.list_items", keys: [], cat: "read" },
  close_item: { verbKey: "activity:trace.toolSteps.hub.close_item", keys: ["item_id"], cat: "collab" },
  propose_action: { verbKey: "activity:trace.toolSteps.hub.propose_action", keys: ["title", "kind"], cat: "collab" },
  send_artifact: { verbKey: "activity:trace.toolSteps.hub.send_artifact", keys: ["path", "filename"], cat: "deliver" },
  create_automation: { verbKey: "activity:trace.toolSteps.hub.create_automation", keys: ["name"], cat: "collab" },
  list_automations: { verbKey: "activity:trace.toolSteps.hub.list_automations", keys: [], cat: "read" },
};

function isClaudeAgentTool(tc: ToolCallSnapshot): boolean {
  const shortName = (tc.toolName || "").trim().replace(/^mcp__[^_]+__/, "").replace(/^mcp__.*__/, "").toLowerCase();
  return shortName === "agent" || Boolean(tc.backgroundTaskId || tc.backgroundState);
}

function formatToolStep(tc: ToolCallSnapshot): FormattedToolStep {
  const rawName = (tc.toolName || "tool").trim();
  const shortName = rawName.replace(/^mcp__[^_]+__/, "").replace(/^mcp__.*__/, "");
  const lower = shortName.toLowerCase();
  const args = tc.args ?? {};
  const itemType = typeof args.type === "string" ? args.type.toLowerCase() : "";
  if (isClaudeAgentTool(tc)) {
    const isBg = Boolean(tc.backgroundTaskId || tc.backgroundState || args.run_in_background === true);
    const desc = pickStr(args, ["description", "prompt"]);
    const subagentType = pickStr(args, ["subagent_type", "subagentType"]);
    const baseTarget = desc || subagentType || "";
    const errorHint = tc.backgroundError ? ` · ${tc.backgroundError}` : "";
    const summaryHint =
      !errorHint && tc.backgroundSummary && tc.backgroundSummary !== desc
        ? ` · ${tc.backgroundSummary}`
        : "";
    const combined = `${baseTarget}${errorHint || summaryHint}`;
    return {
      verb: i18n.t(isBg ? "activity:trace.toolSteps.backgroundAgent" : "activity:trace.toolSteps.subagent"),
      target: combined.length > 96 ? `${combined.slice(0, 96)}…` : combined,
      fullTarget: combined || undefined,
      category: "collab",
    };
  }
  if (lower === "wait_subsessions" && tc.status === "completed") {
    const result = tc.resultPreview || JSON.stringify(args.result ?? "");
    if (result.includes(SUBSESSION_STILL_RUNNING_MARKER)) {
      return {
        verb: i18n.t("activity:trace.toolSteps.waitSubsessionsRunning"),
        target: i18n.t("activity:trace.toolSteps.subsessionStillRunning"),
        category: "collab",
      };
    }
  }

  if (PLAN_TOOL_NAME_RE.test(shortName)) {
    const planSteps = extractPlanStepsFromArgs(args) ?? [];
    const done = planSteps.filter((s) => normalizePlanStepStatus(s.status) === "done").length;
    const active = planSteps.find((s) => normalizePlanStepStatus(s.status) === "in_progress");
    const target =
      planSteps.length > 0
        ? active
          ? `${done}/${planSteps.length} · ${active.title}`
          : i18n.t("activity:trace.toolSteps.planProgress", { done, total: planSteps.length })
        : "";
    return {
      verb: i18n.t("activity:trace.toolSteps.updatePlan"),
      target,
      fullTarget: target || undefined,
      category: "other",
    };
  }
  if (FOCUS_TOOL_NAME_RE.test(shortName)) {
    const focus = pickStr(args, ["focus"]);
    return {
      verb: i18n.t("activity:trace.toolSteps.updateFocus"),
      target: focus,
      fullTarget: focus || undefined,
      category: "other",
    };
  }

  if (lower === "read" || lower === "read_file" || lower === "view_file") {
    const p = pickStr(args, ["file_path", "path", "Path", "target_file", "TargetFile", "AbsolutePath"]);
    return {
      verb: i18n.t("activity:trace.toolSteps.readFile"),
      target: p ? basenameOf(p) : i18n.t("activity:trace.toolSteps.defaultFile"),
      fullTarget: p || undefined,
      category: "read",
    };
  }

  if (
    lower === "edit" ||
    lower === "multiedit" ||
    lower === "edit_file" ||
    lower === "replace_file_content" ||
    lower === "multi_replace_file_content"
  ) {
    const p = pickStr(args, ["file_path", "path", "Path", "target_file", "TargetFile", "AbsolutePath"]);
    return {
      verb: i18n.t("activity:trace.toolSteps.editFile"),
      target: p ? basenameOf(p) : i18n.t("activity:trace.toolSteps.defaultFile"),
      fullTarget: p || undefined,
      category: "write",
    };
  }
  if (lower === "write" || lower === "write_file" || lower === "write_to_file" || lower === "filechange" || itemType === "filechange") {
    const p = pickStr(args, ["file_path", "path", "Path", "target_file", "TargetFile", "AbsolutePath"]);
    return {
      verb: i18n.t("activity:trace.toolSteps.writeFile"),
      target: p ? basenameOf(p) : i18n.t("activity:trace.toolSteps.defaultFile"),
      fullTarget: p || undefined,
      category: "write",
    };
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
      verb: i18n.t("activity:trace.toolSteps.runCommand"),
      target: preview
        ? (preview.length > 140 ? `${preview.slice(0, 140)}…` : preview)
        : i18n.t("activity:trace.toolSteps.defaultCommand"),
      fullTarget: cmd || undefined,
      displayCommand: unwrapped || cmd || undefined,
      category: "cmd",
    };
  }

  if (lower === "ls" || lower === "list_dir" || lower === "listdir") {
    const p = pickStr(args, ["path", "Path", "dir", "directory", "DirectoryPath"]);
    return {
      verb: i18n.t("activity:trace.toolSteps.listDir"),
      target: p ? basenameOf(p) : ".",
      fullTarget: p || undefined,
      category: "read",
    };
  }
  if (lower === "grep" || lower === "glob" || lower === "search" || lower === "find_by_name" || lower === "grep_search") {
    const pat = pickStr(args, ["pattern", "Pattern", "query", "Query", "regex"]);
    const p = pickStr(args, ["path", "Path", "dir", "SearchPath", "SearchDirectory"]);
    const label = pat
      ? `"${pat.slice(0, 48)}"${p ? ` · ${basenameOf(p)}` : ""}`
      : p
        ? basenameOf(p)
        : i18n.t("activity:trace.toolSteps.defaultCodebase");
    return {
      verb: i18n.t("activity:trace.toolSteps.search"),
      target: label,
      fullTarget: pat || p || undefined,
      category: "search",
    };
  }

  if (lower === "websearch" || lower === "search_web") {
    const q = pickStr(args, ["query", "Query", "q"]);
    return {
      verb: i18n.t("activity:trace.toolSteps.webSearch"),
      target: q ? q.slice(0, 64) : i18n.t("activity:trace.toolSteps.defaultWeb"),
      fullTarget: q || undefined,
      category: "search",
    };
  }
  if (lower === "webfetch" || lower === "fetch" || lower === "read_url_content") {
    const u = pickStr(args, ["url", "Url"]);
    return { verb: i18n.t("activity:trace.toolSteps.webFetch"), target: u ? u.slice(0, 72) : "URL", fullTarget: u || undefined, category: "read" };
  }

  if (lower === "invoke_subagent") {
    const subs = Array.isArray(args.subagents)
      ? args.subagents.filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
      : [];
    const first = subs[0] ?? args;
    const role = pickStr(first, ["role", "Role"]);
    const typeName = pickStr(first, ["typeName", "type_name", "TypeName"]);
    const prompt = pickStr(first, ["prompt", "initial_prompt", "Prompt"]);
    const primaryLabel = role
      ? typeName
        ? `${role} (${typeName})`
        : role
      : typeName || (prompt ? (prompt.length > 72 ? `${prompt.slice(0, 72)}…` : prompt) : "");
    const target =
      subs.length > 1
        ? `${primaryLabel ? `${primaryLabel} · ` : ""}${i18n.t("activity:trace.toolSteps.subagentCount", { count: subs.length })}`
        : primaryLabel;
    const fullTarget = [
      role && typeName ? `${role} (${typeName})` : role || typeName,
      prompt ? (prompt.length > 240 ? `${prompt.slice(0, 240)}…` : prompt) : "",
    ]
      .filter(Boolean)
      .join("\n");
    return {
      verb: i18n.t("activity:trace.toolSteps.invokeSubagent"),
      target,
      fullTarget: fullTarget || undefined,
      category: "collab",
    };
  }
  if (lower === "define_subagent") {
    const name = pickStr(args, ["Name", "name"]);
    return {
      verb: i18n.t("activity:trace.toolSteps.defineSubagent"),
      target: name,
      fullTarget: name || undefined,
      category: "collab",
    };
  }
  if (lower === "manage_subagents") {
    const action = pickStr(args, ["Action", "action"]);
    return {
      verb: i18n.t("activity:trace.toolSteps.manageSubagents"),
      target: action,
      fullTarget: action || undefined,
      category: "collab",
    };
  }
  if (lower === "send_message") {
    const msg = pickStr(args, ["Message", "message"]);
    return {
      verb: i18n.t("activity:trace.toolSteps.sendMessage"),
      target: msg ? (msg.length > 84 ? `${msg.slice(0, 84)}…` : msg) : "",
      fullTarget: msg || undefined,
      category: "collab",
    };
  }

  const hub = HUB_TOOL_META[lower];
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
      const hitLabel = hitCount !== null ? ` · ${i18n.t("activity:trace.toolSteps.historyHits", { count: hitCount })}` : "";
      val = combined
        ? `${combined}${hitLabel}`
        : hitCount !== null
          ? i18n.t("activity:trace.toolSteps.historyHits", { count: hitCount })
          : i18n.t("activity:trace.toolSteps.defaultHistory");
    }
    return {
      verb: i18n.t(hub.verbKey as never),
      target: val ? (val.length > 96 ? `${val.slice(0, 96)}…` : val) : "",
      fullTarget: val || undefined,
      category: hub.cat,
    };
  }

  const firstVal = Object.values(args).find((v) => typeof v === "string" && v.trim()) as string | undefined;
  if (shortName.length > 36 && /\s/.test(shortName)) {
    const compact = shortName.replace(/\s+/g, " ");
    return {
      verb: i18n.t("activity:trace.toolSteps.performAction"),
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
  if (thoughtCount > 0) parts.push(i18n.t("activity:trace.summary.thoughtCount", { count: thoughtCount }));
  if (toolCount > 0) parts.push(i18n.t("activity:trace.summary.toolCount", { count: toolCount }));
  return parts.length > 0 ? parts.join(i18n.t("activity:trace.summary.joinSep")) : i18n.t("activity:trace.summary.fallback");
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

function CopyActionButton({ text, label }: { text: string; label?: string }) {
  const { t } = useTranslation("activity");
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
      title={copied ? t("trace.copy.copied") : label ?? t("trace.copy.copyTitle")}
    >
      {copied ? t("trace.copy.copied") : label ?? t("trace.copy.copy")}
    </button>
  );
}

interface NormalizedSubagentEntry {
  role?: string;
  typeName?: string;
  prompt?: string;
  conversationId?: string;
  logUri?: string;
  workspaceUris: string[];
}

function extractSubagentEntries(args: Record<string, unknown>): NormalizedSubagentEntry[] {
  const fromArray = Array.isArray(args.subagents)
    ? args.subagents.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    : [];
  const rawList = fromArray.length > 0 ? fromArray : [args];
  return rawList.map((item) => {
    const role = pickStr(item, ["role", "Role"]);
    const typeName = pickStr(item, ["typeName", "type_name", "TypeName"]);
    const prompt = pickStr(item, ["prompt", "initial_prompt", "Prompt"]);
    const conversationId = pickStr(item, ["conversationId", "conversation_id"]);
    const logUri = pickStr(item, ["logUri", "log_uri"]);
    const rawWorkspaces = item.workspaceUris ?? item.workspace_uris;
    const workspaceUris = Array.isArray(rawWorkspaces)
      ? rawWorkspaces.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : [];
    return {
      ...(role ? { role } : {}),
      ...(typeName ? { typeName } : {}),
      ...(prompt ? { prompt } : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(logUri ? { logUri } : {}),
      workspaceUris,
    };
  });
}

function SubagentProgressPanel({
  conversationId,
  logUri,
  parentStreaming,
}: {
  conversationId: string;
  logUri?: string;
  parentStreaming: boolean;
}) {
  const { t } = useTranslation("activity");
  const [trace, setTrace] = useState<AntigravitySubagentTrace | null>(null);
  const [loading, setLoading] = useState(true);
  const targetKeyRef = useRef<string>("");

  useEffect(() => {
    let cancelled = false;
    let timer: number | null = null;
    const targetKey = `${conversationId}\0${logUri ?? ""}`;
    if (targetKeyRef.current !== targetKey) {
      targetKeyRef.current = targetKey;
      setTrace(null);
      setLoading(true);
    }

    const load = async () => {
      try {
        const result = await api.getAntigravitySubagentTrace(conversationId, logUri);
        if (cancelled) return;
        setTrace(result);
        setLoading(false);
        const waitingForStartupLog =
          parentStreaming && !result.available && result.reason === "transcript_not_found";
        const shouldPoll =
          waitingForStartupLog ||
          (result.available &&
            (result.status === "running" || (parentStreaming && result.status === "unknown")));
        if (shouldPoll) {
          timer = window.setTimeout(() => {
            void load();
          }, 2500);
        }
      } catch {
        if (cancelled) return;
        setTrace({
          available: false,
          reason: "read_error",
          conversationId,
          status: "unknown",
          steps: [],
          stepCount: 0,
        });
        setLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [conversationId, logUri, parentStreaming]);

  const waitingForTranscript =
    parentStreaming && trace !== null && !trace.available && trace.reason === "transcript_not_found";

  const statusLabel =
    trace?.status === "running"
      ? t("trace.subagentDetail.statusRunning")
      : trace?.status === "completed"
        ? t("trace.subagentDetail.statusCompleted")
        : trace?.status === "error"
          ? t("trace.subagentDetail.statusError")
          : t("trace.subagentDetail.statusUnknown");
  const statusClass =
    trace?.status === "running" || trace?.status === "completed" || trace?.status === "error"
      ? trace.status
      : "unknown";

  return (
    <div className="trace-detail-section trace-subagent-progress">
      <div className="trace-subagent-progress-head">
        <span className="trace-detail-label">{t("trace.subagentDetail.progressLabel")}</span>
        {trace?.available && (
          <div className="trace-subagent-meta">
            <span className={`trace-subagent-status is-${statusClass}`}>{statusLabel}</span>
            {trace.model && <span className="trace-subagent-chip mono">{trace.model}</span>}
            {trace.stepCount > 0 && (
              <span className="trace-subagent-chip">
                {t("trace.subagentDetail.stepCount", { count: trace.stepCount })}
              </span>
            )}
          </div>
        )}
      </div>
      {loading || waitingForTranscript ? (
        <div className="trace-subagent-empty">{t("trace.subagentDetail.loading")}</div>
      ) : !trace?.available ? (
        <div className="trace-subagent-empty">{t("trace.subagentDetail.unavailable")}</div>
      ) : (
        <>
          {trace.steps.length > 0 && (
            <div className="trace-detail-section">
              <div className="trace-detail-label">
                {t("trace.subagentDetail.stepsLabel", { count: trace.steps.length })}
              </div>
              <div className="trace-subagent-steps">
                {trace.steps.map((step, idx) => (
                  <div key={`${step.stepIndex ?? idx}-${step.toolName}-${idx}`} className="trace-subagent-step">
                    <span className={`trace-card-dot ${step.status}`} aria-hidden="true" />
                    <span className="trace-subagent-step-name mono">{step.toolName}</span>
                    {step.summary && (
                      <span className="trace-subagent-step-summary" title={step.summary}>
                        {step.summary}
                      </span>
                    )}
                    {typeof step.durationMs === "number" && (
                      <span className="trace-subagent-step-dur mono">
                        {step.durationMs >= 1000
                          ? `${(step.durationMs / 1000).toFixed(1)}s`
                          : `${step.durationMs}ms`}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
          {trace.thinkingSummary && !trace.finalMessage && (
            <div className="trace-detail-section">
              <div className="trace-detail-label">{t("trace.subagentDetail.thinkingLabel")}</div>
              <pre className="trace-detail-pre">{trace.thinkingSummary}</pre>
            </div>
          )}
          {trace.finalMessage && (
            <div className="trace-detail-section">
              <div className="trace-subagent-final-head">
                <div className="trace-detail-label">{t("trace.subagentDetail.finalMessageLabel")}</div>
                <CopyActionButton text={trace.finalMessage} />
              </div>
              <div className="trace-subagent-final-md">
                <MarkdownContent content={trace.finalMessage} />
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function ClaudeAgentDetailCard({
  tc,
  title,
  effectiveStatus,
  childSteps,
  childStepsByParent,
}: {
  tc: ToolCallSnapshot;
  title: string;
  effectiveStatus: ToolCallSnapshot["status"];
  childSteps: ResolvedToolStep[];
  childStepsByParent: Map<string, ResolvedToolStep[]>;
}) {
  const { t } = useTranslation("activity");
  const args = tc.args ?? {};
  const subagentType = pickStr(args, ["subagent_type", "subagentType"]);
  const prompt = pickStr(args, ["prompt"]);
  const isBackground = Boolean(tc.backgroundTaskId || tc.backgroundState || args.run_in_background === true);
  const bgState = tc.backgroundState;
  const statusClass =
    bgState === "failed" || bgState === "stopped" || effectiveStatus === "error"
      ? "error"
      : bgState === "completed" || effectiveStatus === "completed"
        ? "completed"
        : bgState === "running" || effectiveStatus === "running"
          ? "running"
          : "unknown";
  const statusLabel =
    bgState === "failed"
      ? t("trace.subagentDetail.statusFailed")
      : bgState === "stopped"
        ? t("trace.subagentDetail.statusStopped")
        : effectiveStatus === "error"
          ? t("trace.subagentDetail.statusError")
          : bgState === "completed" || effectiveStatus === "completed"
            ? t("trace.subagentDetail.statusCompleted")
            : bgState === "running" || effectiveStatus === "running"
              ? t("trace.subagentDetail.statusRunning")
              : t("trace.subagentDetail.statusUnknown");
  const errorText = tc.backgroundError || (effectiveStatus === "error" ? tc.resultPreview : undefined);
  const usage = tc.backgroundUsage;
  const durationMs = tc.durationMs ?? usage?.durationMs;
  const copyText = errorText || tc.resultPreview || prompt || title;

  const flattenedSteps: Array<{ step: ResolvedToolStep; depth: number }> = [];
  const visited = new Set<string>([tc.callId]);
  const collectNested = (list: ResolvedToolStep[], depth: number) => {
    for (const child of list) {
      if (visited.has(child.tc.callId)) continue;
      visited.add(child.tc.callId);
      flattenedSteps.push({ step: child, depth });
      const grandchildren = childStepsByParent.get(child.tc.callId);
      if (grandchildren && grandchildren.length > 0) {
        collectNested(grandchildren, Math.min(depth + 1, 6));
      }
    }
  };
  collectNested(childSteps, 0);

  return (
    <div className="trace-detail-card trace-subagent-card">
      <div className="trace-card-head">
        <span className={`trace-card-dot ${effectiveStatus}`} aria-hidden="true" />
        <span className="trace-card-title" title={title}>
          {title}
        </span>
        <CopyActionButton text={copyText} />
      </div>
      <div className="trace-card-body">
        <div className="trace-detail-section">
          <div className="trace-subagent-meta">
            <span className={`trace-subagent-status is-${statusClass}`}>{statusLabel}</span>
            {isBackground && (
              <span className="trace-subagent-chip">{t("trace.subagentDetail.backgroundBadge")}</span>
            )}
            {subagentType && <span className="trace-subagent-chip mono">{subagentType}</span>}
            {usage && usage.toolUses > 0 && (
              <span className="trace-subagent-chip">
                {t("trace.subagentDetail.usageTools", { count: usage.toolUses })}
              </span>
            )}
            {usage && usage.totalTokens > 0 && (
              <span className="trace-subagent-chip mono">
                {t("trace.subagentDetail.usageTokens", { count: usage.totalTokens })}
              </span>
            )}
            {typeof durationMs === "number" && durationMs > 0 && (
              <span className="trace-subagent-chip mono">
                {durationMs >= 1000 ? `${(durationMs / 1000).toFixed(1)}s` : `${durationMs}ms`}
              </span>
            )}
          </div>
        </div>
        {errorText && (
          <div className="trace-detail-section">
            <div className="trace-detail-label">{t("trace.subagentDetail.errorLabel")}</div>
            <div className="trace-subagent-error" role="alert">
              {errorText}
            </div>
          </div>
        )}
        {tc.backgroundSummary && tc.backgroundSummary !== errorText && (
          <div className="trace-detail-section">
            <div className="trace-detail-label">{t("trace.subagentDetail.summaryLabel")}</div>
            <div className="trace-subagent-summary-line">{tc.backgroundSummary}</div>
          </div>
        )}
        {flattenedSteps.length > 0 ? (
          <div className="trace-detail-section">
            <div className="trace-detail-label">
              {t("trace.subagentDetail.stepsLabel", { count: flattenedSteps.length })}
            </div>
            <div className="trace-subagent-steps">
              {flattenedSteps.map(({ step: child, depth }) => (
                <div
                  key={child.tc.callId}
                  className="trace-subagent-step"
                  style={depth > 0 ? { paddingLeft: depth * 14 } : undefined}
                >
                  <span className={`trace-card-dot ${child.effectiveStatus}`} aria-hidden="true" />
                  <span className="trace-subagent-step-name mono">
                    {child.info.verb || child.tc.toolName}
                  </span>
                  {child.info.target && (
                    <span className="trace-subagent-step-summary" title={child.info.fullTarget || child.info.target}>
                      {child.info.target}
                    </span>
                  )}
                  {typeof child.tc.durationMs === "number" && child.tc.durationMs > 0 && (
                    <span className="trace-subagent-step-dur mono">
                      {child.tc.durationMs >= 1000
                        ? `${(child.tc.durationMs / 1000).toFixed(1)}s`
                        : `${child.tc.durationMs}ms`}
                    </span>
                  )}
                </div>
              ))}
            </div>
          </div>
        ) : isBackground ? (
          <div className="trace-detail-section">
            <div className="trace-subagent-empty">{t("trace.subagentDetail.nestedStepsEmpty")}</div>
          </div>
        ) : null}
        {prompt && (
          <div className="trace-detail-section">
            <div className="trace-detail-label">{t("trace.subagentDetail.promptLabel")}</div>
            <pre className="trace-detail-pre trace-subagent-prompt">{prompt}</pre>
          </div>
        )}
        {tc.resultPreview && tc.resultPreview !== errorText && (
          <div className="trace-detail-section">
            <div className="trace-detail-label">{t("trace.command.outputPreview")}</div>
            <pre className="trace-detail-pre">{tc.resultPreview}</pre>
          </div>
        )}
      </div>
    </div>
  );
}

function SubagentDetailCard({
  tc,
  title,
  effectiveStatus,
  parentStreaming,
}: {
  tc: ToolCallSnapshot;
  title: string;
  effectiveStatus: ToolCallSnapshot["status"];
  parentStreaming: boolean;
}) {
  const { t } = useTranslation("activity");
  const entries = useMemo(() => extractSubagentEntries(tc.args ?? {}), [tc.args]);
  const copyText =
    entries
      .map((entry) => entry.prompt || entry.conversationId || "")
      .filter(Boolean)
      .join("\n\n---\n\n") || JSON.stringify(tc.args ?? {}, null, 2);

  return (
    <div className="trace-detail-card trace-subagent-card">
      <div className="trace-card-head">
        <span className={`trace-card-dot ${effectiveStatus}`} aria-hidden="true" />
        <span className="trace-card-title" title={title}>
          {title}
        </span>
        <CopyActionButton text={copyText} />
      </div>
      <div className="trace-card-body">
        {entries.map((entry, idx) => (
          <div
            key={entry.conversationId || `${entry.role || "sub"}-${idx}`}
            className={entries.length > 1 ? "trace-subagent-entry" : undefined}
          >
            {(entry.role || entry.typeName) && (
              <div className="trace-detail-section">
                <div className="trace-detail-label">{t("trace.subagentDetail.roleLabel")}</div>
                <div className="trace-subagent-meta">
                  {entry.role && <span className="trace-subagent-chip is-strong">{entry.role}</span>}
                  {entry.typeName && <span className="trace-subagent-chip mono">{entry.typeName}</span>}
                </div>
              </div>
            )}
            {entry.prompt && (
              <div className="trace-detail-section">
                <div className="trace-detail-label">{t("trace.subagentDetail.promptLabel")}</div>
                <pre className="trace-detail-pre trace-subagent-prompt">{entry.prompt}</pre>
              </div>
            )}
            {entry.workspaceUris.length > 0 && (
              <div className="trace-detail-section">
                <div className="trace-detail-label">{t("trace.subagentDetail.workspaceLabel")}</div>
                <div className="trace-subagent-meta">
                  {entry.workspaceUris.map((uri) => (
                    <code key={uri} className="trace-subagent-chip mono">
                      {uri}
                    </code>
                  ))}
                </div>
              </div>
            )}
            {entry.conversationId && (
              <div className="trace-detail-section">
                <div className="trace-detail-label">{t("trace.subagentDetail.conversationIdLabel")}</div>
                <div className="trace-subagent-id-row">
                  <code className="trace-subagent-chip mono">{entry.conversationId}</code>
                  <CopyActionButton text={entry.conversationId} />
                </div>
              </div>
            )}
            {entry.conversationId && (
              <SubagentProgressPanel
                conversationId={entry.conversationId}
                logUri={entry.logUri}
                parentStreaming={parentStreaming}
              />
            )}
          </div>
        ))}
        {tc.resultPreview &&
          (effectiveStatus === "error" || !entries.some((entry) => Boolean(entry.conversationId))) && (
            <div className="trace-detail-section">
              <div className="trace-detail-label">{t("trace.command.outputPreview")}</div>
              <pre className="trace-detail-pre">{tc.resultPreview}</pre>
            </div>
          )}
      </div>
    </div>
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
  const { t } = useTranslation("activity");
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
      {status === "error" && <span className="trace-row-error-tag">{t("trace.row.failed")}</span>}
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
  const { t } = useTranslation("activity");
  if (targets.length === 0) return null;
  return (
    <div
      className={`trace-image-strip ${targets.length === 1 ? "single" : ""}`}
      aria-label={t("trace.images.stripAria", { count: targets.length })}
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
  const { t } = useTranslation("activity");
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return (
    <button
      type="button"
      className="trace-image-thumb"
      title={t("trace.images.thumbTitle", { name: target.name })}
      aria-label={t("trace.images.thumbAria", { name: target.name })}
      onClick={() => onOpen?.(target, group)}
    >
      <FilePreviewThumbnail
        url={target.url}
        remote={target.remote}
        alt={target.name}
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
  const { t } = useTranslation("activity");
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
  // Branch on the language-independent `verb`; `change.label` is localized text.
  const changeVerb =
    change.verb === "write"
      ? t("trace.toolSteps.writeFile")
      : change.verb === "edit"
        ? t("trace.toolSteps.editFile")
        : change.verb === "delete"
          ? t("trace.toolSteps.deleteFile")
          : change.verb === "pending"
            ? t("trace.toolSteps.pendingChange")
            : change.verb === "editSingleSample"
              ? t("trace.toolSteps.editSingleSample")
              : change.label;
  return (
    <div className={`trace-entry trace-entry-tool ${status} ${open ? "open" : ""}`}>
      <TraceToolRow
        info={{
          verb: changeVerb,
          target: basenameOf(path),
          category: "write",
        }}
        title={target || path}
        status={status}
        open={open}
        onToggle={() => setOpen(value => !value)}
        suffix={lines.length > 0 && <span className="file-change-counts">
          {change.contentsOnly ? t("trace.fileChange.lineCount", { count: lines.length }) : <>
            {added > 0 && <span className="file-add-count">+{added}</span>}
            {removed > 0 && <span className="file-remove-count">−{removed}</span>}
          </>}
        </span>}
      />
      {open && <div className="file-change" data-write={change.verb === "write" || undefined}>
        <div className="file-change-bar">
          {target && files ? <button type="button" className="chat-file-link" title={target} onClick={() => files.open(target)}>{pathLabel}</button>
            : <span title={path}>{pathLabel}</span>}
          {lines.length > 0 && <>
            <button type="button" className={`code-tool-btn ${wrap ? "active" : ""}`} aria-pressed={wrap} onClick={() => setWrap(!wrap)}>{t("trace.fileChange.wrap")}</button>
            <CopyActionButton text={change.contentsOnly ? rows.map(row => row.text).join("\n") : lines.join("\n")} />
          </>}
        </div>
        {lines.length > 0 && <div className={`file-change-lines${wrap ? " wrap" : ""}`}>
          {canFold ? <>
            {rows.slice(0, 4).map(row)}
            <button type="button" className="file-change-expand" aria-expanded={showAll} onClick={() => setShowAll(value => !value)}>
              {showAll
                ? t("trace.fileChange.collapseMiddle")
                : t("trace.fileChange.expandRemaining", { count: rows.length - 8 })}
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
  return message.content?.trim() || formatMessageError(message.error);
}

export function MessageTimeline(props: {
  messageId: string;
  status: MessageStatus;
  content: string;
  thought: string;
  toolCalls: ToolCallSnapshot[];
  blocks?: MessageTimelineBlock[];
  error?: MessageErrorInfo;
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
  onOpenApproval?: (approvalId: string) => void;
  onReworkDispatch?: (block: BotDispatchTimelineBlock) => void;
  onJumpToSession?: (sessionId: string, messageId?: string) => void;
  onJumpToItem?: (itemId: string) => void;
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
  subscribeToolOutput?: (messageId: string, callId: string, listener: () => void) => () => void;
  onLoadToolOutput?: (messageId: string, callId: string) => void;
  onOpenToolOutput?: (messageId: string, tc: ToolCallSnapshot) => void;
}) {
  const { t } = useTranslation("activity");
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

  const { steps, childStepsByParent } = useMemo(() => {
    const allSteps: ResolvedToolStep[] = props.toolCalls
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
    const knownIds = new Set(allSteps.map((s) => s.tc.callId));
    const byParent = new Map<string, ResolvedToolStep[]>();
    const topLevel: ResolvedToolStep[] = [];
    for (const step of allSteps) {
      const pid = step.tc.parentCallId;
      if (pid && pid !== step.tc.callId && knownIds.has(pid)) {
        const list = byParent.get(pid);
        if (list) list.push(step);
        else byParent.set(pid, [step]);
      } else {
        topLevel.push(step);
      }
    }
    return { steps: topLevel, childStepsByParent: byParent };
  }, [props.toolCalls, isStreaming, props.status]);

  const items = useMemo<TimelineItem[]>(() => {
    const result: TimelineItem[] = [];
    const stepById = new Map(steps.map((s) => [s.tc.callId, s]));

    if (props.blocks && props.blocks.length > 0) {
      const emittedCalls = new Set<string>();
      const hasExplicitSubsession = props.blocks.some((b) => b.type === "subsession");
      props.blocks.forEach((block, idx) => {
        if (block.type === "context_injection") {
          if (block.sections && block.sections.length > 0) {
            result.push({ kind: "context_injection", key: `ctx-${idx}`, block });
          }
        } else if (block.type === "compaction") {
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
        } else if (block.type === "formation") {
          result.push({
            kind: "formation",
            key: `b-fmt-${block.formationId}-${idx}`,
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

  const latestFormationBlocks = useMemo(() => {
    const map = new Map<string, { key: string; block: FormationTimelineBlock }>();
    for (const item of items) {
      if (item.kind === "formation") map.set(item.block.formationId, { key: item.key, block: item.block });
    }
    return map;
  }, [items]);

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

  const toggleCallDetail = (callId: string, currentOpen: boolean) => {
    setExpandedCallIds((prev) => ({ ...prev, [callId]: !currentOpen }));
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
            {t("trace.connection.reconnecting", {
              attempt: Math.max(1, props.connectionState?.attempt ?? 1),
              maxAttempts: props.connectionState?.maxAttempts ?? 5,
            })}
          </span>
          {props.onReconnectNow && (
            <button type="button" className="btn xs" onClick={props.onReconnectNow}>
              {t("trace.connection.reconnectNow")}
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
              {t("trace.connection.disconnectedTitle")}
            </span>
          </div>
          <div className="msg-conn-notice-desc">
            {t("trace.connection.disconnectedDesc")}
          </div>
          <div className="msg-conn-notice-actions">
            {props.onReconnectNow && (
              <button type="button" className="btn primary xs" onClick={props.onReconnectNow}>
                {t("trace.connection.reconnect")}
              </button>
            )}
            {props.onRefreshProgress && (
              <button type="button" className="btn xs" onClick={props.onRefreshProgress}>
                {t("trace.connection.refreshProgress")}
              </button>
            )}
            {hasPartialContent && props.onCopyPartial && (
              <button type="button" className="btn xs" onClick={props.onCopyPartial}>
                {t("trace.connection.copyPartial")}
              </button>
            )}
            <button
              type="button"
              className="btn xs"
              onClick={() => setShowConnDetail((v) => !v)}
            >
              {showConnDetail ? t("trace.connection.hideDetail") : t("trace.connection.showDetail")}
            </button>
          </div>
          {showConnDetail && (
            <div className="msg-conn-notice-detail">
              <div>
                {t("trace.connection.reason", {
                  reason: formatWsConnectionError(props.connectionState?.lastError) || t("trace.connection.defaultReason"),
                })}
              </div>
              {props.connectionState?.lastDisconnectedAt && (
                <div>
                  {t("trace.connection.disconnectedAt", {
                    time: new Date(props.connectionState.lastDisconnectedAt).toLocaleTimeString(i18n.language),
                  })}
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
    const isBackgroundWait = kind === "background_wait";
    const bgCount = props.runtimeNoticeMeta?.backgroundTaskCount;
    const elapsedSec =
      noticeSinceMs !== null ? Math.max(0, Math.floor((noticeNowMs - noticeSinceMs) / 1000)) : null;
    const elapsedLabel =
      elapsedSec !== null && elapsedSec >= 1
        ? elapsedSec >= 60
          ? `${Math.floor(elapsedSec / 60)}m ${String(elapsedSec % 60).padStart(2, "0")}s`
          : `${elapsedSec}s`
        : "";
    const showStop =
      Boolean(props.onStopTurn) &&
      (isToolStall || isBackgroundWait || kind === "stall_model" || kind === "upstream_retry");
    const showRetry = Boolean(props.onStopAndRetry) && (kind === "stall_model" || kind === "upstream_retry");
    const stopLabel = isBackgroundWait
      ? typeof bgCount === "number" && bgCount > 0
        ? t("trace.connection.stopWithBackground", { count: bgCount })
        : t("trace.connection.stopWithBackgroundGeneric")
      : t("trace.connection.stop");
    return (
      <div className={`msg-conn-notice ${isToolStall || isBackgroundWait ? "neutral" : "warn"}`} role="status">
        <span className="msg-conn-notice-body">
          {localizeRuntimeNotice(props.runtimeNotice, props.runtimeNoticeMeta)}
          {elapsedLabel && (
            <span className="msg-conn-elapsed">
              {isToolStall || isBackgroundWait
                ? t("trace.connection.elapsedRunning", { elapsed: elapsedLabel })
                : t("trace.connection.elapsedSilent", { elapsed: elapsedLabel })}
            </span>
          )}
        </span>
        {(showStop || showRetry) && (
          <span className="msg-conn-inline-actions">
            {showStop && (
              <button type="button" className="btn xs" onClick={props.onStopTurn}>
                {stopLabel}
              </button>
            )}
            {showRetry && (
              <button type="button" className="btn xs" onClick={props.onStopAndRetry}>
                {t("trace.connection.stopAndRetry")}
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
          <span className="trace-row-label">{isLiveActive ? t("trace.thought.thinking") : t("trace.thought.thought")}</span>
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

  const fetchedCallIdsRef = useRef<Set<string>>(new Set());
  React.useEffect(() => {
    const load = props.onLoadToolOutput;
    if (!load) return;
    for (const tc of props.toolCalls) {
      if (!expandedCallIds[tc.callId]) continue;
      if (!isCommandToolSnapshot(tc)) continue;
      if (fetchedCallIdsRef.current.has(tc.callId)) continue;
      const existing = props.getToolOutput?.(props.messageId, tc.callId);
      if (existing && existing.output.length > 0) continue;
      fetchedCallIdsRef.current.add(tc.callId);
      load(props.messageId, tc.callId);
    }
  }, [props.onLoadToolOutput, props.getToolOutput, props.messageId, props.toolCalls, expandedCallIds]);

  const [toolOutputTick, setToolOutputTick] = useState(0);
  const liveCommandKeys = useMemo(() => {
    if (!props.subscribeToolOutput) return "";
    const keys: string[] = [];
    for (const tc of props.toolCalls) {
      if (tc.status === "running" || expandedCallIds[tc.callId]) {
        keys.push(tc.callId);
      }
    }
    return keys.join("\0");
  }, [props.subscribeToolOutput, props.toolCalls, expandedCallIds]);

  React.useEffect(() => {
    const subscribe = props.subscribeToolOutput;
    if (!subscribe || !liveCommandKeys) return;
    const callIds = liveCommandKeys.split("\0");
    const unsubs = callIds.map((callId) =>
      subscribe(props.messageId, callId, () => setToolOutputTick((n) => n + 1))
    );
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [props.subscribeToolOutput, props.messageId, liveCommandKeys]);

  const renderToolEntry = (step: ResolvedToolStep, key: string) => {
    void toolOutputTick;
    const { tc, info, effectiveStatus } = step;
    if (effectiveStatus !== "error" && step.changes.length) {
      return <React.Fragment key={key}>
        {step.changes.map((change, index) => <FileChangePreview key={change.path + index}
          change={change} files={files} status={effectiveStatus} />)}
      </React.Fragment>;
    }
    const childSteps = childStepsByParent.get(tc.callId) ?? [];
    const isClaudeAgent = isClaudeAgentTool(tc) || childSteps.length > 0;
    const isStepOpen =
      expandedCallIds[tc.callId] ??
      (isClaudeAgent && (effectiveStatus === "error" || Boolean(tc.backgroundError)));
    const hasArgs = tc.args && Object.keys(tc.args).length > 0;
    const isCommand = info.category === "cmd";
    const outputEntry = isCommand ? props.getToolOutput?.(props.messageId, tc.callId) : undefined;
    const isRunningCmd = effectiveStatus === "running";
    const hasOutput = Boolean(outputEntry && outputEntry.output.length > 0);
    // Lazy ANSI stripping: only compute preview when the command card is expanded or actively running.
    const livePreview =
      hasOutput && outputEntry && (isStepOpen || isRunningCmd)
        ? getCachedInlineOutputPreview(outputEntry)
        : null;
    const hasCommand = isCommand && Boolean(info.displayCommand || info.fullTarget);
    const hasDetails =
      isClaudeAgent ||
      hasArgs ||
      Boolean(tc.resultPreview) ||
      Boolean(tc.backgroundError) ||
      Boolean(tc.backgroundSummary) ||
      hasCommand ||
      hasOutput;
    const commandText = info.displayCommand || info.fullTarget || "";
    const supportsLive = Boolean(tc.supportsLiveOutput || outputEntry?.live);
    const canOpenViewer =
      isCommand &&
      Boolean(props.onOpenToolOutput) &&
      (isRunningCmd || hasOutput || Boolean(tc.resultPreview));
    const openViewerLabel = isRunningCmd
      ? supportsLive
        ? livePreview?.text
          ? t("trace.command.liveOutput")
          : t("trace.command.viewLiveOutput")
        : t("trace.command.viewOutput")
      : t("trace.command.openInTerminalTitle");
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
            onToggle={hasDetails ? () => toggleCallDetail(tc.callId, isStepOpen) : undefined}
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
                  ? t("trace.command.openLiveInTerminalTitle")
                  : t("trace.command.openInTerminalTitle")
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
          <div className="trace-conv-hits" aria-label={t("trace.convHits.aria")}>
            {convSearchHits.map((hit) => {
              const dateLabel = hit.createdAt
                ? (() => {
                    const ms = Date.parse(hit.createdAt);
                    return Number.isFinite(ms) ? new Date(ms).toLocaleDateString(i18n.language) : "";
                  })()
                : "";
              const canJump = Boolean(props.onJumpToMessage || props.onJumpToSession);
              return (
                <button
                  key={`${hit.channelId}:${hit.messageId}`}
                  type="button"
                  className="trace-conv-hit"
                  disabled={!canJump}
                  title={t("trace.convHits.jumpTitle", { channel: hit.channelName })}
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
                    {hit.archived && <span className="trace-conv-hit-badge">{t("trace.convHits.archived")}</span>}
                    {hit.matchedBy.includes("vector") && (
                      <span className="trace-conv-hit-badge accent">{t("trace.convHits.semantic")}</span>
                    )}
                    <span className="trace-conv-hit-meta">
                      {hit.senderName || t("trace.defaultSender")}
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
          tc.toolName.trim().toLowerCase() === "invoke_subagent" ? (
            <SubagentDetailCard
              tc={tc}
              title={info.fullTarget || tc.toolName}
              effectiveStatus={effectiveStatus}
              parentStreaming={isStreaming}
            />
          ) : isClaudeAgent ? (
            <ClaudeAgentDetailCard
              tc={tc}
              title={info.fullTarget || tc.toolName}
              effectiveStatus={effectiveStatus}
              childSteps={childSteps}
              childStepsByParent={childStepsByParent}
            />
          ) : isCommand ? (
            <div className="trace-detail-card trace-detail-cmd">
              <div className="trace-card-head">
                <span className={`trace-card-dot ${effectiveStatus}`} aria-hidden="true" />
                <code className="trace-cmd-line" title={info.fullTarget || commandText}>
                  <span className="trace-cmd-prompt">$</span> {commandText || tc.toolName}
                </code>
                {typeof exitCode === "number" && (
                  <span className={`trace-exit-tag ${exitCode === 0 ? "ok" : "err"}`}>
                    {t("trace.command.exitCode", { code: exitCode })}
                  </span>
                )}
                {canOpenViewer && (
                  <button
                    type="button"
                    className="trace-copy-btn trace-viewer-inline-btn"
                    title={t("trace.command.terminalInlineTitle")}
                    onClick={() => props.onOpenToolOutput?.(props.messageId, tc)}
                  >
                    <IconTerminal size={12} />
                    <span>{t("trace.command.terminalView")}</span>
                  </button>
                )}
                <CopyActionButton text={livePreview?.text || tc.resultPreview || commandText || ""} />
              </div>
              {livePreview?.text ? (
                <div className="trace-cmd-output">
                  {(livePreview.clipped || (outputEntry && outputEntry.droppedChars > 0)) && (
                    <div className="trace-cmd-clipped">
                      {outputEntry && outputEntry.droppedChars > 0
                        ? t("trace.command.outputClippedWithBytes", { bytes: formatByteCount(outputEntry.droppedChars) })
                        : t("trace.command.outputClipped")}
                    </div>
                  )}
                  <pre className="trace-detail-pre trace-cmd-pre">{livePreview.text}</pre>
                </div>
              ) : effectiveStatus === "running" ? (
                <div className="trace-cmd-output">
                  <div className="trace-cmd-waiting">
                    {supportsLive
                      ? t("trace.command.waitingLive")
                      : t("trace.command.waitingNoLive")}
                  </div>
                </div>
              ) : tc.resultPreview ? (
                <div className="trace-cmd-output">
                  <pre className="trace-detail-pre trace-cmd-pre">{tc.resultPreview}</pre>
                </div>
              ) : hasArgs ? (
                <div className="trace-card-body">
                  <div className="trace-detail-section">
                    <div className="trace-detail-label">{t("trace.command.args")}</div>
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
                    <div className="trace-detail-label">{t("trace.command.inputArgs")}</div>
                    <pre className="trace-detail-pre">{JSON.stringify(tc.args, null, 2)}</pre>
                  </div>
                )}
                {tc.resultPreview && (
                  <div className="trace-detail-section">
                    <div className="trace-detail-label">{t("trace.command.outputPreview")}</div>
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
          <span className="trace-row-label">
            {localizeRuntimeNotice(props.runtimeNotice, props.runtimeNoticeMeta)}
          </span>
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
          <span className="activity-spinner" aria-hidden="true" /> {t("trace.streaming.waitingAgent")}
        </div>
      );
    }

    const lastSeg = segments[segments.length - 1];
    const hasStreamingBody = segments.some((s) => s.kind !== "context_injection");
    const embedActiveInLastGroup = Boolean(
      isActivePhase && lastSeg?.kind === "process" && (groupOpenOverrides[lastSeg.key] ?? true)
    );

    return (
      <div className="msg-timeline msg-timeline-live">
        {segments.map((seg, segIdx) => {
          if (seg.kind === "context_injection") {
            return <ContextInjectionTrace key={seg.key} block={seg.block} />;
          }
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
                  onOpenApproval={props.onOpenApproval}
                  onRework={props.onReworkDispatch}
                />
              </div>
            );
          }

          if (seg.kind === "formation") {
            const latest = latestFormationBlocks.get(seg.block.formationId);
            if (!latest || latest.key !== seg.key) return null;
            return (
              <FormationCapsule
                key={seg.key}
                block={latest.block}
                botMap={props.botMap}
                defaultExpanded={true}
                onJumpToSession={props.onJumpToSession}
                onJumpToItem={props.onJumpToItem}
              />
            );
          }

          if (seg.kind === "group_milestone") {
            return (
              <div key={seg.key} className="group-milestone-card">
                <div className="group-milestone-head">
                  <span className="group-milestone-badge">Epoch #{seg.block.epoch}</span>
                  <span className="group-milestone-title">{seg.block.title}</span>
                  <span className="group-milestone-meta">
                    {t("trace.milestone.archivedCount", { count: seg.block.archivedMessageCount })}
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
        {!hasStreamingBody && !isActivePhase && !isReconnecting && !isDisconnected && !props.runtimeNotice && (
          <div className="msg-bot-text">
            <span className="activity-spinner" aria-hidden="true" /> {t("trace.streaming.waitingAgent")}
          </div>
        )}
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
    | ContextInjectionItem
    | CompactionItem
    | SteeringItem
    | { kind: "subsession"; key: string; block: SubsessionTimelineBlock }
    | { kind: "bot_dispatch"; key: string; block: BotDispatchTimelineBlock }
    | { kind: "formation"; key: string; block: FormationTimelineBlock }
    | { kind: "group_milestone"; key: string; block: GroupMilestoneTimelineBlock }
  >;
  type CompletedSegment =
    | ContextInjectionItem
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
    if (item.kind === "subsession" || item.kind === "bot_dispatch" || item.kind === "formation" || item.kind === "group_milestone") continue;
    if (item.kind === "context_injection" || item.kind === "compaction" || item.kind === "steering") {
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
  // Context injection metadata, compaction notices, and mid-turn steering bubbles are not bot replies.
  const replyItems = finalItems.filter(
    (item) => item.kind !== "context_injection" && item.kind !== "compaction" && item.kind !== "steering"
  );

  const errorText = formatMessageError(props.error);
  const hasResult =
    replyItems.length > 0 ||
    pinnedSubsessions.length > 0 ||
    pinnedDispatches.length > 0 ||
    Boolean(props.hasAttachments) ||
    Boolean(errorText);
  const outcome =
    props.status === "error"
      ? { tone: "err", label: t("trace.outcome.error") }
      : props.status === "cancelled"
        ? { tone: "warn", label: t("trace.outcome.cancelled") }
        : props.status === "done" && !hasResult
          ? { tone: "warn", label: t("trace.outcome.empty") }
          : null;

  return (
    <div className="msg-timeline">
      {completedSegments.map((seg, segIdx) => {
        if (seg.kind === "context_injection") {
          return <ContextInjectionTrace key={seg.key} block={seg.block} />;
        }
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
                onOpenApproval={props.onOpenApproval}
                onRework={props.onReworkDispatch}
              />
            );
          })}
        </div>
      )}

      {finalItems.length > 0 && (
        <>
          {finalItems.map((item) => {
            if (item.kind === "context_injection") {
              return <ContextInjectionTrace key={item.key} block={item.block} />;
            }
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
                    onOpenApproval={props.onOpenApproval}
                    onRework={props.onReworkDispatch}
                  />
                </div>
              );
            }
            if (item.kind === "formation") {
              const latest = latestFormationBlocks.get(item.block.formationId);
              if (!latest || latest.key !== item.key) return null;
              return (
                <FormationCapsule
                  key={item.key}
                  block={latest.block}
                  botMap={props.botMap}
                  defaultExpanded={true}
                  onJumpToSession={props.onJumpToSession}
                  onJumpToItem={props.onJumpToItem}
                />
              );
            }
            if (item.kind === "group_milestone") {
              return (
                <div key={item.key} className="group-milestone-card">
                  <div className="group-milestone-head">
                    <span className="group-milestone-badge">Epoch #{item.block.epoch}</span>
                    <span className="group-milestone-title">{item.block.title}</span>
                    <span className="group-milestone-meta">
                      {t("trace.milestone.archivedCount", { count: item.block.archivedMessageCount })}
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
      {errorText && (
        <div className="msg-conn-notice error" role="status">
          {errorText.split("\n").map((line, idx) => (
            <div key={idx}>{line}</div>
          ))}
        </div>
      )}
      {(props.onRetryEmpty || props.onRetryBusy || props.onResumeTask) && <div className="msg-conn-notice-actions">
        {props.onRetryEmpty && (
          <button type="button" className="btn xs" disabled={retrying} onClick={async () => {
            setRetrying(true);
            try { await props.onRetryEmpty?.(); } finally { setRetrying(false); }
          }}>{retrying ? t("trace.actions.retrying") : t("trace.actions.retryTurn")}</button>
        )}
        {props.onRetryBusy && (
          <button type="button" className="btn xs" disabled={busyRetrying} onClick={async () => {
            setBusyRetrying(true);
            try { await props.onRetryBusy?.(); } finally { setBusyRetrying(false); }
          }}>{busyRetrying ? t("trace.actions.retrying") : t("trace.actions.retry")}</button>
        )}
        {props.onResumeTask && (
          <button type="button" className="btn xs" disabled={resuming} onClick={async () => {
            setResuming(true);
            try { await props.onResumeTask?.(); } finally { setResuming(false); }
          }}>{resuming ? t("trace.actions.resuming") : t("trace.actions.resumeTask")}</button>
        )}
      </div>}
    </div>
  );
}
