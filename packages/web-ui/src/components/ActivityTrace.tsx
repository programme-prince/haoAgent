import React, { useMemo, useState } from "react";
import type {
  ChannelRecord,
  MessageRecord,
  MessageStatus,
  MessageTimelineBlock,
  RuntimeType,
  SubsessionTimelineBlock,
  ToolCallSnapshot,
} from "@haoagent/shared";
import type { WsConnectionState } from "../api.js";
import { IconCheck, IconChevronDown, IconChevronRight, IconClose } from "../icons.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { SubsessionCard } from "./SubsessionCard.js";

interface FormattedToolStep {
  verb: string;
  target: string;
  fullTarget?: string;
  category: "read" | "write" | "cmd" | "search" | "memory" | "collab" | "other";
}

interface ResolvedToolStep {
  tc: ToolCallSnapshot;
  info: FormattedToolStep;
  effectiveStatus: ToolCallSnapshot["status"];
}

type TimelineItem =
  | { kind: "thought"; key: string; text: string }
  | { kind: "text"; key: string; text: string }
  | { kind: "tool"; key: string; step: ResolvedToolStep }
  | { kind: "subsession"; key: string; block: SubsessionTimelineBlock };

function extractLegacySubsessionBlock(tc: ToolCallSnapshot): SubsessionTimelineBlock | null {
  const shortName = (tc.toolName || "").replace(/^mcp__[^_]+__/, "").replace(/^mcp__.*__/, "").toLowerCase();
  if (shortName !== "dispatch_subsession") return null;
  const preview = tc.resultPreview || "";
  let sessionId = "";
  let title = pickStr(tc.args ?? {}, ["title"]);
  let runtimeType: RuntimeType | undefined;
  let taskId: string | undefined;

  try {
    const parsed = JSON.parse(preview) as Record<string, unknown>;
    if (typeof parsed.session_id === "string") sessionId = parsed.session_id;
    if (typeof parsed.title === "string" && parsed.title.trim()) title = parsed.title.trim();
    if (parsed.runtime_type === "codex-app" || parsed.runtime_type === "claude-sdk") {
      runtimeType = parsed.runtime_type;
    }
    if (typeof parsed.task_id === "string") taskId = parsed.task_id;
  } catch {
    const idMatch = preview.match(/\b(ch_dm_[A-Za-z0-9_]+)\b/);
    if (idMatch) sessionId = idMatch[1];
  }

  if (!sessionId) return null;
  const rawRt = pickStr(tc.args ?? {}, ["runtime_type", "runtimeType"]);
  if (!runtimeType && (rawRt === "codex-app" || rawRt === "claude-sdk")) {
    runtimeType = rawRt;
  }
  const taskSnippet = pickStr(tc.args ?? {}, ["task"]).replace(/\s+/g, " ");
  return {
    type: "subsession",
    kind: pickStr(tc.args ?? {}, ["session_id", "sessionId"]) ? "reused" : "dispatched",
    sessionId,
    taskId,
    title: title || "分会话任务",
    runtimeType,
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

function formatToolStep(tc: ToolCallSnapshot): FormattedToolStep {
  const rawName = (tc.toolName || "tool").trim();
  const shortName = rawName.replace(/^mcp__[^_]+__/, "").replace(/^mcp__.*__/, "");
  const lower = shortName.toLowerCase();
  const args = tc.args ?? {};
  const itemType = typeof args.type === "string" ? args.type.toLowerCase() : "";

  if (lower === "read" || lower === "read_file" || lower === "view_file") {
    const p = pickStr(args, ["file_path", "path", "target_file"]);
    return { verb: "读取", target: p ? basenameOf(p) : "文件", fullTarget: p || undefined, category: "read" };
  }

  if (lower === "edit" || lower === "multiedit" || lower === "edit_file" || lower === "replace_file_content") {
    const p = pickStr(args, ["file_path", "path", "target_file"]);
    return { verb: "编辑", target: p ? basenameOf(p) : "文件", fullTarget: p || undefined, category: "write" };
  }
  if (lower === "write" || lower === "write_file" || lower === "filechange" || itemType === "filechange") {
    const p = pickStr(args, ["file_path", "path", "target_file"]);
    return { verb: "写入", target: p ? basenameOf(p) : "文件", fullTarget: p || undefined, category: "write" };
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
      target: preview ? (preview.length > 96 ? `${preview.slice(0, 96)}…` : preview) : "终端命令",
      fullTarget: cmd || undefined,
      category: "cmd",
    };
  }

  if (lower === "ls" || lower === "list_dir" || lower === "listdir") {
    const p = pickStr(args, ["path", "dir", "directory"]);
    return { verb: "查看目录", target: p ? basenameOf(p) : ".", fullTarget: p || undefined, category: "read" };
  }
  if (lower === "grep" || lower === "glob" || lower === "search" || lower === "find_by_name") {
    const pat = pickStr(args, ["pattern", "query", "regex"]);
    const p = pickStr(args, ["path", "dir"]);
    const label = pat ? `"${pat.slice(0, 36)}"${p ? ` · ${basenameOf(p)}` : ""}` : p ? basenameOf(p) : "代码库";
    return { verb: "搜索", target: label, fullTarget: pat || p || undefined, category: "search" };
  }

  if (lower === "websearch" || lower === "search_web") {
    const q = pickStr(args, ["query", "q"]);
    return { verb: "检索网页", target: q ? q.slice(0, 48) : "网络信息", fullTarget: q || undefined, category: "search" };
  }
  if (lower === "webfetch" || lower === "fetch") {
    const u = pickStr(args, ["url"]);
    return { verb: "抓取网页", target: u ? u.slice(0, 52) : "URL", fullTarget: u || undefined, category: "read" };
  }

  const hubMap: Record<string, { verb: string; keys: string[]; cat: FormattedToolStep["category"] }> = {
    search_memory: { verb: "检索记忆", keys: ["query"], cat: "memory" },
    save_memory: { verb: "保存记忆", keys: ["content"], cat: "memory" },
    forget_memory: { verb: "遗忘记忆", keys: ["query", "id"], cat: "memory" },
    list_bots: { verb: "查看协作 Bot", keys: [], cat: "collab" },
    send_to_bot: { verb: "委派给", keys: ["target_bot_id", "message"], cat: "collab" },
    dispatch_subsession: { verb: "派发分会话", keys: ["title", "runtime_type"], cat: "collab" },
    wait_subsessions: { verb: "回收分会话结果", keys: [], cat: "collab" },
    list_subsessions: { verb: "查看分会话列表", keys: [], cat: "read" },
    post_to_channel: { verb: "发布频道消息", keys: ["content"], cat: "collab" },
    get_channel_context: { verb: "读取频道上下文", keys: [], cat: "read" },
    list_channels: { verb: "查看活跃频道", keys: [], cat: "read" },
    read_channel_messages: { verb: "读取其他频道", keys: ["channel_id"], cat: "read" },
    create_item: { verb: "创建工作项", keys: ["title"], cat: "collab" },
    update_item: { verb: "更新工作项", keys: ["status", "item_id"], cat: "collab" },
    get_item: { verb: "查看工作项", keys: ["item_id"], cat: "read" },
    list_items: { verb: "列出工作项", keys: [], cat: "read" },
    close_item: { verb: "关闭工作项", keys: ["item_id"], cat: "collab" },
    propose_action: { verb: "发起确认卡片", keys: ["title", "kind"], cat: "collab" },
    send_artifact: { verb: "交付文件", keys: ["filename", "path"], cat: "write" },
    create_automation: { verb: "创建自动化", keys: ["name"], cat: "collab" },
    list_automations: { verb: "查看自动化列表", keys: [], cat: "read" },
  };
  const hub = hubMap[lower];
  if (hub) {
    const val = pickStr(args, hub.keys);
    return {
      verb: hub.verb,
      target: val ? (val.length > 44 ? `${val.slice(0, 44)}…` : val) : "",
      fullTarget: val || undefined,
      category: hub.cat,
    };
  }

  const firstVal = Object.values(args).find((v) => typeof v === "string" && v.trim()) as string | undefined;
  if (shortName.length > 36 && /\s/.test(shortName)) {
    const compact = shortName.replace(/\s+/g, " ");
    return {
      verb: "执行操作",
      target: compact.length > 96 ? `${compact.slice(0, 96)}…` : compact,
      fullTarget: shortName,
      category: "other",
    };
  }
  return {
    verb: shortName.length > 36 ? `${shortName.slice(0, 36)}…` : shortName,
    target: firstVal ? (firstVal.length > 64 ? `${firstVal.slice(0, 64)}…` : firstVal) : "",
    fullTarget: firstVal || (shortName.length > 36 ? shortName : undefined),
    category: "other",
  };
}

function buildCompactSummary(hasThought: boolean, steps: ResolvedToolStep[]): string {
  if (steps.length === 0) {
    return "已查看思考过程";
  }

  const counts = { read: 0, write: 0, cmd: 0, search: 0, other: 0 };
  for (const s of steps) {
    if (s.info.category === "read") counts.read++;
    else if (s.info.category === "write") counts.write++;
    else if (s.info.category === "cmd") counts.cmd++;
    else if (s.info.category === "search") counts.search++;
    else counts.other++;
  }

  const parts: string[] = [];
  if (counts.read > 0) parts.push(`读取 ${counts.read} 个文件`);
  if (counts.write > 0) parts.push(`修改 ${counts.write} 处文件`);
  if (counts.cmd > 0) parts.push(`运行 ${counts.cmd} 条命令`);
  if (counts.search > 0) parts.push(`检索 ${counts.search} 次`);
  if (counts.other > 0 && parts.length === 0) parts.push(`调用 ${counts.other} 个工具`);

  const prefix = hasThought ? "已思考 · " : "";
  const detail = parts.length > 0 ? `（${parts.join("、")}）` : "";
  return `${prefix}执行了 ${steps.length} 步操作${detail}`;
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
  hasAttachments?: boolean;
  mentionTokens: string[];
  channelMap?: Map<string, ChannelRecord>;
  onJumpToSession?: (sessionId: string) => void;
  connectionState?: WsConnectionState;
  onReconnectNow?: () => void;
  onRefreshProgress?: () => void;
  onCopyPartial?: () => void;
}) {
  const isStreaming = props.status === "streaming";
  const [manualOpen, setManualOpen] = useState<boolean | undefined>(undefined);
  const [expandedCallIds, setExpandedCallIds] = useState<Record<string, boolean>>({});
  const [thoughtOpenOverrides, setThoughtOpenOverrides] = useState<Record<string, boolean>>({});
  const [showConnDetail, setShowConnDetail] = useState(false);

  const steps = useMemo<ResolvedToolStep[]>(() => {
    return props.toolCalls.map((tc) => {
      const effectiveStatus: ToolCallSnapshot["status"] =
        !isStreaming && (tc.status === "running" || tc.status === "pending")
          ? props.status === "error" || props.status === "cancelled"
            ? "error"
            : "completed"
          : tc.status;
      return {
        tc,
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
        if (block.type === "thought") {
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

  const toggleCallDetail = (callId: string) => {
    setExpandedCallIds((prev) => ({ ...prev, [callId]: !prev[callId] }));
  };

  const toggleThoughtItem = (key: string, currentOpen: boolean) => {
    setThoughtOpenOverrides((prev) => ({ ...prev, [key]: !currentOpen }));
  };

  const renderToolItem = (step: ResolvedToolStep, key: string) => {
    const { tc, info, effectiveStatus } = step;
    const isStepOpen = Boolean(expandedCallIds[tc.callId]);
    const hasArgs = tc.args && Object.keys(tc.args).length > 0;
    const hasFullCommand = info.category === "cmd" && Boolean(info.fullTarget);
    const hasDetails = hasArgs || Boolean(tc.resultPreview) || hasFullCommand;
    return (
      <div key={key} className={`activity-step ${effectiveStatus}`}>
        <button
          type="button"
          className={`activity-step-row ${hasDetails ? "clickable" : ""}`}
          onClick={() => hasDetails && toggleCallDetail(tc.callId)}
          title={info.fullTarget || tc.toolName}
        >
          <span className={`activity-step-icon ${effectiveStatus}`}>
            {effectiveStatus === "completed" ? (
              <IconCheck size={11} />
            ) : effectiveStatus === "error" ? (
              <IconClose size={10} />
            ) : (
              <span className="activity-spinner" />
            )}
          </span>
          <span className="activity-step-verb">{info.verb}</span>
          {info.target && <code className="activity-step-target">{info.target}</code>}
          {hasDetails && (
            <span className="activity-step-expand">{isStepOpen ? "收起" : "详情"}</span>
          )}
        </button>

        {isStepOpen && hasDetails && (
          <div className="activity-step-detail">
            {hasFullCommand && (
              <div className="activity-detail-block">
                <div className="activity-detail-label">完整命令</div>
                <pre className="activity-detail-pre">{info.fullTarget}</pre>
              </div>
            )}
            {hasArgs && (
              <div className="activity-detail-block">
                <div className="activity-detail-label">
                  参数 ({info.category === "cmd" ? "commandExecution" : tc.toolName})
                </div>
                <pre className="activity-detail-pre">{JSON.stringify(tc.args, null, 2)}</pre>
              </div>
            )}
            {tc.resultPreview && (
              <div className="activity-detail-block">
                <div className="activity-detail-label">返回预览</div>
                <pre className="activity-detail-pre">{tc.resultPreview}</pre>
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  // While streaming: render each thought, tool call, and intermediate LLM text step-by-step in exact order
  if (isStreaming) {
    const connPhase = props.connectionState?.phase;
    const isReconnecting = connPhase === "reconnecting";
    const isDisconnected = connPhase === "disconnected";
    const hasPartialContent = Boolean(props.content.trim() || props.thought.trim());

    const renderConnectionNotice = () => {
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
      return null;
    };

    if (items.length === 0) {
      if (isReconnecting || isDisconnected) {
        return <div className="msg-timeline-live">{renderConnectionNotice()}</div>;
      }
      return (
        <div className="msg-bot-text">
          <span className="streaming-dots">思考中...</span>
        </div>
      );
    }
    return (
      <div className="msg-timeline-live">
        {items.map((item, idx) => {
          const isLast = idx === items.length - 1;
          if (item.kind === "thought") {
            const isOpen = thoughtOpenOverrides[item.key] ?? isLast;
            return (
              <div
                key={item.key}
                className={`timeline-thought-step ${isLast && !isDisconnected ? "live" : ""} ${isOpen ? "open" : "collapsed"}`}
              >
                <button
                  type="button"
                  className="timeline-thought-toggle"
                  onClick={() => toggleThoughtItem(item.key, isOpen)}
                >
                  <span className="activity-chevron">
                    {isOpen ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />}
                  </span>
                  {isLast && !isDisconnected && <span className="activity-live-dot" />}
                  <span>{isLast && !isDisconnected ? "正在思考" : "已思考"}</span>
                </button>
                {isOpen && <div className="activity-thought-text">{item.text}</div>}
              </div>
            );
          }
          if (item.kind === "tool") {
            return renderToolItem(item.step, item.key);
          }
          if (item.kind === "subsession") {
            return (
              <SubsessionCard
                key={item.key}
                block={item.block}
                targetChannel={props.channelMap?.get(item.block.sessionId)}
                mentionTokens={props.mentionTokens}
                onJumpToSession={props.onJumpToSession}
              />
            );
          }
          return (
            <div key={item.key} className="msg-bot-text timeline-text-step">
              <MarkdownContent content={item.text} mentionTokens={props.mentionTokens} />
            </div>
          );
        })}
        {renderConnectionNotice()}
      </div>
    );
  }

  // After turn completes: split into collapsible process steps + always-visible subsession cards & final reply.
  // Subsession cards are explicitly excluded from the collapsible trace so they are never hidden inside thinking steps.
  let lastProcessIdx = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].kind === "thought" || items[i].kind === "tool") {
      lastProcessIdx = i;
      break;
    }
  }
  const rawProcessItems = lastProcessIdx >= 0 ? items.slice(0, lastProcessIdx + 1) : [];
  const processItems = rawProcessItems.filter((item) => item.kind !== "subsession");
  const pinnedSubsessions = rawProcessItems.filter(
    (item): item is { kind: "subsession"; key: string; block: SubsessionTimelineBlock } =>
      item.kind === "subsession"
  );
  const finalItems = lastProcessIdx >= 0 ? items.slice(lastProcessIdx + 1) : items;

  const hasProcessThought = processItems.some((i) => i.kind === "thought");
  const processSteps = processItems
    .filter((i): i is { kind: "tool"; key: string; step: ResolvedToolStep } => i.kind === "tool")
    .map((i) => i.step);
  const hasIntermediateText = processItems.some((i) => i.kind === "text");
  const defaultOpen = finalItems.length === 0 && pinnedSubsessions.length === 0 && hasIntermediateText;
  const open = manualOpen !== undefined ? manualOpen : defaultOpen;
  const summaryText = buildCompactSummary(hasProcessThought, processSteps);
  const hasResult = finalItems.length > 0 || pinnedSubsessions.length > 0 || props.hasAttachments;
  const outcome = props.status === "error" ? { tone: "err", label: "执行失败" }
    : props.status === "cancelled" ? { tone: "warn", label: "已中断" }
    : props.status === "done" && !hasResult ? { tone: "warn", label: "未生成回复" }
    : null;

  return (
    <>
      {processItems.length > 0 && (
        <div className={`activity-trace ${open ? "open" : ""}`}>
          <button
            type="button"
            className="activity-summary-btn"
            aria-expanded={open}
            onClick={() => setManualOpen(!open)}
          >
            <span className="activity-chevron">
              {open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
            </span>
            <span className={`activity-status-dot ${outcome?.tone ?? "ok"}`} aria-hidden="true" />
            <span className="activity-summary-text">{summaryText}</span>
            {outcome && <span className={`activity-summary-outcome ${outcome.tone}`}>{outcome.label}</span>}
          </button>

          {open && (
            <div className="activity-body">
              <div className="activity-timeline">
                {processItems.map((item) => {
                  if (item.kind === "thought") {
                    return (
                      <div key={item.key} className="activity-thought">
                        <div className="activity-thought-text">{item.text}</div>
                      </div>
                    );
                  }
                  if (item.kind === "tool") {
                    return renderToolItem(item.step, item.key);
                  }
                  return (
                    <div key={item.key} className="activity-intermediate-text msg-bot-text">
                      <MarkdownContent content={item.text} mentionTokens={props.mentionTokens} />
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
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

      {finalItems.length > 0 && (
        <div className="msg-bot-text">
          {finalItems.map((item) => {
            if (item.kind === "text") {
              return (
                <MarkdownContent
                  key={item.key}
                  content={item.text}
                  mentionTokens={props.mentionTokens}
                />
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
            return null;
          })}
        </div>
      )}
    </>
  );
}
