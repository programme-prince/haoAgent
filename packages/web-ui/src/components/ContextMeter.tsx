import React, { useEffect, useMemo, useState } from "react";
import { api } from "../api.js";
import type { ClaudeContextUsage, MessageRecord } from "@haoagent/shared";

function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.ceil(cjk * 1.45 + other * 0.28);
}

function getContextLimit(modelId?: string, runtimeType?: string): number {
  const key = `${modelId || ""} ${runtimeType || ""}`.toLowerCase();
  if (key.includes("gemini")) return 1_000_000;
  if (key.includes("gpt-5") || key.includes("gpt-6")) return 400_000;
  if (key.includes("codex") || key.includes("o3") || key.includes("o4")) return 272_000;
  if (key.includes("claude") || key.includes("opus") || key.includes("sonnet") || key.includes("haiku")) {
    return 200_000;
  }
  return 200_000;
}

function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(n);
}

interface MeterProps {
  messages: MessageRecord[];
  modelId?: string;
  runtimeType?: string;
  channelId: string;
  busy: boolean;
}

export function ContextMeter(props: MeterProps) {
  return props.runtimeType === "claude-sdk" ? <ClaudeMeter {...props} /> : <EstimatedMeter {...props} />;
}

function ClaudeMeter({ channelId, busy, messages }: MeterProps) {
  const [usage, setUsage] = useState<ClaudeContextUsage | null>(null);
  const lastNotice = messages.reduce((id, m) => m.senderType === "system" ? m.id : id, "");
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const result = await api.getClaudeContext(channelId);
        if (current) setUsage(result.usage);
      } catch {
        if (current) setUsage(null);
      } finally {
        if (current && busy) timer = setTimeout(refresh, 2500);
      }
    };
    void refresh();
    return () => { current = false; clearTimeout(timer); };
  }, [channelId, busy, lastNotice]);

  const tokens = usage?.tokens;
  const limit = usage?.window;
  const ratio = tokens != null && limit ? tokens / limit : null;
  return <MeterView ratio={ratio} label={ratio != null ? `${Math.round(ratio * 100)}%` : tokens != null ? formatTokenCount(tokens) : "—"}
    title="Claude 会话上下文">
    <div className="ctx-tip-row"><span>最近占用</span><span className="mono">{tokens != null ? `${tokens.toLocaleString()} tokens` : "等待运行时用量"}</span></div>
    {limit != null && <div className="ctx-tip-row"><span>模型标记窗口</span><span>{formatTokenCount(limit)}</span></div>}
    <div className="ctx-tip-row"><span>消息 / 工具调用</span><span>{messages.length} 条 · {messages.reduce((sum, m) => sum + (m.toolCalls?.length ?? 0), 0)} 次</span></div>
    {usage?.lastCompaction && <div className="ctx-tip-row"><span>{usage.lastCompaction.automatic ? "上次自动压缩后" : "上次压缩后"}</span><span>{usage.lastCompaction.tokens != null ? `${usage.lastCompaction.tokens.toLocaleString()} tokens` : "未报告"}</span></div>}
  </MeterView>;
}

function EstimatedMeter(props: MeterProps) {
  const stats = useMemo(() => {
    let msgTokens = 0;
    let toolCount = 0;
    let attachmentCount = 0;
    for (const m of props.messages) {
      msgTokens += estimateTextTokens(m.content);
      if (m.thought) msgTokens += estimateTextTokens(m.thought);
      if (m.toolCalls && m.toolCalls.length > 0) {
        toolCount += m.toolCalls.length;
        for (const tc of m.toolCalls) {
          msgTokens += 40 + estimateTextTokens(JSON.stringify(tc.args || {}));
          if (tc.resultPreview) msgTokens += estimateTextTokens(tc.resultPreview);
        }
      }
      if (m.attachments && m.attachments.length > 0) {
        attachmentCount += m.attachments.length;
        for (const att of m.attachments) {
          msgTokens += att.type === "image" ? 1200 : 200;
        }
      }
    }
    const basePrompt = props.messages.length > 0 ? 2200 : 1200;
    const total = msgTokens + basePrompt;
    const limit = getContextLimit(props.modelId, props.runtimeType);
    const ratio = Math.min(1, total / limit);
    const percent = Math.max(props.messages.length > 0 ? 1 : 0, Math.round(ratio * 100));
    return {
      total,
      limit,
      ratio,
      percent,
      messageCount: props.messages.length,
      toolCount,
      attachmentCount,
    };
  }, [props.messages, props.modelId, props.runtimeType]);

  return <MeterView title="会话上下文估算" ratio={stats.ratio} label={`${stats.percent}%`}>
        <div className="ctx-tip-row">
          <span>估算已用 / 窗口</span>
          <span className="mono">
            {formatTokenCount(stats.total)} / {formatTokenCount(stats.limit)}
          </span>
        </div>
        <div className="ctx-tip-row">
          <span>消息 / 工具调用</span>
          <span>
            {stats.messageCount} 条 · {stats.toolCount} 次
          </span>
        </div>
        {stats.attachmentCount > 0 && (
          <div className="ctx-tip-row">
            <span>附带文件</span>
            <span>{stats.attachmentCount} 个</span>
          </div>
        )}
        {stats.percent >= 70 && (
          <div className="ctx-tip-hint">上下文偏长，可随时开启「新建会话 / 新对话」释放空间</div>
        )}
  </MeterView>;
}

function MeterView({ ratio, label, title, children }: {
  ratio: number | null; label: string; title: string; children: React.ReactNode;
}) {
  const percent = Math.min(100, Math.round((ratio ?? 0) * 100));
  const tone = percent >= 85 ? "high" : percent >= 65 ? "warn" : "ok";
  const circ = 2 * Math.PI * 6.2;
  return (
    <div className={`ctx-meter tone-${tone}`} tabIndex={0} aria-label={`${title} ${label}`}>
      <svg className="ctx-ring" width="16" height="16" viewBox="0 0 18 18" aria-hidden="true">
        <circle className="ctx-ring-track" cx="9" cy="9" r="6.2" />
        {ratio != null && <circle className="ctx-ring-fill" cx="9" cy="9" r="6.2" strokeDasharray={circ}
          strokeDashoffset={circ * (1 - Math.min(1, ratio))} transform="rotate(-90 9 9)" />}
      </svg>
      <span className="ctx-pct">{label}</span>
      <div className="ctx-tooltip" role="tooltip">
        <div className="ctx-tip-head"><span>{title}</span><strong>{label}</strong></div>
        {ratio != null && <div className="ctx-tip-bar"><div className={`ctx-tip-bar-fill tone-${tone}`} style={{ width: `${percent}%` }} /></div>}
        {children}
      </div>
    </div>
  );
}
