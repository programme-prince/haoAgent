import React, { useEffect, useMemo, useState } from "react";
import { api } from "../api.js";
import {
  supportsRuntimeNativeContext,
  type ChannelSessionStats,
  type CostCurrency,
  type MessageRecord,
  type RuntimeContextUsage,
  type RuntimeHealthInfo,
} from "@haoagent/shared";
import {
  buildCostBreakdownTooltip,
  formatCacheHitRate,
  formatCostAmount,
  formatSessionDuration,
  formatTps,
  formatTtft,
} from "../session-stats.js";

export function estimateTextTokens(text: string): number {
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

export function getContextLimit(modelId?: string, runtimeType?: string): number {
  const key = `${modelId || ""} ${runtimeType || ""}`.toLowerCase();
  if (key.includes("[1m]") || /\b1m\b/.test(key) || key.includes("gemini")) return 1_000_000;
  if (key.includes("gpt-5") || key.includes("gpt-6")) return 400_000;
  if (key.includes("codex") || key.includes("o3") || key.includes("o4")) return 272_000;
  if (key.includes("claude") || key.includes("opus") || key.includes("sonnet") || key.includes("haiku")) {
    return 200_000;
  }
  return 200_000;
}

export function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${m.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (n >= 100_000) {
    return `${Math.round(n / 1000)}K`;
  }
  if (n >= 1_000) {
    return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(Math.round(n));
}

export interface ContextBreakdown {
  hasActiveUsage: boolean;
  isExactTotal: boolean;
  total: number;
  baselineTotal: number;
  limit: number;
  ratio: number;
  percent: number;
  systemTokens: number;
  toolDefTokens: number;
  conversationTokens: number;
}

export function computeContextBreakdown(params: {
  messages: MessageRecord[];
  modelId?: string;
  runtimeType?: string;
  systemPromptText?: string;
  mcpServerCount?: number;
  actualTokens?: number | null;
  declaredWindow?: number | null;
}): ContextBreakdown {
  const {
    messages,
    modelId,
    runtimeType,
    systemPromptText,
    mcpServerCount = 0,
    actualTokens,
    declaredWindow,
  } = params;

  const limit = declaredWindow || getContextLimit(modelId, runtimeType);

  const baseSystem =
    runtimeType === "claude-sdk" ? 1500 : runtimeType === "codex-app" ? 1200 : 1000;
  const estSystem = baseSystem + estimateTextTokens(systemPromptText || "");

  const baseTools =
    runtimeType === "claude-sdk" ? 14_500 : runtimeType === "codex-app" ? 8_500 : 4_500;
  const estTools = baseTools + Math.max(0, mcpServerCount) * 2_800;

  let estConversation = 0;
  for (const m of messages) {
    estConversation += estimateTextTokens(m.content);
    if (m.thought) estConversation += estimateTextTokens(m.thought);
    if (m.toolCalls && m.toolCalls.length > 0) {
      for (const tc of m.toolCalls) {
        const rawArgs = tc.args || {};
        const argsForEstimate =
          "aggregatedOutput" in rawArgs
            ? (({ aggregatedOutput: _omitted, ...rest }) => rest)(rawArgs)
            : rawArgs;
        estConversation += 40 + estimateTextTokens(JSON.stringify(argsForEstimate));
        if (tc.resultPreview) estConversation += estimateTextTokens(tc.resultPreview);
      }
    }
    if (m.attachments && m.attachments.length > 0) {
      for (const att of m.attachments) {
        estConversation += att.type === "image" ? 1200 : 200;
      }
    }
  }

  const hasActual = typeof actualTokens === "number" && Number.isFinite(actualTokens) && actualTokens > 0;
  const hasMessages = messages.length > 0;
  const hasActiveUsage = hasActual || hasMessages;
  const baselineTotal = estSystem + estTools;

  if (!hasActiveUsage) {
    return {
      hasActiveUsage: false,
      isExactTotal: false,
      total: 0,
      baselineTotal,
      limit,
      ratio: 0,
      percent: 0,
      systemTokens: estSystem,
      toolDefTokens: estTools,
      conversationTokens: 0,
    };
  }

  if (hasActual) {
    const total = actualTokens!;
    let systemTokens = estSystem;
    let toolDefTokens = estTools;
    let conversationTokens = Math.max(0, total - systemTokens - toolDefTokens);

    const estSum = estSystem + estTools + estConversation;
    if (estSystem + estTools > total && estSum > 0) {
      systemTokens = Math.round(total * (estSystem / estSum));
      toolDefTokens = Math.round(total * (estTools / estSum));
      conversationTokens = Math.max(0, total - systemTokens - toolDefTokens);
    }

    const ratio = Math.min(1, total / limit);
    const percent = Math.min(100, Math.max(1, Math.round(ratio * 100)));
    return {
      hasActiveUsage: true,
      isExactTotal: true,
      total,
      baselineTotal,
      limit,
      ratio,
      percent,
      systemTokens,
      toolDefTokens,
      conversationTokens,
    };
  }

  const total = estSystem + estTools + estConversation;
  const ratio = Math.min(1, total / limit);
  const percent = Math.min(100, Math.max(1, Math.round(ratio * 100)));
  return {
    hasActiveUsage: true,
    isExactTotal: false,
    total,
    baselineTotal,
    limit,
    ratio,
    percent,
    systemTokens: estSystem,
    toolDefTokens: estTools,
    conversationTokens: estConversation,
  };
}

interface MeterProps {
  messages: MessageRecord[];
  modelId?: string;
  runtimeType?: string;
  runtime?: RuntimeHealthInfo;
  channelId: string;
  busy: boolean;
  systemPromptText?: string;
  mcpServerCount?: number;
  stats?: ChannelSessionStats | null;
  currency?: CostCurrency;
  onToggleCurrency?: () => void;
  nativeContextEnabled?: boolean;
  remoteCli?: boolean;
}

export function ContextMeter(props: MeterProps) {
  const hasNativeContext = (
    Boolean(props.nativeContextEnabled) ||
    supportsRuntimeNativeContext(props.runtimeType, props.runtime?.capabilities)
  );
  const remoteWindow = props.remoteCli
    ? props.runtime?.models?.find(m => props.modelId ? m.id === props.modelId : m.isDefault)?.contextWindow
    : undefined;
  const { channelId, runtimeType } = props;
  const [nativeReading, setNativeReading] = useState<{
    channelId: string;
    runtimeType: string | undefined;
    remoteCli?: boolean;
    usage: RuntimeContextUsage | null;
  } | null>(null);
  const usage =
    hasNativeContext && nativeReading?.channelId === channelId && nativeReading.runtimeType === runtimeType && nativeReading.remoteCli === props.remoteCli
      ? nativeReading.usage
      : null;
  const [nowMs, setNowMs] = useState(() => Date.now());
  const lastNotice = props.messages.reduce(
    (id, m) => (m.senderType === "system" ? m.id : id),
    ""
  );

  const activeStart = props.stats?.activeTurnStartedAtMs ?? null;
  const activePaused = Boolean(props.stats?.activeTurnPaused);
  useEffect(() => {
    if (activeStart === null || activePaused) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [activeStart, activePaused]);

  useEffect(() => {
    setNativeReading(null);
  }, [hasNativeContext, channelId, props.remoteCli, runtimeType]);

  useEffect(() => {
    if (!hasNativeContext) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const result = await api.getClaudeContext(channelId);
        if (current) setNativeReading({ channelId, runtimeType, remoteCli: props.remoteCli, usage: result.usage });
      } catch {
        if (current) setNativeReading(null);
      } finally {
        if (current && props.busy) timer = setTimeout(refresh, 2500);
      }
    };
    void refresh();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [hasNativeContext, channelId, props.remoteCli, runtimeType, props.busy, props.messages.length, lastNotice]);

  const breakdown = useMemo(
    () =>
      computeContextBreakdown({
        messages: props.messages,
        modelId: props.modelId,
        runtimeType: props.runtimeType,
        systemPromptText: props.systemPromptText,
        mcpServerCount: props.mcpServerCount,
        actualTokens: usage?.tokens ?? null,
        declaredWindow: usage?.window ?? remoteWindow ?? null,
      }),
    [
      props.messages,
      props.modelId,
      props.runtimeType,
      props.systemPromptText,
      props.mcpServerCount,
      usage?.tokens,
      usage?.window,
      remoteWindow,
    ]
  );

  const remoteEstimate = props.remoteCli && !breakdown.isExactTotal;
  const meterLabel = remoteEstimate ? "远端上下文估算" : props.remoteCli ? "远端上下文已用" : "上下文已用";
  const tone =
    breakdown.percent >= 85 ? "high" : breakdown.percent >= 65 ? "warn" : "ok";
  const circ = 2 * Math.PI * 6.2;

  const segments = useMemo(() => {
    const raw = [
      { key: "system", label: "系统提示词", tokens: breakdown.systemTokens, cls: "ctx-seg-system" },
      { key: "tools", label: "工具定义", tokens: breakdown.toolDefTokens, cls: "ctx-seg-tools" },
      { key: "messages", label: "对话消息", tokens: breakdown.conversationTokens, cls: "ctx-seg-messages" },
    ];
    const sum = raw.reduce((acc, s) => acc + s.tokens, 0);
    const scale = sum > breakdown.limit && sum > 0 ? breakdown.limit / sum : 1;
    return raw.map((seg) => ({
      ...seg,
      widthPct: breakdown.limit > 0 ? ((seg.tokens * scale) / breakdown.limit) * 100 : 0,
    }));
  }, [breakdown]);

  const quotaText = breakdown.hasActiveUsage
    ? `${breakdown.isExactTotal ? "" : "~"}${formatTokenCount(breakdown.total)} / ${formatTokenCount(breakdown.limit)}`
    : `预置 ~${formatTokenCount(breakdown.baselineTotal)} / ${formatTokenCount(breakdown.limit)}`;

  const stats = props.stats ?? null;
  const currency: CostCurrency = props.currency ?? "CNY";
  const liveDurationMs = stats
    ? stats.totalDurationMs +
      (stats.activeTurnStartedAtMs !== null && !stats.activeTurnPaused
        ? Math.max(0, nowMs - stats.activeTurnStartedAtMs)
        : 0)
    : 0;
  const hasSessionStats = Boolean(
    stats &&
      (liveDurationMs > 0 ||
        stats.activeTurnStartedAtMs !== null ||
        stats.usageRecords > 0 ||
        stats.totalInputTokens > 0 ||
        stats.totalOutputTokens > 0)
  );
  const costText = stats
    ? `${stats.hasUnpricedModels && stats.totalCostUsd !== null ? "~" : ""}${formatCostAmount(
        stats.totalCostUsd,
        currency,
        stats.usdToCnyRate
      )}`
    : "--";
  const costTitle = stats ? buildCostBreakdownTooltip(stats, currency) : undefined;

  return (
    <div
      className={`ctx-meter tone-${tone} ${breakdown.hasActiveUsage ? "" : "ring-only"}`.trim()}
      tabIndex={0}
      aria-label={`${meterLabel} ${breakdown.percent}%`}
    >
      <svg className="ctx-ring" width="16" height="16" viewBox="0 0 18 18" aria-hidden="true">
        <circle className="ctx-ring-track" cx="9" cy="9" r="6.2" />
        {breakdown.hasActiveUsage && (
          <circle
            className="ctx-ring-fill"
            cx="9"
            cy="9"
            r="6.2"
            strokeDasharray={circ}
            strokeDashoffset={circ * (1 - Math.min(1, breakdown.ratio))}
            transform="rotate(-90 9 9)"
          />
        )}
      </svg>
      {breakdown.hasActiveUsage && (
        <span className="ctx-pct">{remoteEstimate && "≈"}{breakdown.percent}%</span>
      )}

      <div className="ctx-tooltip" role="tooltip">
        <div className="ctx-tip-head">
          <span className="ctx-tip-heading">
            <span className="ctx-tip-title">{meterLabel}</span>
            <strong className="ctx-tip-pct">{breakdown.percent}%</strong>
          </span>
          <span className="ctx-tip-quota">{quotaText}</span>
        </div>

        <div className={`ctx-tip-bar ${breakdown.hasActiveUsage ? "" : "is-idle"}`.trim()} aria-hidden="true">
          {segments.map(
            (seg) =>
              seg.tokens > 0 && (
                <div
                  key={seg.key}
                  className={`ctx-tip-seg ${seg.cls}`}
                  style={{ width: `${Math.max(0.8, seg.widthPct)}%` }}
                />
              )
          )}
        </div>

        <div className="ctx-tip-breakdown">
          {segments.map((seg) => (
            <div key={seg.key} className="ctx-tip-legend-row">
              <span className="ctx-tip-legend-left">
                <span className={`ctx-tip-swatch ${seg.cls}`} aria-hidden="true" />
                <span className="ctx-tip-legend-label">{seg.label}</span>
              </span>
              <span className="ctx-tip-legend-val">
                {seg.tokens > 0 ? `~${formatTokenCount(seg.tokens)}` : "0"}
              </span>
            </div>
          ))}
        </div>

        {remoteEstimate && breakdown.hasActiveUsage && (
          <div className="ctx-tip-hint">远端上下文不可用，暂按消息估算，压缩后可能有偏差。</div>
        )}
        {props.remoteCli && breakdown.isExactTotal && !usage?.window && !remoteWindow && (
          <div className="ctx-tip-hint">已用量来自远端 CLI，窗口大小为估算值。</div>
        )}
        {props.remoteCli && stats?.unpricedModels.some(id => /^group\//i.test(id)) && (
          <div className="ctx-tip-hint">远端路由模型的实际模型未知，费用合计未包含这部分用量。</div>
        )}

        {hasSessionStats && stats && (
          <div className="ctx-tip-metrics">
            <div className="ctx-tip-metric ctx-tip-metric-wide">
              <span
                className="ctx-tip-metric-label"
                title="所有轮次耗时之和：含模型生成与工具执行，已扣除审批人工等待，不含排队等待"
              >
                总用时
              </span>
              <span className="ctx-tip-metric-val">
                {formatSessionDuration(liveDurationMs)}
              </span>
              <span className="ctx-tip-metric-sub">
                生成 {formatSessionDuration(stats.genMs ?? 0)} + 工具执行{" "}
                {formatSessionDuration(stats.toolMs ?? 0)} + 审批等待{" "}
                {formatSessionDuration(stats.approvalWaitMs ?? 0)}
              </span>
            </div>
            <div className="ctx-tip-metric">
              <span className="ctx-tip-metric-label" title="每步从开始请求到收到首个 token 的平均耗时 (TTFT)">
                每步首 token (TTFT)
              </span>
              <span className="ctx-tip-metric-val">{formatTtft(stats.avgTtftMs)}</span>
            </div>
            <div className="ctx-tip-metric">
              <span className="ctx-tip-metric-label">输出速度 (TPS)</span>
              <span className="ctx-tip-metric-val">{formatTps(stats.outputTps)}</span>
            </div>
            <div className="ctx-tip-metric">
              <span className="ctx-tip-metric-label">费用</span>
              {props.onToggleCurrency ? (
                <button
                  type="button"
                  className="ctx-tip-metric-val ctx-tip-cost-btn"
                  title={costTitle}
                  onClick={(e) => {
                    e.stopPropagation();
                    props.onToggleCurrency?.();
                  }}
                >
                  {costText}
                </button>
              ) : (
                <span className="ctx-tip-metric-val" title={costTitle}>
                  {costText}
                </span>
              )}
            </div>
            <div className="ctx-tip-metric">
              <span className="ctx-tip-metric-label">缓存命中</span>
              <span className="ctx-tip-metric-val">
                {formatCacheHitRate(stats.cacheHitRate)}
              </span>
            </div>
            {stats.byModel.length > 1 && (
              <div className="ctx-tip-metric">
                <span className="ctx-tip-metric-label">涉及模型</span>
                <span className="ctx-tip-metric-val" title={costTitle}>
                  {stats.byModel.length} 个
                </span>
              </div>
            )}
          </div>
        )}

        {usage?.lastCompaction && (
          <div className="ctx-tip-foot">
            <span>{usage.lastCompaction.automatic ? "上次自动压缩后" : "上次压缩后"}</span>
            <span className="ctx-tip-legend-val">
              {usage.lastCompaction.tokens != null
                ? formatTokenCount(usage.lastCompaction.tokens)
                : "未报告"}
            </span>
          </div>
        )}

        {breakdown.percent >= 75 && (
          <div className="ctx-tip-hint">
            上下文占用偏高，可随时开启新会话释放空间
          </div>
        )}
      </div>
    </div>
  );
}
