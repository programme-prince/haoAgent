import {
  ASYNC_CALLBACK_PREFIX_RE,
  ASYNC_FAILURE_PREFIX_RE,
  PARENT_DISPATCH_PREFIX,
  PARENT_DISPATCH_PREFIX_RE,
  getRuntimeDisplayLabel,
  type BotConfig,
  type BotDispatchTimelineBlock,
  type ChannelRecord,
  type FormationTimelineBlock,
  type MessageRecord,
  type RuntimeType,
  type SubsessionTimelineBlock,
  type ToolCallSnapshot,
  type WorkItemRecord,
} from "@haoagent/shared";
import { parseSystemSubsessionNotice, summarizeClientText } from "./components/SubsessionCard.js";
import { extractMessagePlanSteps, normalizePlanStepStatus } from "./plan-steps.js";
import { tr } from "./i18n/tr.js";
import { formatMessageError, localizeRuntimeNotice } from "./i18n/daemon-compat.js";

export type TimelineFilter = "all" | "collab" | "issues";

export type TimelineTone = "neutral" | "accent" | "success" | "error" | "warning" | "muted";

export type TimelineAvatar =
  | { kind: "user" }
  | { kind: "bot"; botId: string; name: string; avatar?: string }
  | { kind: "runtime"; runtimeType: RuntimeType; label: string }
  | { kind: "system"; label: string };

export type TimelineNodeKind =
  | "local_task"
  | "user_message"
  | "bot_reply"
  | "subsession_dispatch"
  | "subsession_report"
  | "subsession_blocker"
  | "bot_dispatch_sent"
  | "bot_dispatch_reply"
  | "bot_dispatch_failed"
  | "incoming_notice"
  | "child_fork";

export type SpineDotStyle = "hollow" | "solid" | "subtle" | "none";

export interface TimelineNode {
  id: string;
  kind: TimelineNodeKind;
  isCollab: boolean;
  isIssue: boolean;
  tone: TimelineTone;
  dotStyle: SpineDotStyle;
  title: string;
  subtitle?: string;
  summary: string;
  statusText?: string;
  statusTone?: TimelineTone;
  timestamp: string;
  timeLabel: string;
  messageId?: string;
  sessionId?: string;
  taskId?: string;
  reportMessageId?: string;
  taskState?: string;
  finding?: string;
  findingMessageId?: string;
  batchLabel?: string;
  avatar?: TimelineAvatar;
}

export type TimelineEdgeKind =
  | "roundtrip"
  | "running"
  | "failed"
  | "outgoing"
  | "incoming"
  | "fork";

export interface TimelineEdge {
  id: string;
  kind: TimelineEdgeKind;
  tone: TimelineTone;
  lane: number;
  startNodeId?: string;
  endNodeId?: string;
  anchorNodeId: string;
  avatar: TimelineAvatar;
  durationLabel?: string;
  runningSince?: number;
  sessionId?: string;
  /**
   * The end node (reply/report) was folded into this dispatch row in task view,
   * so the roundtrip must close back onto the spine without a separate end row.
   */
  foldedEnd?: boolean;
}

export interface CollaborationTimelineData {
  nodes: TimelineNode[];
  edges: TimelineEdge[];
  laneCount: number;
  counts: {
    all: number;
    collab: number;
    issues: number;
  };
}

export function runtimeDisplayLabel(runtimeType?: RuntimeType): string {
  if (!runtimeType) return tr("activity:timelineLib.defaultSubsession");
  return getRuntimeDisplayLabel(runtimeType);
}

export function formatTimelineClock(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function formatTimelineDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return tr("activity:timelineLib.durationUnderSecond");
  const sec = Math.round(ms / 1000);
  if (sec < 60) return tr("activity:timelineLib.durationSeconds", { count: sec });
  const min = Math.round(ms / 60_000);
  if (min < 60) return tr("activity:timelineLib.durationMinutes", { count: Math.max(1, min) });
  const hours = (ms / 3_600_000).toFixed(1).replace(/\.0$/, "");
  return tr("activity:timelineLib.durationHours", { count: hours });
}

// Protocol prefixes written by the daemon. They must match the wire text verbatim,
// so they are never localized here.
const PROTOCOL_PREFIXES = [
  PARENT_DISPATCH_PREFIX_RE,
  ASYNC_CALLBACK_PREFIX_RE,
  ASYNC_FAILURE_PREFIX_RE,
];

function summarizeText(raw: string, maxLen = 72): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^>[^\n]*\n+/gm, "")
    .replace(/^\*\*@[^*]+\*\*\s*/g, "")
    .replace(PROTOCOL_PREFIXES[0], "")
    .replace(PROTOCOL_PREFIXES[1], "")
    .replace(PROTOCOL_PREFIXES[2], "")
    .replace(/[#*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

function runtimeAvatar(runtimeType: RuntimeType | undefined, fallbackLabel: string): TimelineAvatar {
  if (runtimeType) {
    return {
      kind: "runtime",
      runtimeType,
      label: runtimeDisplayLabel(runtimeType),
    };
  }
  return { kind: "system", label: fallbackLabel };
}

function botAvatar(botId: string, botMap: Map<string, BotConfig>): TimelineAvatar {
  const bot = botMap.get(botId);
  return {
    kind: "bot",
    botId,
    name: bot?.name || botId,
    avatar: bot?.avatar,
  };
}

function shortToolName(toolName: string): string {
  const idx = toolName.lastIndexOf("__");
  return idx >= 0 ? toolName.slice(idx + 2) : toolName;
}

function extractLegacySendToBotCalls(toolCalls: ToolCallSnapshot[]): Array<{
  callId: string;
  targetBotId: string;
  message: string;
  waitReply: boolean;
  status: ToolCallSnapshot["status"];
  error?: string;
}> {
  const out: Array<{
    callId: string;
    targetBotId: string;
    message: string;
    waitReply: boolean;
    status: ToolCallSnapshot["status"];
    error?: string;
  }> = [];
  for (const tc of toolCalls) {
    if (shortToolName(tc.toolName) !== "send_to_bot") continue;
    const targetBotId = typeof tc.args?.target_bot_id === "string" ? tc.args.target_bot_id : "";
    const message = typeof tc.args?.message === "string" ? tc.args.message : "";
    if (!targetBotId) continue;
    out.push({
      callId: tc.callId,
      targetBotId,
      message,
      waitReply: tc.args?.wait_reply !== false,
      status: tc.status,
      error: tc.status === "error" ? (tc.resultPreview || tr("activity:timelineLib.sendFailed")) : undefined,
    });
  }
  return out;
}

interface DispatchStart {
  taskId?: string;
  node: TimelineNode;
  edge: TimelineEdge;
}

type SubsessionReport = { node: TimelineNode; block: SubsessionTimelineBlock };
function isPendingReply(message: MessageRecord): boolean {
  return message.status === "streaming" || message.status === "queued";
}

interface BotResult {
  node: TimelineNode;
  dispatchId: string;
  durationMs?: number;
  status?: string;
  reason: string;
  delivered: boolean;
}

function buildDispatchIndex(messages: MessageRecord[]) {
  const byId = new Map(messages.map(message => [message.id, message]));
  const consumed = new Set<string>();
  const mirrorDispatch = new Map<string, { id: string; target: string }>();
  const mirrorByDispatch = new Map<string, MessageRecord>();
  const sentById = new Map<string, MessageRecord>();
  const explicitResult = new Set<string>();
  const resultByBlock = new Map<BotDispatchTimelineBlock, MessageRecord>();
  const copiedCandidates = new Map<string, MessageRecord[]>();
  // forkChannelSession assigns all copied rows one prefix plus a ten-digit ordinal.
  const copyBatch = (id: string) => /^(msg_.+)_[0-9]{10}$/.exec(id)?.[1];
  const candidateKey = (batch: string, trace: string, sender: string, target?: string | null) =>
    JSON.stringify([batch, trace, sender, target ?? null]);
  const records: Array<{ block: BotDispatchTimelineBlock; carrier: MessageRecord }> = [];
  for (const carrier of messages) {
    const batch = copyBatch(carrier.id);
    if (batch && carrier.senderType === "bot" && carrier.senderBotId) {
      const key = candidateKey(batch, carrier.traceId, carrier.senderBotId, carrier.targetBotId);
      const candidates = copiedCandidates.get(key);
      if (candidates) candidates.push(carrier);
      else copiedCandidates.set(key, [carrier]);
    }
    for (const block of carrier.blocks ?? []) {
      if (block.type !== "bot_dispatch") continue;
      records.push({ block, carrier });
      if (block.kind === "sent") {
        sentById.set(block.dispatchId, carrier);
        if (block.targetMessageId) mirrorDispatch.set(block.targetMessageId, { id: block.dispatchId, target: block.targetBotId });
      } else explicitResult.add(block.dispatchId);
    }
  }

  // Prefer exact IDs. Old forks assigned new row IDs while preserving references in blocks.
  for (const { block } of records) {
    const exact = block.targetMessageId && byId.get(block.targetMessageId);
    if (!exact) continue;
    consumed.add(exact.id);
    if (block.kind === "sent") {
      mirrorByDispatch.set(block.dispatchId, exact);
    } else if (!exact.targetBotId) {
      resultByBlock.set(block, exact);
    }
  }
  for (const { block, carrier } of records) {
    if (!block.targetMessageId || byId.has(block.targetMessageId)) continue;
    const batch = copyBatch(carrier.id);
    if (!batch) continue;
    const isSent = block.kind === "sent";
    const source = sentById.get(block.dispatchId) ?? carrier;
    const key = candidateKey(batch, source.traceId, isSent ? block.fromBotId : block.targetBotId, isSent ? block.targetBotId : null);
    const candidates = (copiedCandidates.get(key) ?? []).filter(candidate =>
      !consumed.has(candidate.id) && candidate.id !== carrier.id);
    const match = candidates.find(candidate => {
      const body = isSent ? candidate.content.replace(/^\*\*@[\s\S]*?\*\*\s*/, "") : candidate.content;
      return summarizeClientText(body) === (block.summary ?? "");
    }) ?? (isSent && block.summary === undefined && candidates.length === 1 ? candidates[0] : undefined);
    if (!match) continue;
    consumed.add(match.id);
    if (isSent) {
      mirrorDispatch.set(match.id, { id: block.dispatchId, target: block.targetBotId });
      mirrorByDispatch.set(block.dispatchId, match);
    } else {
      resultByBlock.set(block, match);
    }
  }
  // A mirrored row may have no structured sent block (older daemon).
  for (const message of messages) {
    if (message.senderType === "bot" && message.targetBotId && !mirrorDispatch.has(message.id)) {
      mirrorDispatch.set(message.id, { id: message.id, target: message.targetBotId });
    }
  }
  return { byId, consumed, mirrorDispatch, mirrorByDispatch, explicitResult, resultByBlock };
}

export function buildCollaborationTimeline(params: {
  activeChannel: ChannelRecord | null;
  messages: MessageRecord[];
  channels: ChannelRecord[];
  bots: BotConfig[];
  filter?: TimelineFilter;
  taskView?: { items?: WorkItemRecord[]; attentionChannels?: ReadonlySet<string> };
}): CollaborationTimelineData {
  const { activeChannel, messages, channels, bots, filter = "all", taskView } = params;
  if (!activeChannel) {
    return {
      nodes: [],
      edges: [],
      laneCount: 0,
      counts: { all: 0, collab: 0, issues: 0 },
    };
  }

  const botMap = new Map(bots.map((b) => [b.id, b]));
  const channelMap = new Map(channels.map((c) => [c.id, c]));
  const isGroup = activeChannel.type === "group";

  const nodes: TimelineNode[] = [];
  const edges: TimelineEdge[] = [];
  const representedChildSessions = new Set<string>();
  const representedTasks = new Set<string>();
  const history = messages.filter(message => message.channelId === activeChannel.id);
  const index = buildDispatchIndex(history);
  const botStarts = new Map<string, DispatchStart>();
  const botResults: BotResult[] = [];
  const mirroredReplies = new Map<string, MessageRecord>();
  const seenBlocks = new Set<string>();
  const taskStarts = new Map<string, DispatchStart>();
  const sessionStarts = new Map<string, DispatchStart[]>();
  const reports: SubsessionReport[] = [];
  const findings: SubsessionReport[] = [];
  const folded = new Set<string>();
  const predecessors = new Map<string, string[]>();
  const previousBlock = new Map<string, TimelineNode>();

  function rememberOrder(carrier: MessageRecord, node: TimelineNode) {
    const previous = previousBlock.get(carrier.id);
    if (previous) predecessors.set(node.id, [previous.id]);
    previousBlock.set(carrier.id, node);
  }

  const pushNode = (node: TimelineNode) => {
    nodes.push(node);
    return node;
  };
  const pushEdge = (edge: TimelineEdge) => {
    edges.push(edge);
    return edge;
  };

  function branch(node: TimelineNode, avatar: TimelineAvatar, kind: TimelineEdgeKind): TimelineEdge {
    const incoming = kind === "incoming";
    return pushEdge({
      id: "edge-" + node.id, kind, tone: node.tone, lane: 1, anchorNodeId: node.id,
      startNodeId: incoming ? undefined : node.id, endNodeId: incoming ? node.id : undefined,
      sessionId: node.sessionId, avatar,
    });
  }

  function connect(start: DispatchStart, end: TimelineNode, durationMs?: number) {
    const elapsed = durationMs ?? Date.parse(end.timestamp) - Date.parse(start.node.timestamp);
    const duration = formatTimelineDuration(elapsed);
    start.node.tone = end.tone;
    start.node.statusTone = end.tone;
    start.node.statusText = end.isIssue
      ? end.statusText
      : duration
        ? tr("activity:timelineLib.repliedWithDuration", { duration })
        : tr("activity:timelineLib.replied");
    if (taskView) {
      folded.add(end.id);
      start.node.isIssue = end.isIssue;
      start.node.taskState = end.taskState ?? (end.isIssue ? "error" : "done");
      start.node.summary = end.summary || start.node.summary;
      if (end.isIssue && end.kind === "subsession_report" && end.messageId !== start.node.messageId) {
        start.node.reportMessageId = end.messageId;
      }
      if (!end.isIssue) {
        start.node.statusText = duration
          ? tr("activity:timelineLib.doneWithDuration", { duration })
          : tr("activity:timelineLib.done");
      }
    }
    start.edge.kind = "roundtrip";
    start.edge.tone = end.tone;
    start.edge.endNodeId = end.id;
    start.edge.durationLabel = duration || undefined;
    start.edge.runningSince = undefined;
    const prior = predecessors.get(end.id) ?? [];
    prior.push(start.node.id);
    predecessors.set(end.id, prior);
  }

  function addSubsession(msg: MessageRecord, block: SubsessionTimelineBlock, i: number, fullText?: string) {
    const channel = channelMap.get(block.sessionId);
    const runtime = block.runtimeType ?? channel?.session?.runtimeType;
    const rt = runtimeDisplayLabel(runtime);
    const name = block.title || channel?.name || tr("activity:timelineLib.defaultSubsession");
    const avatar = runtimeAvatar(runtime, name);
    const dispatch = block.kind === "dispatched" || block.kind === "reused";
    const blocker = block.kind === "blocker";
    const cancelled = block.state === "cancelled";
    const issue = blocker || block.state === "error" || block.state === "blocked" || cancelled;
    const tone = cancelled ? "warning" : issue ? "error" : "success";
    const timestamp = !dispatch && msg.senderType === "bot" ? msg.updatedAt || msg.createdAt : msg.createdAt;
    const node = pushNode({
      id: `sub-${block.kind}-${msg.id}-${i}`,
      kind: dispatch ? "subsession_dispatch" : blocker ? "subsession_blocker" : "subsession_report",
      isCollab: true, isIssue: issue, tone, dotStyle: dispatch ? "hollow" : "solid",
      title: dispatch
        ? tr(block.kind === "reused" ? "activity:timelineLib.reusedPrefix" : "activity:timelineLib.sentPrefix", { target: rt })
        : rt + " " + tr(
            blocker ? "activity:timelineLib.blockerSuffix"
              : cancelled ? "activity:timelineLib.cancelledSuffix"
              : issue ? "activity:timelineLib.errorSuffix"
              : "activity:timelineLib.replySuffix"
          ),
      subtitle: tr("activity:timelineLib.subsessionSubtitle", { name }),
      summary: summarizeText(block.summary || fullText || (dispatch ? name : blocker
        ? tr("activity:timelineLib.blockerSummary")
        : tr("activity:timelineLib.subsessionDoneSummary"))),
      statusText: dispatch
        ? tr("activity:timelineLib.dispatched")
        : blocker ? tr("activity:timelineLib.blockerStatus")
          : cancelled ? tr("activity:timelineLib.cancelledStatus")
            : issue ? tr("activity:timelineLib.errorStatus")
              : tr("activity:timelineLib.doneStatus"),
      statusTone: tone, timestamp, timeLabel: formatTimelineClock(timestamp), messageId: msg.id,
      sessionId: block.sessionId || undefined, taskId: block.taskId, taskState: block.state, avatar,
    });
    rememberOrder(msg, node);
    if (block.sessionId) representedChildSessions.add(block.sessionId);
    if (!blocker && block.taskId) representedTasks.add(block.taskId);
    if (taskView) {
      node.title = name;
      node.subtitle = rt;
    }
    if (dispatch) {
      const start = { node, edge: branch(node, avatar, "outgoing"), taskId: block.taskId };
      if (block.taskId) taskStarts.set(block.taskId, start);
      const starts = sessionStarts.get(block.sessionId);
      if (starts) starts.push(start);
      else sessionStarts.set(block.sessionId, [start]);
    } else if (blocker) {
      findings.push({ node, block });
      branch(node, avatar, "incoming");
    } else {
      reports.push({ node, block });
    }
  }

  function addBotStart(msg: MessageRecord, dispatchId: string, targetId: string, block?: BotDispatchTimelineBlock) {
    if (botStarts.has(dispatchId)) return;
    const mirror = index.mirrorByDispatch.get(dispatchId);
    const timestamp = mirror?.createdAt ?? msg.createdAt;
    const avatar = botAvatar(targetId, botMap);
    const waiting = Boolean(block?.waitReply);
    const node = pushNode({
      id: "bot-sent-" + dispatchId, kind: "bot_dispatch_sent", isCollab: true, isIssue: false,
      tone: waiting ? "accent" : "success", dotStyle: "hollow",
      title: tr("activity:timelineLib.sentPrefix", { target: botMap.get(targetId)?.name || targetId }),
      summary: summarizeText(block?.summary || mirror?.content || msg.content) || tr("activity:timelineLib.collabMessage"),
      statusText: waiting ? tr("activity:timelineLib.waitingReply") : tr("activity:timelineLib.delivered"), statusTone: waiting ? "accent" : "success",
      timestamp, timeLabel: formatTimelineClock(timestamp), avatar,
      messageId: block?.targetMessageId && index.byId.has(block.targetMessageId) ? block.targetMessageId : msg.id,
    });
    if (block) rememberOrder(msg, node);
    botStarts.set(dispatchId, { node, edge: branch(node, avatar, waiting ? "running" : "outgoing") });
  }

  function addBotResult(msg: MessageRecord, dispatchId: string, targetId: string, block?: BotDispatchTimelineBlock) {
    const target = block ? index.resultByBlock.get(block) : msg;
    const failed = block ? block.kind === "failed" : msg.status !== "done";
    const status = block?.status ?? target?.status;
    const avatar = botAvatar(targetId, botMap);
    const name = botMap.get(targetId)?.name || targetId;
    const timestamp = target?.updatedAt || target?.createdAt || msg.updatedAt || msg.createdAt;
    const tone = status === "cancelled" ? "warning" : failed ? "error" : "success";
    const reason = summarizeText(block?.error || (failed ? target?.content : "") || "", 64);
    const node = pushNode({
      id: "bot-result-" + dispatchId, kind: failed ? "bot_dispatch_failed" : "bot_dispatch_reply",
      isCollab: true, isIssue: failed, tone, dotStyle: "solid",
      title: failed
        ? tr("activity:timelineLib.collabErrorTitle", { name })
        : tr("activity:timelineLib.collabReplyTitle", { name }),
      summary: summarizeText(block?.summary || target?.content || "") ||
        (failed ? tr("activity:timelineLib.collabErrorSummary") : tr("activity:timelineLib.replied")),
      statusTone: tone, timestamp, timeLabel: formatTimelineClock(timestamp), avatar,
      messageId: block?.targetMessageId && target?.id === block.targetMessageId ? target.id : msg.id,
    });
    if (block) rememberOrder(msg, node);
    botResults.push({ node, dispatchId, durationMs: block?.durationMs, status, reason,
      delivered: Boolean(target) || block?.durationMs !== undefined });
  }

  for (const msg of history) {
    const timeLabel = formatTimelineClock(msg.createdAt);
    if (msg.senderType === "system") {
      const parsed = parseSystemSubsessionNotice(msg, channelMap, activeChannel.id);
      if (parsed) {
        addSubsession(msg, parsed.block, 0, parsed.fullText);
        continue;
      }
      const formationBlocks = msg.blocks?.filter((b): b is FormationTimelineBlock => b.type === "formation") ?? [];
      for (const fb of formationBlocks) {
        const templateLabel = tr(`activity:formation.template.${fb.template}`);
        pushNode({
          id: `formation-${fb.formationId}`,
          kind: "incoming_notice",
          isCollab: true,
          isIssue: fb.status === "failed",
          tone: fb.status === "completed" ? "success" : fb.status === "failed" ? "error" : fb.status === "needs_you" ? "warning" : "accent",
          dotStyle: "solid",
          title: tr("activity:formation.title", { template: templateLabel }),
          summary: fb.goal ? summarizeText(fb.goal) : tr(`activity:formation.status.${fb.status}`),
          statusText: tr(`activity:formation.status.${fb.status}`),
          statusTone: fb.status === "failed" ? "error" : fb.status === "needs_you" ? "warning" : "accent",
          timestamp: msg.createdAt,
          timeLabel,
          messageId: msg.id,
          avatar: { kind: "system", label: templateLabel },
        });
      }
      if (formationBlocks.length > 0) {
        continue;
      }
      // Generic system notice (skip empty)
      if (taskView) continue;
      const sysSummary = summarizeText(msg.content);
      if (sysSummary) {
        pushNode({
          id: `sys-${msg.id}`,
          kind: "incoming_notice",
          isCollab: false,
          isIssue: msg.status === "error",
          tone: msg.status === "error" ? "error" : "muted",
          dotStyle: "subtle",
          title: tr("activity:timelineLib.systemNotice"),
          summary: sysSummary,
          timestamp: msg.createdAt,
          timeLabel,
          messageId: msg.id,
        });
      }
      continue;
    }

    // 2. User messages
    if (msg.senderType === "user") {
      // Protocol prefix written by the daemon; matched verbatim, never localized.
      const isParentDispatch = msg.content.trim().startsWith(PARENT_DISPATCH_PREFIX);
      if (taskView && !isParentDispatch) continue;
      const summary = summarizeText(msg.content) || (msg.attachments.length > 0
        ? tr("activity:timelineLib.attachmentMessage")
        : tr("activity:timelineLib.emptyMessage"));

      if (isParentDispatch) {
        const parentChannel = activeChannel.session?.parentSessionId
          ? channelMap.get(activeChannel.session.parentSessionId)
          : undefined;
        const avatar = runtimeAvatar(parentChannel?.session?.runtimeType, tr("activity:timelineLib.mainSession"));
        const node = pushNode({
          id: `parent-dispatch-${msg.id}`,
          kind: "incoming_notice",
          isCollab: true,
          isIssue: false,
          tone: "accent",
          dotStyle: "solid",
          title: parentChannel
            ? tr("activity:timelineLib.parentDispatchTitle", { name: parentChannel.name })
            : tr("activity:timelineLib.parentDispatchFallback"),
          summary,
          timestamp: msg.createdAt,
          timeLabel,
          messageId: msg.id,
          sessionId: parentChannel?.id,
          avatar,
        });
        pushEdge({
          id: `edge-${node.id}`,
          kind: "incoming",
          tone: "accent",
          lane: 1,
          endNodeId: node.id,
          anchorNodeId: node.id,
          avatar,
          sessionId: parentChannel?.id,
        });
      } else {
        pushNode({
          id: `user-${msg.id}`,
          kind: "user_message",
          isCollab: false,
          isIssue: false,
          tone: "neutral",
          dotStyle: "subtle",
          title: tr("activity:timelineLib.userTitle"),
          subtitle: msg.groupReplyMode === "parallel" ? tr("activity:timelineLib.parallelWake") : undefined,
          summary,
          timestamp: msg.createdAt,
          timeLabel,
          messageId: msg.id,
          avatar: { kind: "user" },
        });
      }
      continue;
    }

    // 3. Bot messages: process structured blocks first, then mirrored/direct content
    const senderBotId = msg.senderBotId || "";
    const senderBot = senderBotId ? botMap.get(senderBotId) : undefined;
    const senderName = senderBot?.name || senderBotId || "Bot";

    const blocks = msg.blocks ?? [];
    for (const [i, block] of blocks.entries()) {
      if (block.type === "formation") {
        continue;
      } else if (block.type === "subsession") {
        addSubsession(msg, block, i);
      } else if (block.type === "bot_dispatch") {
        const key = JSON.stringify([block.dispatchId, block.kind]);
        if (seenBlocks.has(key)) continue;
        seenBlocks.add(key);
        if (block.kind === "sent") addBotStart(msg, block.dispatchId, block.targetBotId, block);
        else addBotResult(msg, block.dispatchId, block.targetBotId, block);
      }
    }

    // 3c. Fallback: legacy send_to_bot error toolCalls when no bot_dispatch block exists on this turn
    if (!blocks.some(b => b.type === "bot_dispatch")) {
      const legacyCalls = extractLegacySendToBotCalls(msg.toolCalls);
      for (const lc of legacyCalls) {
        if (lc.status !== "error") continue;
        const targetAvatar = botAvatar(lc.targetBotId, botMap);
        const targetName = targetAvatar.kind === "bot" ? targetAvatar.name : lc.targetBotId;
        const failNode = pushNode({
          id: `legacy-bot-fail-${msg.id}-${lc.callId}`,
          kind: "bot_dispatch_failed",
          isCollab: true,
          isIssue: true,
          tone: "error",
          dotStyle: "hollow",
          title: tr("activity:timelineLib.sentPrefix", { target: targetName }),
          summary: summarizeText(lc.message || tr("activity:timelineLib.collabMessage")),
          statusText: tr("activity:timelineLib.notDeliveredWithReason", {
            label: tr("activity:timelineLib.notDelivered"),
            reason: summarizeText(lc.error || tr("activity:timelineLib.sendFailed"), 64),
          }),
          statusTone: "error",
          timestamp: msg.createdAt,
          timeLabel,
          messageId: msg.id,
          avatar: targetAvatar,
        });
        pushEdge({
          id: `edge-${failNode.id}`,
          kind: "failed",
          tone: "error",
          lane: 1,
          startNodeId: failNode.id,
          anchorNodeId: failNode.id,
          avatar: targetAvatar,
        });
      }
    }

    // Structured blocks within a mirrored message still belong to this channel.
    if (index.consumed.has(msg.id)) continue;
    if (msg.targetBotId) {
      addBotStart(msg, msg.id, msg.targetBotId);
      continue;
    }
    const dispatch = msg.parentMessageId && index.mirrorDispatch.get(msg.parentMessageId);
    if (dispatch && dispatch.target === msg.senderBotId) {
      if (!index.explicitResult.has(dispatch.id)) {
        const previous = mirroredReplies.get(dispatch.id);
        // During repositioning, both target rows can be present until the suppression event arrives.
        if (!previous || (isPendingReply(previous) && !isPendingReply(msg)) ||
            (isPendingReply(previous) === isPendingReply(msg) && msg.id > previous.id)) {
          mirroredReplies.set(dispatch.id, msg);
        }
      }
      continue;
    }

    // 3g. Regular bot reply (skip empty turns that only dispatched subsessions/bots)
    const isIssue = msg.status === "error" || msg.status === "blocked" || msg.status === "cancelled";
    const isCollabBotReply = isGroup && (msg.hopDepth > 0 || activeChannel.memberBotIds.length > 1);
    if (taskView && !isIssue && !isCollabBotReply) continue;
    const contentSummary = summarizeText(msg.content);
    const errorSummary = contentSummary ? "" : summarizeText(formatMessageError(msg.error));
    const hasOnlyCollabBlocks = blocks.some(b => b.type === "subsession" || b.type === "bot_dispatch") && !contentSummary;
    const isStreaming = msg.status === "streaming" || msg.status === "queued";
    if (hasOnlyCollabBlocks && !isStreaming && !isIssue) {
      continue;
    }

    const botAv = senderBotId ? botAvatar(senderBotId, botMap) : { kind: "system" as const, label: senderName };
    const tone: TimelineTone = isIssue
      ? "error"
      : isStreaming
        ? "accent"
        : isCollabBotReply
          ? "success"
          : "neutral";

    const replyNode = pushNode({
      id: `bot-${msg.id}`,
      kind: "bot_reply",
      isCollab: isCollabBotReply,
      isIssue,
      tone,
      dotStyle: isCollabBotReply ? "solid" : "subtle",
      title: isGroup ? tr("activity:timelineLib.collabReplyTitle", { name: senderName }) : senderName,
      subtitle: msg.hopDepth > 0 ? tr("activity:timelineLib.relayHop", { count: msg.hopDepth }) : undefined,
      summary:
        contentSummary ||
        (isStreaming
          ? localizeRuntimeNotice(msg.runtimeNotice, msg.runtimeNoticeMeta) ||
            tr("activity:timelineLib.thinking")
          : errorSummary || (isIssue
            ? tr("activity:timelineLib.replyInterrupted")
            : tr("activity:timelineLib.noTextOutput"))),
      statusText: isStreaming
        ? localizeRuntimeNotice(msg.runtimeNotice, msg.runtimeNoticeMeta) ||
          tr("activity:timelineLib.generating")
        : msg.status === "error"
          ? tr("activity:timelineLib.replyFailed")
          : msg.status === "blocked"
            ? tr("activity:timelineLib.waitingApproval")
            : msg.status === "cancelled"
              ? tr("activity:timelineLib.cancelledStatus")
              : undefined,
      statusTone: isIssue ? "error" : isStreaming ? "accent" : undefined,
      timestamp: msg.createdAt,
      timeLabel,
      messageId: msg.id,
      avatar: botAv,
    });

    if (isGroup && msg.hopDepth > 0) {
      pushEdge({
        id: `edge-${replyNode.id}`,
        kind: "incoming",
        tone,
        lane: 1,
        endNodeId: replyNode.id,
        anchorNodeId: replyNode.id,
        avatar: botAv,
      });
    }
  }

  for (const [dispatchId, reply] of mirroredReplies) {
    if (!isPendingReply(reply)) {
      addBotResult(reply, dispatchId, reply.senderBotId!);
      continue;
    }
    const start = botStarts.get(dispatchId);
    if (!start) continue;
    start.node.tone = start.node.statusTone = start.edge.tone = "accent";
    start.node.statusText = reply.status === "queued"
      ? tr("activity:timelineLib.waitingTargetStart")
      : tr("activity:timelineLib.replying");
    start.edge.kind = "running";
    start.edge.runningSince = Date.parse(start.node.timestamp);
  }
  for (const { node, dispatchId, durationMs, status, reason, delivered } of botResults) {
    const start = botStarts.get(dispatchId);
    if (node.isIssue) {
      const label = status === "timeout" ? tr("activity:timelineLib.replyTimeout")
        : status === "cancelled" ? tr("activity:timelineLib.cancelled")
          : start || delivered || status === "blocked" ? tr("activity:timelineLib.errorStatus")
            : tr("activity:timelineLib.notDelivered");
      node.statusText = reason ? tr("activity:timelineLib.notDeliveredWithReason", { label, reason }) : label;
    }
    if (start) connect(start, node, durationMs);
    else {
      const edge = branch(node, node.avatar!, node.isIssue ? "failed" : "incoming");
      edge.durationLabel = formatTimelineDuration(durationMs) || undefined;
    }
  }

  // Resolve identified reports first. A legacy report can claim only one remaining dispatch.
  const matchedTasks = new Set<DispatchStart>();
  for (const { block, node } of [...reports].sort((a, b) =>
    Number(Boolean(b.block.taskId)) - Number(Boolean(a.block.taskId)) ||
    Date.parse(a.node.timestamp) - Date.parse(b.node.timestamp))) {
    let start = block.taskId ? taskStarts.get(block.taskId) : undefined;
    if (!block.taskId) {
      const candidates = (sessionStarts.get(block.sessionId) ?? []).filter(candidate =>
        !matchedTasks.has(candidate) && Date.parse(candidate.node.timestamp) <= Date.parse(node.timestamp));
      start = candidates.sort((a, b) => Date.parse(b.node.timestamp) - Date.parse(a.node.timestamp))[0];
    }
    if (start && !matchedTasks.has(start)) {
      connect(start, node, block.durationMs);
      start.node.isIssue = node.isIssue;
      matchedTasks.add(start);
    } else {
      const edge = branch(node, node.avatar!, "incoming");
      edge.durationLabel = formatTimelineDuration(block.durationMs) || undefined;
    }
  }

  for (const [sessionId, starts] of sessionStarts) {
    const session = channelMap.get(sessionId)?.session;
    const progress = session?.taskProgress;
    const progressId = progress && "taskId" in progress && typeof progress.taskId === "string" ? progress.taskId : undefined;
    const start = progressId ? taskStarts.get(progressId) :
      starts.length === 1 && !starts[0].taskId ? starts[0] : undefined;
    if (!start || start.node.sessionId !== sessionId || matchedTasks.has(start)) continue;
    const state = progress?.state ?? (session?.busy ? "running" : undefined);
    if (!state) continue;
    const running = state === "running";
    const cancelled = state === "cancelled";
    const issue = cancelled || state === "error" || state === "blocked";
    const tone = running ? "accent" : cancelled ? "warning" : issue ? "error" : "success";
    start.node.tone = start.node.statusTone = start.edge.tone = tone;
    start.node.isIssue = issue;
    start.node.taskState = state;
    start.node.statusText = running
      ? (!taskView && progress?.activity
          ? tr("activity:timelineLib.runningWithActivity", { activity: progress.activity })
          : tr("activity:timelineLib.running"))
      : cancelled ? tr("activity:timelineLib.cancelledStatus")
        : issue ? tr("activity:timelineLib.errorStatus")
          : state === "done" ? tr("activity:timelineLib.doneStatus")
            : tr("activity:timelineLib.dispatched");
    start.edge.kind = running ? "running" : issue ? "failed" : "roundtrip";
    if (start.edge.kind === "roundtrip") start.edge.foldedEnd = true;
    if (running) start.edge.runningSince = Date.parse(progress?.createdAt || start.node.timestamp);
  }

  // 4. Unrepresented child sessions (e.g. manually created / forked subsessions under current primary DM)
  if (!isGroup && activeChannel.session?.primary) {
    const childSessions = channels
      .filter(
        (c) =>
          c.type === "dm" &&
          !c.archived &&
          (!taskView || Boolean(c.session?.taskProgress?.taskId)) &&
          c.session?.parentSessionId === activeChannel.id &&
          (c.session.taskProgress?.taskId
            ? !representedTasks.has(c.session.taskProgress.taskId)
            : !representedChildSessions.has(c.id))
      )
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

    for (const child of childSessions) {
      const rt = child.session?.runtimeType;
      const avatar = runtimeAvatar(rt, child.name);
      const progress = child.session?.taskProgress;
      const isBusy = taskView ? progress?.state === "running" : Boolean(child.session?.busy);
      const timestamp = taskView && progress ? progress.createdAt || progress.updatedAt : child.createdAt;
      const needsInput = isBusy && taskView?.attentionChannels?.has(child.id);
      const failed = progress?.state === "error" || progress?.state === "blocked";
      const cancelled = progress?.state === "cancelled";
      const tone = failed ? "error" : cancelled || needsInput ? "warning" : isBusy ? "accent" : "muted";
      const forkNode: TimelineNode = {
        id: progress?.taskId ? `fork-${progress.taskId}` : `fork-${child.id}`,
        kind: "child_fork",
        isCollab: true,
        isIssue: Boolean(failed || cancelled || needsInput),
        tone,
        dotStyle: "hollow",
        title: taskView ? child.name : tr("activity:timelineLib.taskViewTitle"),
        subtitle: tr("activity:timelineLib.taskViewSubtitle", { name: child.name }),
        summary: taskView ? "" : progress?.activity || tr("activity:timelineLib.standaloneSubsession", { runtime: runtimeDisplayLabel(rt) }),
        statusText: needsInput ? tr("activity:timelineLib.needsInput")
          : isBusy ? tr("activity:timelineLib.subsessionRunning")
            : !taskView ? undefined
              : failed ? tr("activity:timelineLib.errorStatus")
                : progress?.state === "done" ? tr("activity:timelineLib.doneStatus")
                  : tr("activity:timelineLib.cancelledStatus"),
        statusTone: tone,
        timestamp,
        timeLabel: formatTimelineClock(timestamp),
        sessionId: child.id,
        taskId: progress?.taskId,
        taskState: progress?.state,
        avatar: { kind: "user" },
      };

      nodes.push(forkNode);

      edges.push({
        id: `edge-${forkNode.id}`,
        kind: "fork",
        tone,
        lane: 1,
        startNodeId: forkNode.id,
        anchorNodeId: forkNode.id,
        avatar,
        sessionId: child.id,
      });
    }
  }

  if (taskView) {
    for (const { block, node } of findings) {
      const start = block.taskId ? taskStarts.get(block.taskId) : undefined;
      const task = start?.node ?? (block.taskId && (
        reports.find(report => report.block.taskId === block.taskId)?.node ??
        nodes.find(candidate => candidate.kind === "child_fork" && candidate.taskId === block.taskId)
      ));
      if (task) {
        task.finding = node.summary;
        task.findingMessageId = node.messageId;
        task.isIssue = true;
        if (task.taskState === "running") task.statusText = tr("activity:timelineLib.stillRunning");
        folded.add(node.id);
      }
    }
    for (const [sessionId, starts] of sessionStarts) {
      const progress = channelMap.get(sessionId)?.session?.taskProgress;
      const current = progress?.taskId ? taskStarts.get(progress.taskId) : starts.length === 1 ? starts[0] : undefined;
      if (current && !matchedTasks.has(current) && progress?.state === "running" && taskView.attentionChannels?.has(sessionId)) {
        current.node.statusText = tr("activity:timelineLib.needsInput");
        current.node.statusTone = "warning";
        current.node.isIssue = true;
      }
    }
    for (const item of taskView.items ?? []) {
      if (item.channelId !== activeChannel.id) continue;
      const labels = {
        in_progress: tr("activity:timelineLib.stepInProgress"),
        waiting: tr("activity:timelineLib.stepWaitingExternal"),
        needs_you: tr("activity:timelineLib.stepNeedsYou"),
        done: tr("activity:timelineLib.stepDone"),
        cancelled: tr("activity:timelineLib.stepCancelled"),
      };
      const tone = item.status === "needs_you" ? "warning" : item.status === "done" ? "success" : "neutral";
      pushNode({ id: "work-" + item.id, kind: "local_task", isCollab: false, isIssue: item.status === "needs_you",
        title: item.title, summary: item.waitingNote || item.closeReason || item.description, statusText: labels[item.status],
        tone, statusTone: tone, dotStyle: "solid", timestamp: item.createdAt, timeLabel: formatTimelineClock(item.createdAt) });
    }
    for (const msg of history) {
      if (msg.senderType !== "bot") continue;
      const steps = extractMessagePlanSteps(msg);
      for (const [i, step] of steps.entries()) {
        const status = normalizePlanStepStatus(step.status);
        const done = status === "done";
        const skipped = status === "skipped";
        const failed = status === "failed";
        const interrupted = !done && !skipped && !failed && (msg.status === "cancelled" || msg.status === "error");
        const active = status === "in_progress" && msg.status === "streaming";
        const unfinished = status === "in_progress" && msg.status === "done";
        const tone = failed || interrupted ? "warning" : done ? "success" : active ? "accent" : "muted";
        pushNode({ id: "plan-" + msg.id + "-" + i, kind: "local_task", isCollab: false, isIssue: failed || interrupted,
          title: step.title, summary: "", statusText: failed ? tr("activity:timelineLib.errorStatus")
            : interrupted ? tr("activity:timelineLib.cancelledStatus")
              : done ? tr("activity:timelineLib.stepDone")
                : skipped ? tr("activity:timelineLib.stepSkipped")
                  : active ? tr("activity:timelineLib.stepInProgress")
                    : unfinished ? tr("activity:timelineLib.roundEndedUnfinished")
                      : tr("activity:timelineLib.stepPending"),
          tone, statusTone: tone, dotStyle: "solid", messageId: msg.id, timestamp: msg.createdAt, timeLabel: formatTimelineClock(msg.createdAt) });
      }
    }
  }
  // Chronological order, with original block order and dispatch-before-result taking precedence.
  const byNodeId = new Map(nodes.map(node => [node.id, node]));
  const placed = new Set<string>();
  const orderedNodes: TimelineNode[] = [];
  for (const node of nodes.sort((a, b) => (Date.parse(a.timestamp) || 0) - (Date.parse(b.timestamp) || 0))) {
    // Iterative traversal also handles long tool turns without consuming the call stack.
    const stack = [{ node, emit: false }];
    while (stack.length) {
      const current = stack.pop()!;
      if (current.emit) { orderedNodes.push(current.node); continue; }
      if (placed.has(current.node.id)) continue;
      placed.add(current.node.id);
      stack.push({ node: current.node, emit: true });
      const prior = predecessors.get(current.node.id) ?? [];
      for (let i = prior.length - 1; i >= 0; i--) {
        const predecessor = byNodeId.get(prior[i]);
        if (predecessor && !placed.has(predecessor.id)) stack.push({ node: predecessor, emit: false });
      }
    }
  }

  const rows = orderedNodes.filter(node => !folded.has(node.id));
  const counts = {
    all: rows.length,
    collab: rows.filter((n) => n.isCollab).length,
    issues: rows.filter((n) => n.isIssue).length,
  };

  // Apply filter
  const visibleNodes =
    filter === "collab"
      ? rows.filter((n) => n.isCollab)
      : filter === "issues"
        ? rows.filter((n) => n.isIssue)
        : rows;

  if (taskView) {
    const batches = new Map<string, TimelineNode[]>();
    for (const node of rows) {
      if (node.kind !== "subsession_dispatch" || !node.messageId) continue;
      const batch = batches.get(node.messageId) ?? [];
      batch.push(node);
      batches.set(node.messageId, batch);
    }
    const visible = new Set(visibleNodes);
    for (const [messageId, batch] of batches) {
      const first = batch.find(node => visible.has(node));
      if (!first) continue;
      const parentId = index.byId.get(messageId)?.parentMessageId;
      const request = parentId ? index.byId.get(parentId) : undefined;
      const title = request?.senderType === "user" ? summarizeText(request.content, 40) : "";
      const finished = batch.filter(node => node.taskState && node.taskState !== "running").length;
      first.batchLabel = tr("activity:timelineLib.batchLabel", {
        title: title || tr("activity:timelineLib.defaultBatchTitle"),
        finished,
        total: batch.length,
      });
    }
  }

  const nodeIndex = new Map<string, number>();
  visibleNodes.forEach((n, idx) => nodeIndex.set(n.id, idx));

  const visibleEdges: TimelineEdge[] = [];
  for (const edge of edges) {
    if (edge.kind === "roundtrip") {
      const hasStart = Boolean(edge.startNodeId && nodeIndex.has(edge.startNodeId));
      const hasEnd = Boolean(edge.endNodeId && nodeIndex.has(edge.endNodeId));
      if (hasStart && hasEnd) {
        visibleEdges.push({ ...edge });
      } else if (hasStart && edge.startNodeId) {
        // A folded reply/report still finished and came back: keep the roundtrip
        // and let the renderer close the loop onto the spine beside this row.
        const foldedEnd = Boolean(edge.foldedEnd || (edge.endNodeId && folded.has(edge.endNodeId)));
        visibleEdges.push(foldedEnd
          ? {
              ...edge,
              foldedEnd: true,
              endNodeId: undefined,
              anchorNodeId: edge.startNodeId,
            }
          : {
              ...edge,
              kind: "outgoing",
              foldedEnd: false,
              endNodeId: undefined,
              anchorNodeId: edge.startNodeId,
            });
      } else if (hasEnd && edge.endNodeId) {
        visibleEdges.push({
          ...edge,
          kind: "incoming",
          startNodeId: undefined,
          anchorNodeId: edge.endNodeId,
        });
      }
      continue;
    }
    if (nodeIndex.has(edge.anchorNodeId)) {
      visibleEdges.push({ ...edge });
    }
  }

  // Greedy interval lane allocator (lanes 1..3; 0 is main spine)
  const MAX_LANES = 3;

  const edgeSpan = (e: TimelineEdge): [number, number] => {
    const startIdx =
      e.startNodeId && nodeIndex.has(e.startNodeId)
        ? nodeIndex.get(e.startNodeId)!
        : nodeIndex.get(e.anchorNodeId) ?? 0;
    const endIdx =
      e.endNodeId && nodeIndex.has(e.endNodeId)
        ? nodeIndex.get(e.endNodeId)!
        : e.kind === "running"
          ? Math.max(startIdx, visibleNodes.length - 1)
          : startIdx;
    return startIdx <= endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
  };

  // Allocate longer roundtrips first so they get clean lanes without jitter
  const ordered = visibleEdges
    .map((edge, idx) => {
      const [s, e] = edgeSpan(edge);
      return { edge, idx, s, e, len: e - s };
    })
    .sort((a, b) => a.s - b.s || b.len - a.len || a.idx - b.idx);

  let maxLaneUsed = 0;
  // Since starts are sorted, only the furthest occupied end matters. Keep edges
  // starting here separate so a dot can still share a roundtrip's endpoint.
  const lanes = Array.from({ length: MAX_LANES }, () => ({ earlierEnd: -1, currentEnd: -1, point: -1 }));
  let previousStart = -1;
  for (const item of ordered) {
    if (item.s !== previousStart) {
      for (const lane of lanes) {
        lane.earlierEnd = Math.max(lane.earlierEnd, lane.currentEnd);
        lane.currentEnd = -1;
      }
      previousStart = item.s;
    }
    const point = item.s === item.e;
    const free = lanes.findIndex(lane =>
      lane.earlierEnd <= item.s && (point ? lane.point !== item.s : lane.currentEnd <= item.s));
    const laneIndex = free < 0 ? MAX_LANES - 1 : free;
    const lane = lanes[laneIndex];
    if (point) lane.point = item.s;
    else lane.currentEnd = Math.max(lane.currentEnd, item.e);
    item.edge.lane = laneIndex + 1;
    maxLaneUsed = Math.max(maxLaneUsed, item.edge.lane);
  }

  return {
    nodes: visibleNodes,
    edges: visibleEdges,
    laneCount: maxLaneUsed,
    counts,
  };
}
