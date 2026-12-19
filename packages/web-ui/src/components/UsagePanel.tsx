import { useEffect, useState, type CSSProperties } from "react";
import type {
  BotConfig,
  ChannelRecord,
  TokenMilestoneId,
  TokenMilestonesResponse,
  UsageRow,
} from "@haoagent/shared";
import { api } from "../api.js";
import { IconRefresh, IconChevronLeft, IconChevronRight } from "../icons.js";
import { TokenBadgeModal } from "./TokenBadgeModal.js";
import { TokenBadgeCompactPill, TokenBadgeWall } from "./TokenBadgeWall.js";
import {
  FALLBACK_USD_TO_CNY_RATE,
  formatCostAmount,
  useCostCurrency,
} from "../session-stats.js";
import type { CostCurrency } from "@haoagent/shared";
import "./usage.css";

const format = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format;
const total = (r: UsageRow) => r.input + r.output;
const day = (d: Date) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const shift = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const periods = ["24 小时", "7 天", "30 天", "12 周", "12 个月", "全部", "自定义"];
const palette = ["var(--blue)", "var(--color-timeline-spine)", "var(--text-2)", "var(--amber)", "var(--muted)"];
type Dimension = "model" | "botId";

function ranking(rows: UsageRow[], by: Dimension) {
  const sums = new Map<string, number>();
  for (const row of rows) sums.set(row[by], (sums.get(row[by]) ?? 0) + total(row));
  return [...sums].sort((a,b) => b[1] - a[1]);
}

const modelColors = ["var(--color-usage-leaf)", "var(--color-usage-orange)", "var(--color-usage-jade)",
  "var(--color-usage-iris)", "var(--color-usage-heat)", "var(--color-timeline-spine)"];

function costSums(rows: UsageRow[], by: Dimension) {
  const sums = new Map<string, { costUsd: number; hasPriced: boolean }>();
  for (const row of rows) {
    const key = row[by];
    const entry = sums.get(key) ?? { costUsd: 0, hasPriced: false };
    if (typeof row.costUsd === "number" && Number.isFinite(row.costUsd)) {
      entry.costUsd += row.costUsd;
      entry.hasPriced = true;
    }
    sums.set(key, entry);
  }
  return sums;
}

function ModelBreakdown({ rows, ranks, sum, last, span, animKey, currency, usdToCnyRate }: {
  rows: UsageRow[]; ranks: [string, number][]; sum: number; last: Date; span: number; animKey: string;
  currency: CostCurrency; usdToCnyRate: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const series = ranks.map(([name, value], i) => ({
    name, value, output: 0, costUsd: 0, hasPriced: false, color: modelColors[i % modelColors.length],
  }));
  const models = new Map(series.map(model => [model.name, model]));
  const bars = Array.from({ length: Math.min(30, Math.max(7, span)) }, (_, i) => ({
    date: shift(last, -i), sum: 0, values: new Map<string, number>(),
  })).reverse();
  const dates = new Map(bars.map(bar => [day(bar.date), bar]));
  for (const row of rows) {
    const m = models.get(row.model)!;
    m.output += row.output;
    if (typeof row.costUsd === "number" && Number.isFinite(row.costUsd)) {
      m.costUsd += row.costUsd;
      m.hasPriced = true;
    }
    const bar = dates.get(day(new Date(row.at)));
    if (!bar) continue;
    bar.sum += total(row);
    bar.values.set(row.model, (bar.values.get(row.model) ?? 0) + total(row));
  }
  const peak = Math.max(1, ...bars.map(bar => bar.sum));
  const unit = 10 ** Math.floor(Math.log10(peak / 4)) / 2;
  const max = Math.ceil(peak / (4 * unit)) * 4 * unit;
  const labels = new Set(Array.from({ length: 5 }, (_, i) => Math.round(i * (bars.length - 1) / 4)));
  const stagger = bars.length > 1 ? 200 / (bars.length - 1) : 0;
  return <>
    <div className="usage-trend" aria-label={`最近 ${bars.length} 天各模型每日 Token 用量`}>
      <div className="usage-scale">{[4,3,2,1,0].map(i => <small key={i}>{format(max * i / 4)}</small>)}</div>
      <div className="usage-columns" key={animKey}>{bars.map(({ date, sum, values }, i) =>
        <div key={day(date)} title={[`${day(date)} · ${sum.toLocaleString()} Token`,
          ...[...values].map(([name, n]) => `${name}：${n.toLocaleString()}`)].join("\n")}>
          <span
            className="usage-bar-stack"
            style={{ "--usage-delay": `${Math.round(i * stagger)}ms` } as CSSProperties}
          >
            {series.map(({ name, color }) => values.get(name) ? <i key={name}
              style={{ height: `${100 * values.get(name)! / max}%`, background: color }} /> : null)}
          </span>
          {labels.has(i) && <small>{date.getMonth()+1}月{date.getDate()}日</small>}
        </div>)}
      </div>
    </div>
    <div className="usage-models">
      <div className={`usage-models-list${expanded ? " expanded" : ""}`}>
        {series.slice(0, expanded ? undefined : 6).map(({ name, value, output, costUsd, hasPriced, color }) => {
          const costLabel = hasPriced ? formatCostAmount(costUsd, currency, usdToCnyRate) : null;
          return <div key={name} title={`${name} · 输入 ${(value-output).toLocaleString()} · 输出 ${output.toLocaleString()}${costLabel ? ` · 费用 ${costLabel}` : ""}`}>
            <i style={{ background: color }} /><span>{name}</span>
            <small>{costLabel ? `${costLabel} · ` : ""}{format(value-output)} in · {format(output)} out</small>
            <span>{(100 * value / (sum || 1)).toFixed(1)}%</span>
          </div>;
        })}
      </div>
      {series.length > 6 && <button className="usage-all" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? "收起" : `再显示 ${series.length-6} 个`}</button>}
    </div>
  </>;
}

export function UsagePanel({
  compact,
  bots,
  channels,
  milestones,
  onOpen,
  onOpenBadge,
  onToast,
}: {
  compact?: boolean;
  bots: BotConfig[];
  channels?: ChannelRecord[];
  milestones?: TokenMilestonesResponse | null;
  onOpen?: () => void;
  onOpenBadge?: (id: TokenMilestoneId, data?: TokenMilestonesResponse) => void;
  onToast?: (msg: string) => void;
}) {
  const [period, setPeriod] = useState(compact ? "全部" : "7 天");
  const [start, setStart] = useState(day(shift(new Date(), -6)));
  const [end, setEnd] = useState(day(new Date()));
  const [page, setPage] = useState(0);
  const [by, setBy] = useState<Dimension>("botId");
  const [models, setModels] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.usage>>>();
  const [localMilestones, setLocalMilestones] = useState<TokenMilestonesResponse | null>(null);
  const [localBadgeId, setLocalBadgeId] = useState<TokenMilestoneId | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [currency, toggleCurrency] = useCostCurrency();
  const custom = period === "自定义";
  const hourly = period === "24 小时";
  const now = new Date();
  const first = custom ? new Date(`${start}T00:00:00`) : hourly ? new Date(now.getTime() - 86400000) :
    period === "12 个月" ? new Date(now.getFullYear(), now.getMonth()-11, 1) : shift(now, period === "12 周" ? -83 : 1 - parseInt(period || "7"));
  const last = custom ? new Date(`${end}T00:00:00`) : now;
  const from = period === "全部" ? "" : isNaN(+first) ? "" : first.toISOString();
  const to = custom && !isNaN(+last) ? shift(last, 1).toISOString() : "";
  useEffect(() => {
    let cancelled = false;
    setError("");
    if (custom && (!from || !to || from >= to)) {
      setLoading(false);
      setResult(undefined);
      setError("请选择有效日期范围");
      return;
    }
    setLoading(true);
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    if (!compact) params.set("page", String(page));
    api.usage(params).then(data => {
      if (cancelled) return;
      if (!compact) {
        // A shrinking range can leave the current page past the end.
        const lastPage = Math.max(0, Math.ceil(data.rows.reduce((n, row) => n + row.records, 0) / 20) - 1);
        if (page > lastPage) { setPage(lastPage); return; }
      }
      setResult(data);
      setLoading(false);
    }).catch(() => {
      if (!cancelled) {
        setError("暂时无法读取用量");
        setLoading(false);
      }
    });
    return () => { cancelled = true; };
  }, [period, start, end, compact, page, refresh]);
  useEffect(() => {
    if (milestones) return;
    let cancelled = false;
    api.usageMilestones().then(data => {
      if (!cancelled) setLocalMilestones(data);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [milestones, refresh]);
  const effectiveMilestones = milestones ?? localMilestones ?? null;
  const handleOpenBadge = (id: TokenMilestoneId) => {
    if (onOpenBadge) onOpenBadge(id, effectiveMilestones ?? undefined);
    else setLocalBadgeId(id);
  };
  const rows = result?.rows ?? [];
  const usdToCnyRate = result?.usdToCnyRate ?? FALLBACK_USD_TO_CNY_RATE;
  const count = rows.reduce((n,r) => n + r.records, 0);
  const sum = rows.reduce((n,r) => n + total(r), 0);
  const output = rows.reduce((n,r) => n + r.output, 0);
  const known = rows.reduce((n,r) => n + (r.cached === null ? 0 : r.input), 0);
  const hits = rows.reduce((n,r) => n + (r.cached ?? 0), 0);
  let totalCostUsd = 0;
  let hasPricedCost = false;
  let hasUnpricedCost = false;
  for (const r of rows) {
    if (typeof r.costUsd === "number" && Number.isFinite(r.costUsd)) {
      totalCostUsd += r.costUsd;
      hasPricedCost = true;
    } else if (r.model && r.model !== "未上报模型") {
      hasUnpricedCost = true;
    }
  }
  const formattedTotalCost = hasPricedCost
    ? `${hasUnpricedCost ? "~" : ""}${formatCostAmount(totalCostUsd, currency, usdToCnyRate)}`
    : "—";
  const altCurrency: CostCurrency = currency === "CNY" ? "USD" : "CNY";
  const costTooltip = hasPricedCost
    ? `按官方标价折算：${formatCostAmount(totalCostUsd, currency, usdToCnyRate)}（${formatCostAmount(totalCostUsd, altCurrency, usdToCnyRate)}）${hasUnpricedCost ? "\n部分模型暂无官方单价，未计入" : ""}\n点击切换 ¥ / $`
    : "当前时段暂无匹配到官方单价的模型";
  const days = new Map<string, number>();
  const hours = new Map<number, number>();
  for (const r of rows) {
    const date = new Date(r.at);
    days.set(day(date), (days.get(day(date)) ?? 0) + total(r));
    hours.set(date.getHours(), (hours.get(date.getHours()) ?? 0) + total(r));
  }
  const peak = [...hours].sort((a,b) => b[1]-a[1])[0]?.[0];
  const peakLabel = peak == null ? "—" : peak === 12 ? "中午 12 点" : peak === 0 ? "凌晨 0 点" : `${peak < 12 ? "上午" : "下午"} ${peak % 12} 点`;
  const ranks = { botId: ranking(rows,"botId"), model: ranking(rows,"model") };
  const costsByDim = { botId: costSums(rows, "botId"), model: costSums(rows, "model") };
  const label = (key: Dimension, value: string) => key === "model" ? value : bots.find(b => b.id === value)?.name ?? value;
  const metrics: Array<{ label: string; value: string | number; title?: string; isCost?: boolean }> = compact ? [
    { label: "会话数", value: new Set(rows.map(r => r.channelId)).size.toLocaleString() },
    { label: "官方费用", value: formattedTotalCost, title: costTooltip, isCost: true },
    { label: "Token 总量", value: format(sum), title: sum.toLocaleString() },
    { label: "活跃天数", value: days.size },
    { label: "高峰时段", value: peakLabel },
    { label: "用量最高模型", value: ranks.model[0]?.[0] ?? "—" },
  ] : [
    { label: "Token 总量", value: format(sum), title: sum.toLocaleString() },
    { label: "官方费用", value: formattedTotalCost, title: costTooltip, isCost: true },
    { label: "缓存命中率", value: known ? `${(100*hits/known).toFixed(1)}%` : "—" },
    { label: "输出", value: format(output), title: output.toLocaleString() },
    { label: "用量记录", value: count },
  ];
  const renderRank = (key: Dimension) => <div className="usage-ranking" key={key}>
    {!compact && <strong>{key === "model" ? "模型" : "Bot"} · {ranks[key].length}</strong>}
    {ranks[key].map(([name, n], i) => {
      const costEntry = costsByDim[key].get(name);
      const costStr = costEntry?.hasPriced ? formatCostAmount(costEntry.costUsd, currency, usdToCnyRate) : null;
      return <div key={name} className="usage-rank" title={`${name} · ${n.toLocaleString()} Token${costStr ? ` · 费用 ${costStr}` : ""}`}>
        <span>{label(key, name)}</span>
        <b className="usage-rank-val">
          {costStr && <em className="usage-rank-cost">{costStr}</em>}
          {format(n)}
        </b>
        <small>{(100*n/sum).toFixed(1)}%</small>
        <div><i style={{ width: `${100*n/sum}%`, background: palette[Math.min(i, 4)] }} /></div>
      </div>;
    })}
  </div>;
  const firstDay = period === "全部" ? new Date(rows[0]?.at ?? now) : first;
  const span = Math.round((+shift(last,0) - +shift(firstDay,0))/86400000) + 1;
  const monthly = !hourly && span > 100;
  const monthlySlots = (last.getFullYear()-firstDay.getFullYear())*12 + last.getMonth()-firstDay.getMonth()+1;
  const yearly = monthly && monthlySlots > 120;
  const slots = hourly ? 25 : yearly ? last.getFullYear()-firstDay.getFullYear()+1 : monthly ? monthlySlots : span;
  const hourKey = (d: Date) => `${day(d)}T${String(d.getHours()).padStart(2,"0")}`;
  const bucket = (d: Date) => hourly ? hourKey(d) : yearly ? day(d).slice(0,4) : monthly ? day(d).slice(0,7) : day(d).slice(0,10);
  // When the range exceeds the bar budget, drop the oldest buckets instead of the newest.
  const visible = Math.max(0, Math.min(120, slots));
  const offset = Math.max(0, slots - visible);
  const bars = Array.from({ length: visible }, (_, i) => {
    const index = offset + i;
    const date = hourly ? new Date(+last - (24-index)*3600000)
      : yearly ? new Date(last.getFullYear()-slots+1+index, 0, 1)
      : monthly ? new Date(last.getFullYear(), last.getMonth()-slots+1+index, 1)
      : shift(firstDay, index);
    return { date, values: [0,0,0,0,0], sum: 0 };
  });
  const lookup = new Map(bars.map(b => [bucket(b.date), b]));
  const top = ranks[by].slice(0,4).map(([k]) => k);
  for (const row of rows) {
    const bar = lookup.get(bucket(new Date(row.at)));
    if (!bar) continue;
    const index = top.indexOf(row[by]);
    bar.values[index < 0 ? 4 : index] += total(row);
    bar.sum += total(row);
  }
  const max = Math.max(1,...bars.map(b => b.sum));
  const heatDays = period === "全部" ? 182 : span;
  const heatRows = heatDays === 7 ? 1 : heatDays === 30 ? 2 : 7;
  const heatCols = Math.max(1, Math.ceil(heatDays / heatRows));
  const chartStagger = bars.length > 1 ? 220 / (bars.length - 1) : 0;
  const heat = compact ? Array.from({ length: heatDays }, (_,i) => {
    const key = day(shift(now, i + 1 - heatDays));
    return { key, n: days.get(key) ?? 0 };
  }) : [];
  const dailyMax = Math.max(1,...heat.map(d => d.n));
  const ranges = <div className="usage-switch">{(compact ? ["全部","30 天","7 天"] : periods).map(v => <button key={v} aria-pressed={period === v}
    onClick={() => { setPeriod(v); setPage(0); }}>{v}</button>)}</div>;
  return <div className={`usage-panel ${compact ? "usage-compact" : "settings-section"}`}>
    <div className="usage-line">
      {compact ? <div className="usage-switch">{["概览","模型"].map((v,i) => <button key={v} aria-pressed={models === !!i} onClick={() => setModels(!!i)}>{v}</button>)}</div>
        : <h3>用量</h3>}
      {compact ? ranges :
        <div className="usage-actions">
          <button
            type="button"
            className="usage-currency-btn"
            title={`当前按${currency === "CNY" ? "人民币 ¥" : "美元 $"}显示，点击切换`}
            onClick={toggleCurrency}
          >
            {currency === "CNY" ? "¥ CNY" : "$ USD"}
          </button>
          <button className="usage-icon" title="刷新用量" onClick={() => setRefresh(refresh+1)}><IconRefresh size={15} /></button>
        </div>}
    </div>
    {!compact && effectiveMilestones && (
      <TokenBadgeWall data={effectiveMilestones} onOpenBadge={handleOpenBadge} />
    )}
    {!compact && ranges}
    {custom && <div className="usage-dates"><input type="date" aria-label="开始日期" value={start} onChange={e => { setStart(e.target.value); setPage(0); }} /> 至 <input type="date" aria-label="结束日期" value={end} onChange={e => { setEnd(e.target.value); setPage(0); }} /></div>}
    {result && error && <p className="usage-error" role="alert">{error}</p>}
    {!result ? <p role="status">{error || "正在读取用量…"}</p> : !count ? <p>此时段暂无 Token 用量记录</p> : compact && models ?
      <ModelBreakdown rows={rows} ranks={ranks.model} sum={sum} span={span} last={last} animKey={`${period}-${refresh}`} currency={currency} usdToCnyRate={usdToCnyRate} /> : <>
      <div className={`usage-metrics${!compact ? " has-cost" : ""}`}>{metrics.map((m) => (
        <div key={m.label} title={m.title ?? String(m.value)}>
          <small>{m.label}</small>
          {m.isCost ? (
            <button type="button" className="usage-metric-cost-btn" onClick={toggleCurrency}>
              <b>{m.value}</b>
            </button>
          ) : (
            <b>{m.value}</b>
          )}
        </div>
      ))}</div>
      {compact ? <div className="usage-heat" key={`${period}-${refresh}-${heatDays}`} data-days={heatDays} aria-label={`最近 ${heatDays} 天每日 Token 用量`}>
        {heat.map(({ key, n }, i) => {
          const col = Math.floor(i / heatRows);
          const row = i % heatRows;
          const delayMs = heatCols > 1 ? Math.round((col / (heatCols - 1)) * 260 + row * 8) : 0;
          const cellStyle = {
            "--usage-delay": `${delayMs}ms`,
            ...(n ? {
              background: `color-mix(in srgb, var(--color-usage-heat) ${20+80*Math.sqrt(n/dailyMax)}%, var(--usage-cell))`,
            } : null),
          } as CSSProperties;
          return <i key={key} title={`${key} · ${n.toLocaleString()} Token`} style={cellStyle} />;
        })}
      </div> : <>
        <div className="usage-line"><strong>Token 趋势 · 按{hourly ? "小时" : yearly ? "年" : monthly ? "月" : "天"}</strong>
          <div className="usage-switch"><button aria-pressed={by === "botId"} onClick={() => setBy("botId")}>按 Bot</button><button aria-pressed={by === "model"} onClick={() => setBy("model")}>按模型</button></div>
        </div>
        <div className="usage-chart" key={`${period}-${by}-${refresh}`}>{bars.map(({date, values, sum: n},i) => {
          const axis = hourly ? `${date.getHours()}时` : yearly ? `${date.getFullYear()}年` : monthly ? `${date.getMonth()+1}月` : `${date.getMonth()+1}/${date.getDate()}`;
          const tooltip = values.map((value,j) => value ? `${j === 4 ? "其他" : label(by,top[j])}：${value.toLocaleString()}` : "").filter(Boolean);
          return <div key={i} title={[`${hourly ? date.toLocaleString() : bucket(date)} · ${n.toLocaleString()} Token`,...tooltip].join("\n")}>
            <span
              className="usage-bar-stack"
              style={{ "--usage-delay": `${Math.round(i * chartStagger)}ms` } as CSSProperties}
            >
              {values.map((v,j) => <i key={j} style={{ height: `${100*v/max}%`, background: palette[j] }} />)}
            </span>
            {i % Math.ceil(bars.length/7) === 0 && <small>{axis}</small>}
          </div>;
        })}</div>
        <div className="usage-legend">{ranks[by].slice(0,5).map(([name],i) => <span key={name}><i style={{ background: palette[i] }} />{i === 4 ? "其他" : label(by,name)}</span>)}</div>
        <div className="usage-ranks">{renderRank("botId")}{renderRank("model")}</div>
        <div className="usage-line"><strong>用量明细</strong><div className="usage-pages">
          <button type="button" className="usage-icon" title="上一页" disabled={!page} onClick={() => setPage(page-1)}><IconChevronLeft size={14} /></button>
          {page+1} / {Math.ceil(count/20)}<button type="button" className="usage-icon" title="下一页" disabled={(page+1)*20 >= count} onClick={() => setPage(page+1)}><IconChevronRight size={14} /></button>
        </div></div>
        <div className={`usage-table${loading ? " is-loading" : ""}`} aria-busy={loading}><table><thead><tr>{["时间","Bot / 会话","引擎 / 模型","输入","缓存读取","输出","总计","费用"].map(h => <th key={h}>{h}</th>)}</tr></thead>
          <tbody>{result.details.map((r,i) => <tr key={i}><td>{new Date(r.at).toLocaleString()}</td><td title={r.channelId}>{label("botId",r.botId)}<small>{channels?.find(c => c.id === r.channelId)?.name ?? r.channelId}</small></td>
            <td title={r.model}>{r.model}<small>{r.runtime}</small></td><td>{r.input.toLocaleString()}</td><td>{r.cached?.toLocaleString() ?? "—"}</td><td>{r.output.toLocaleString()}</td><td>{total(r).toLocaleString()}</td><td title={r.costUsd != null ? `官方标价（点击切换 ¥ / $）` : "未收录该模型官方单价"}>{r.costUsd != null ? formatCostAmount(r.costUsd, currency, usdToCnyRate) : "—"}</td></tr>)}</tbody>
        </table></div>
        <small>仅统计引擎已上报的记录。输入包含缓存读取；费用按各模型官方标价自动计算（点击金额可切换 ¥ / $）。</small>
      </>}
    </>}
    {compact && <div className="usage-line usage-foot">
      <small>{!!count && (models ? `近 ${Math.min(Math.max(span,7),30)} 天趋势 · ${period}占比` : `活跃日平均用量 ${format(sum / days.size)} Token`)}</small>
      <div className="usage-line">
        {effectiveMilestones && (
          <TokenBadgeCompactPill data={effectiveMilestones} onOpenBadge={handleOpenBadge} />
        )}
        <button className="usage-all" onClick={onOpen}>全部 Bot · 用量明细 <IconChevronRight size={12} /></button>
      </div>
    </div>}
    {!onOpenBadge && localBadgeId && effectiveMilestones && (
      <TokenBadgeModal
        data={effectiveMilestones}
        milestoneId={localBadgeId}
        onSelectMilestone={setLocalBadgeId}
        onClose={() => setLocalBadgeId(null)}
        onToast={onToast}
      />
    )}
  </div>;
}
