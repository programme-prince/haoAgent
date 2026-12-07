import React, { useMemo, useState } from "react";
import type { MessageStatus, ToolCallSnapshot } from "@haoagent/shared";
import { IconCheck, IconChevronDown, IconChevronRight, IconClose } from "../icons.js";

interface FormattedToolStep {
  verb: string;
  target: string;
  fullTarget?: string;
  category: "read" | "write" | "cmd" | "search" | "memory" | "collab" | "other";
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

  // 文件读取
  if (lower === "read" || lower === "read_file" || lower === "view_file") {
    const p = pickStr(args, ["file_path", "path", "target_file"]);
    return { verb: "读取", target: p ? basenameOf(p) : "文件", fullTarget: p || undefined, category: "read" };
  }

  // 文件编辑 / 写入
  if (lower === "edit" || lower === "multiedit" || lower === "edit_file" || lower === "replace_file_content") {
    const p = pickStr(args, ["file_path", "path", "target_file"]);
    return { verb: "编辑", target: p ? basenameOf(p) : "文件", fullTarget: p || undefined, category: "write" };
  }
  if (lower === "write" || lower === "write_file" || lower === "filechange" || itemType === "filechange") {
    const p = pickStr(args, ["file_path", "path", "target_file"]);
    return { verb: "写入", target: p ? basenameOf(p) : "文件", fullTarget: p || undefined, category: "write" };
  }

  // 终端命令（兼容 Codex 将完整命令写入 toolName 的历史记录）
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

  // 目录 / 搜索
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

  // 网页检索
  if (lower === "websearch" || lower === "search_web") {
    const q = pickStr(args, ["query", "q"]);
    return { verb: "检索网页", target: q ? q.slice(0, 48) : "网络信息", fullTarget: q || undefined, category: "search" };
  }
  if (lower === "webfetch" || lower === "fetch") {
    const u = pickStr(args, ["url"]);
    return { verb: "抓取网页", target: u ? u.slice(0, 52) : "URL", fullTarget: u || undefined, category: "read" };
  }

  // haoAgent Hub MCP 工具语义化
  const hubMap: Record<string, { verb: string; keys: string[]; cat: FormattedToolStep["category"] }> = {
    search_memory: { verb: "检索记忆", keys: ["query"], cat: "memory" },
    save_memory: { verb: "保存记忆", keys: ["content"], cat: "memory" },
    forget_memory: { verb: "遗忘记忆", keys: ["query", "id"], cat: "memory" },
    list_bots: { verb: "查看协作 Bot", keys: [], cat: "collab" },
    send_to_bot: { verb: "委派给", keys: ["target_bot_id", "message"], cat: "collab" },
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

  // 通用兜底：提取第一个有意义的字符串参数，避免超长 toolName 撑破布局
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

function buildCompactSummary(
  hasThought: boolean,
  steps: Array<{ tc: ToolCallSnapshot; info: FormattedToolStep; effectiveStatus: ToolCallSnapshot["status"] }>,
  isStreaming: boolean,
  hasContent: boolean
): string {
  const activeStep = [...steps].reverse().find((s) => s.effectiveStatus === "running" || s.effectiveStatus === "pending");

  if (isStreaming && !hasContent) {
    if (activeStep) {
      return `正在${activeStep.info.verb}${activeStep.info.target ? ` ${activeStep.info.target}` : ""}…`;
    }
    if (hasThought) return "正在思考…";
    if (steps.length > 0) return `正在执行第 ${steps.length} 步操作…`;
  }

  if (steps.length === 0) {
    return isStreaming ? "正在思考…" : "已查看思考过程";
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

export function ActivityTrace(props: {
  messageId: string;
  status: MessageStatus;
  thought: string;
  toolCalls: ToolCallSnapshot[];
  hasContent: boolean;
}) {
  const hasThought = Boolean(props.thought && props.thought.trim());
  const isStreaming = props.status === "streaming";
  const isLiveWorking = isStreaming && !props.hasContent;

  const [manualOpen, setManualOpen] = useState<boolean | undefined>(undefined);
  const [expandedCallIds, setExpandedCallIds] = useState<Record<string, boolean>>({});

  const steps = useMemo(() => {
    return props.toolCalls.map((tc) => {
      // 如果整条消息已经结束，自动把历史遗留的 running/pending 收口展示，不再误导用户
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

  type TimelineEntry =
    | { kind: "thought"; key: string; text: string; showLabel?: boolean }
    | { kind: "tool"; key: string; step: (typeof steps)[number] };

  const timeline = useMemo<TimelineEntry[]>(() => {
    const rawThought = props.thought || "";
    const entries: TimelineEntry[] = [];

    if (steps.length === 0) {
      if (rawThought.trim()) {
        entries.push({ kind: "thought", key: "th-only", text: rawThought.trim(), showLabel: true });
      }
      return entries;
    }

    const hasOffsets = steps.some((s) => typeof s.tc.thoughtOffset === "number");
    if (!hasOffsets) {
      if (rawThought.trim()) {
        entries.push({ kind: "thought", key: "th-legacy", text: rawThought.trim(), showLabel: true });
      }
      for (const step of steps) {
        entries.push({ kind: "tool", key: step.tc.callId, step });
      }
      return entries;
    }

    let cursor = 0;
    steps.forEach((step, idx) => {
      const rawOffset = step.tc.thoughtOffset;
      const offset =
        typeof rawOffset === "number"
          ? Math.max(cursor, Math.min(rawOffset, rawThought.length))
          : cursor;
      const seg = rawThought.slice(cursor, offset).trim();
      if (seg) {
        entries.push({ kind: "thought", key: `th-${idx}`, text: seg });
      }
      entries.push({ kind: "tool", key: step.tc.callId, step });
      cursor = offset;
    });

    const tail = rawThought.slice(cursor).trim();
    if (tail) {
      entries.push({ kind: "thought", key: "th-tail", text: tail });
    }

    return entries;
  }, [props.thought, steps]);

  if (!hasThought && steps.length === 0) return null;

  const open = manualOpen !== undefined ? manualOpen : isLiveWorking;
  const summaryText = buildCompactSummary(hasThought, steps, isStreaming, props.hasContent);
  const hasAnyError = steps.some((s) => s.effectiveStatus === "error");

  const toggleCallDetail = (callId: string) => {
    setExpandedCallIds((prev) => ({ ...prev, [callId]: !prev[callId] }));
  };

  return (
    <div className={`activity-trace ${open ? "open" : ""}`}>
      <button
        type="button"
        className="activity-summary-btn"
        onClick={() => setManualOpen(!open)}
      >
        <span className="activity-chevron">
          {open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
        </span>
        {isLiveWorking ? (
          <span className="activity-live-dot" />
        ) : hasAnyError ? (
          <span className="activity-status-dot err" />
        ) : (
          <span className="activity-status-dot ok" />
        )}
        <span className="activity-summary-text">{summaryText}</span>
      </button>

      {open && (
        <div className="activity-body">
          <div className="activity-timeline">
            {timeline.map((entry) => {
              if (entry.kind === "thought") {
                return (
                  <div key={entry.key} className="activity-thought">
                    {entry.showLabel && <div className="activity-section-label">思考过程</div>}
                    <div className="activity-thought-text">{entry.text}</div>
                  </div>
                );
              }
              const { tc, info, effectiveStatus } = entry.step;
              const isStepOpen = Boolean(expandedCallIds[tc.callId]);
              const hasArgs = tc.args && Object.keys(tc.args).length > 0;
              const hasFullCommand = info.category === "cmd" && Boolean(info.fullTarget);
              const hasDetails = hasArgs || Boolean(tc.resultPreview) || hasFullCommand;
              return (
                <div key={entry.key} className={`activity-step ${effectiveStatus}`}>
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
                      <span className="activity-step-expand">
                        {isStepOpen ? "收起" : "详情"}
                      </span>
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
                          <pre className="activity-detail-pre">
                            {JSON.stringify(tc.args, null, 2)}
                          </pre>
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
            })}
          </div>
        </div>
      )}
    </div>
  );
}
