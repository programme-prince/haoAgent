import { UNREPORTED_MODEL_MARKER } from "@haoagent/shared";
import { useEffect, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { i18n } from "../i18n/index.js";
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

const format = (n: number) => new Intl.NumberFormat(i18n.language, { notation: "compact", maximumFractionDigits: 1 }).format(n);
const total = (r: UsageRow) => r.input + r.output;
const day = (d: Date) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const shift = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
type UsagePeriod = "24h" | "7d" | "30d" | "12w" | "12m" | "all" | "custom";
const ALL_PERIODS: UsagePeriod[] = ["24h", "7d", "30d", "12w", "12m", "all", "custom"];
const COMPACT_PERIODS: UsagePeriod[] = ["all", "30d", "7d"];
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
  const { t } = useTranslation("accounts");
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
    <div className="usage-trend" aria-label={t("usage.trend.dailyAria", { days: bars.length })}>
      <div className="usage-scale">{[4,3,2,1,0].map(i => <small key={i}>{format(max * i / 4)}</small>)}</div>
      <div className="usage-columns" key={animKey}>{bars.map(({ date, sum, values }, i) =>
        <div key={day(date)} title={[`${day(date)} · ${sum.toLocaleString(i18n.language)} Token`,
          ...[...values].map(([name, n]) => `${name}: ${n.toLocaleString(i18n.language)}`)].join("\n")}>
          <span
            className="usage-bar-stack"
            style={{ "--usage-delay": `${Math.round(i * stagger)}ms` } as CSSProperties}
          >
            {series.map(({ name, color }) => values.get(name) ? <i key={name}
              style={{ height: `${100 * values.get(name)! / max}%`, background: color }} /> : null)}
          </span>
          {labels.has(i) && <small>{t("usage.axis.monthDay", { month: date.getMonth() + 1, day: date.getDate() })}</small>}
        </div>)}
      </div>
    </div>
    <div className="usage-models">
      <div className={`usage-models-list${expanded ? " expanded" : ""}`}>
        {series.slice(0, expanded ? undefined : 6).map(({ name, value, output, costUsd, hasPriced, color }) => {
          const costLabel = hasPriced ? formatCostAmount(costUsd, currency, usdToCnyRate) : null;
          const title = costLabel
            ? t("usage.models.tooltipWithCost", {
                name,
                input: (value - output).toLocaleString(i18n.language),
                output: output.toLocaleString(i18n.language),
                cost: costLabel,
              })
            : t("usage.models.tooltip", {
                name,
                input: (value - output).toLocaleString(i18n.language),
                output: output.toLocaleString(i18n.language),
              });
          return <div key={name} title={title}>
            <i style={{ background: color }} /><span>{name}</span>
            <small>{costLabel ? `${costLabel} · ` : ""}{format(value-output)} in · {format(output)} out</small>
            <span>{(100 * value / (sum || 1)).toFixed(1)}%</span>
          </div>;
        })}
      </div>
      {series.length > 6 && <button className="usage-all" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? t("usage.models.collapse") : t("usage.models.showMore", { count: series.length - 6 })}</button>}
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
  const { t, i18n } = useTranslation("accounts");
  const [period, setPeriod] = useState<UsagePeriod>(compact ? "all" : "7d");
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
  const custom = period === "custom";
  const hourly = period === "24h";
  const now = new Date();
  const first = custom ? new Date(`${start}T00:00:00`) : hourly ? new Date(now.getTime() - 86400000) :
    period === "12m" ? new Date(now.getFullYear(), now.getMonth()-11, 1) :
    shift(now, period === "12w" ? -83 : 1 - (period === "30d" ? 30 : 7));
  const last = custom ? new Date(`${end}T00:00:00`) : now;
  const from = period === "all" ? "" : isNaN(+first) ? "" : first.toISOString();
  const to = custom && !isNaN(+last) ? shift(last, 1).toISOString() : "";
  useEffect(() => {
    let cancelled = false;
    setError("");
    if (custom && (!from || !to || from >= to)) {
      setLoading(false);
      setResult(undefined);
      setError(t("usage.dateRange.invalid"));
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
        setError(t("usage.loadError"));
        setLoading(false);
      }
    });
    return () => { cancelled = true; };
  }, [period, start, end, compact, page, refresh, t]);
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
    } else if (r.model && r.model !== UNREPORTED_MODEL_MARKER) {
      hasUnpricedCost = true;
    }
  }
  const formattedTotalCost = hasPricedCost
    ? `${hasUnpricedCost ? "~" : ""}${formatCostAmount(totalCostUsd, currency, usdToCnyRate)}`
    : "—";
  const altCurrency: CostCurrency = currency === "CNY" ? "USD" : "CNY";
  const costTooltip = hasPricedCost
    ? t("usage.cost.tooltip", {
        primary: formatCostAmount(totalCostUsd, currency, usdToCnyRate),
        secondary: formatCostAmount(totalCostUsd, altCurrency, usdToCnyRate),
        unpricedNote: hasUnpricedCost ? t("usage.cost.unpricedNote") : "",
      })
    : t("usage.cost.noPriced");
  const days = new Map<string, number>();
  const hours = new Map<number, number>();
  for (const r of rows) {
    const date = new Date(r.at);
    days.set(day(date), (days.get(day(date)) ?? 0) + total(r));
    hours.set(date.getHours(), (hours.get(date.getHours()) ?? 0) + total(r));
  }
  const peak = [...hours].sort((a,b) => b[1]-a[1])[0]?.[0];
  const peakLabel = peak == null
    ? "—"
    : peak === 12
      ? t("usage.peak.noon")
      : peak === 0
        ? t("usage.peak.midnight")
        : peak < 12
          ? t("usage.peak.am", { hour: peak })
          : t("usage.peak.pm", { hour: peak % 12 });
  const ranks = { botId: ranking(rows,"botId"), model: ranking(rows,"model") };
  const costsByDim = { botId: costSums(rows, "botId"), model: costSums(rows, "model") };
  const label = (key: Dimension, value: string) => key === "model" ? value : bots.find(b => b.id === value)?.name ?? value;
  const metrics: Array<{ label: string; value: string | number; title?: string; isCost?: boolean }> = compact ? [
    { label: t("usage.metrics.sessions"), value: new Set(rows.map(r => r.channelId)).size.toLocaleString(i18n.language) },
    { label: t("usage.metrics.officialCost"), value: formattedTotalCost, title: costTooltip, isCost: true },
    { label: t("usage.metrics.totalTokens"), value: format(sum), title: sum.toLocaleString(i18n.language) },
    { label: t("usage.metrics.activeDays"), value: days.size },
    { label: t("usage.metrics.peakHour"), value: peakLabel },
    { label: t("usage.metrics.topModel"), value: ranks.model[0]?.[0] ?? "—" },
  ] : [
    { label: t("usage.metrics.totalTokens"), value: format(sum), title: sum.toLocaleString(i18n.language) },
    { label: t("usage.metrics.officialCost"), value: formattedTotalCost, title: costTooltip, isCost: true },
    { label: t("usage.metrics.cacheHitRate"), value: known ? `${(100*hits/known).toFixed(1)}%` : "—" },
    { label: t("usage.metrics.output"), value: format(output), title: output.toLocaleString(i18n.language) },
    { label: t("usage.metrics.records"), value: count },
  ];
  const renderRank = (key: Dimension) => <div className="usage-ranking" key={key}>
    {!compact && <strong>{key === "model" ? t("usage.ranking.model") : t("usage.ranking.bot")} · {ranks[key].length}</strong>}
    {ranks[key].map(([name, n], i) => {
      const costEntry = costsByDim[key].get(name);
      const costStr = costEntry?.hasPriced ? formatCostAmount(costEntry.costUsd, currency, usdToCnyRate) : null;
      const rankTitle = costStr
        ? t("usage.ranking.tooltipWithCost", { name, tokens: n.toLocaleString(i18n.language), cost: costStr })
        : t("usage.ranking.tooltip", { name, tokens: n.toLocaleString(i18n.language) });
      return <div key={name} className="usage-rank" title={rankTitle}>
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
  const firstDay = period === "all" ? new Date(rows[0]?.at ?? now) : first;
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
  const heatDays = period === "all" ? 182 : span;
  const heatRows = heatDays === 7 ? 1 : heatDays === 30 ? 2 : 7;
  const heatCols = Math.max(1, Math.ceil(heatDays / heatRows));
  const chartStagger = bars.length > 1 ? 220 / (bars.length - 1) : 0;
  const heat = compact ? Array.from({ length: heatDays }, (_,i) => {
    const key = day(shift(now, i + 1 - heatDays));
    return { key, n: days.get(key) ?? 0 };
  }) : [];
  const dailyMax = Math.max(1,...heat.map(d => d.n));
  const ranges = <div className="usage-switch">{(compact ? COMPACT_PERIODS : ALL_PERIODS).map(v => <button key={v} aria-pressed={period === v}
    onClick={() => { setPeriod(v); setPage(0); }}>{t(`usage.periods.${v}`)}</button>)}</div>;
  const tableColumns = [
    t("usage.details.columns.time"),
    t("usage.details.columns.botChannel"),
    t("usage.details.columns.engineModel"),
    t("usage.details.columns.input"),
    t("usage.details.columns.cached"),
    t("usage.details.columns.output"),
    t("usage.details.columns.total"),
    t("usage.details.columns.cost"),
  ];
  const trendUnit = hourly
    ? t("usage.trend.unitHour")
    : yearly
      ? t("usage.trend.unitYear")
      : monthly
        ? t("usage.trend.unitMonth")
        : t("usage.trend.unitDay");
  return <div className={`usage-panel ${compact ? "usage-compact" : "settings-section"}`}>
    <div className="usage-line">
      {compact ? <div className="usage-switch">{[
        t("usage.compactTabs.overview"),
        t("usage.compactTabs.models"),
      ].map((v,i) => <button key={i} aria-pressed={models === !!i} onClick={() => setModels(!!i)}>{v}</button>)}</div>
        : <h3>{t("usage.title")}</h3>}
      {compact ? ranges :
        <div className="usage-actions">
          <button
            type="button"
            className="usage-currency-btn"
            title={t("usage.currency.switchTitle", {
              currency: currency === "CNY" ? t("usage.currency.cnyName") : t("usage.currency.usdName"),
            })}
            onClick={toggleCurrency}
          >
            {currency === "CNY" ? "¥ CNY" : "$ USD"}
          </button>
          <button className="usage-icon" title={t("usage.refreshTitle")} onClick={() => setRefresh(refresh+1)}><IconRefresh size={15} /></button>
        </div>}
    </div>
    {!compact && effectiveMilestones && (
      <TokenBadgeWall data={effectiveMilestones} onOpenBadge={handleOpenBadge} />
    )}
    {!compact && ranges}
    {custom && <div className="usage-dates"><input type="date" aria-label={t("usage.dateRange.startAria")} value={start} onChange={e => { setStart(e.target.value); setPage(0); }} /> {t("usage.dateRange.to")} <input type="date" aria-label={t("usage.dateRange.endAria")} value={end} onChange={e => { setEnd(e.target.value); setPage(0); }} /></div>}
    {result && error && <p className="usage-error" role="alert">{error}</p>}
    {!result ? <p role="status">{error || t("usage.loading")}</p> : !count ? <p>{t("usage.empty")}</p> : compact && models ?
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
      {compact ? <div className="usage-heat" key={`${period}-${refresh}-${heatDays}`} data-days={heatDays} aria-label={t("usage.trend.heatAria", { days: heatDays })}>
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
          return <i key={key} title={`${key} · ${n.toLocaleString(i18n.language)} Token`} style={cellStyle} />;
        })}
      </div> : <>
        <div className="usage-line"><strong>{t("usage.trend.title", { unit: trendUnit })}</strong>
          <div className="usage-switch"><button aria-pressed={by === "botId"} onClick={() => setBy("botId")}>{t("usage.trend.byBot")}</button><button aria-pressed={by === "model"} onClick={() => setBy("model")}>{t("usage.trend.byModel")}</button></div>
        </div>
        <div className="usage-chart" key={`${period}-${by}-${refresh}`}>{bars.map(({date, values, sum: n},i) => {
          const axis = hourly
            ? t("usage.axis.hour", { value: date.getHours() })
            : yearly
              ? t("usage.axis.year", { value: date.getFullYear() })
              : monthly
                ? t("usage.axis.month", { value: date.getMonth() + 1 })
                : t("usage.axis.monthDay", { month: date.getMonth() + 1, day: date.getDate() });
          const tooltip = values.map((value,j) => value ? `${j === 4 ? t("usage.ranking.other") : label(by,top[j])}: ${value.toLocaleString(i18n.language)}` : "").filter(Boolean);
          return <div key={i} title={[`${hourly ? date.toLocaleString(i18n.language) : bucket(date)} · ${n.toLocaleString(i18n.language)} Token`,...tooltip].join("\n")}>
            <span
              className="usage-bar-stack"
              style={{ "--usage-delay": `${Math.round(i * chartStagger)}ms` } as CSSProperties}
            >
              {values.map((v,j) => <i key={j} style={{ height: `${100*v/max}%`, background: palette[j] }} />)}
            </span>
            {i % Math.ceil(bars.length/7) === 0 && <small>{axis}</small>}
          </div>;
        })}</div>
        <div className="usage-legend">{ranks[by].slice(0,5).map(([name],i) => <span key={name}><i style={{ background: palette[i] }} />{i === 4 ? t("usage.ranking.other") : label(by,name)}</span>)}</div>
        <div className="usage-ranks">{renderRank("botId")}{renderRank("model")}</div>
        <div className="usage-line"><strong>{t("usage.details.title")}</strong><div className="usage-pages">
          <button type="button" className="usage-icon" title={t("usage.details.prevPage")} disabled={!page} onClick={() => setPage(page-1)}><IconChevronLeft size={14} /></button>
          {page+1} / {Math.ceil(count/20)}<button type="button" className="usage-icon" title={t("usage.details.nextPage")} disabled={(page+1)*20 >= count} onClick={() => setPage(page+1)}><IconChevronRight size={14} /></button>
        </div></div>
        <div className={`usage-table${loading ? " is-loading" : ""}`} aria-busy={loading}><table><thead><tr>{tableColumns.map((h, idx) => <th key={idx}>{h}</th>)}</tr></thead>
          <tbody>{result.details.map((r,i) => <tr key={i}><td>{new Date(r.at).toLocaleString(i18n.language)}</td><td title={r.channelId}>{label("botId",r.botId)}<small>{channels?.find(c => c.id === r.channelId)?.name ?? r.channelId}</small></td>
            <td title={r.model}>{r.model}<small>{r.runtime}</small></td><td>{r.input.toLocaleString(i18n.language)}</td><td>{r.cached?.toLocaleString(i18n.language) ?? "—"}</td><td>{r.output.toLocaleString(i18n.language)}</td><td>{total(r).toLocaleString(i18n.language)}</td><td title={r.costUsd != null ? t("usage.cost.tablePricedTitle") : t("usage.cost.tableUnpricedTitle")}>{r.costUsd != null ? formatCostAmount(r.costUsd, currency, usdToCnyRate) : "—"}</td></tr>)}</tbody>
        </table></div>
        <small>{t("usage.footnote")}</small>
      </>}
    </>}
    {compact && <div className="usage-line usage-foot">
      <small>{!!count && (models
        ? t("usage.compactFoot.models", { days: Math.min(Math.max(span,7),30), period: t(`usage.periods.${period}`) })
        : t("usage.compactFoot.overview", { avg: format(sum / days.size) }))}</small>
      <div className="usage-line">
        {effectiveMilestones && (
          <TokenBadgeCompactPill data={effectiveMilestones} onOpenBadge={handleOpenBadge} />
        )}
        <button className="usage-all" onClick={onOpen}>{t("usage.compactFoot.openAll")} <IconChevronRight size={12} /></button>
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
