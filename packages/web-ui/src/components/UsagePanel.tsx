import {
  buildTokenMilestones,
  UNREPORTED_MODEL_MARKER,
  type BotConfig,
  type ChannelRecord,
  type CostCurrency,
  type TokenMilestoneId,
  type TokenMilestonesResponse,
  type UsageResponse,
  type UsageRow,
  type UsageScope,
  type ExternalUsageScanStatus,
} from "@haoagent/shared";
import { useEffect, useId, useMemo, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { i18n } from "../i18n/index.js";
import { api } from "../api.js";
import {
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconChevronUp,
  IconClose,
  IconRefresh,
} from "../icons.js";
import { DateRangePicker } from "./DateRangePicker.js";
import { FormSelect, type InspectorSelectOption } from "./InspectorSelect.js";
import { TokenBadgeMedal } from "./TokenBadgeArt.js";
import { TokenBadgeModal } from "./TokenBadgeModal.js";
import { TokenBadgeCompactPill, TokenBadgeWall } from "./TokenBadgeWall.js";
import { getMilestoneTexts } from "./milestone-labels.js";
import { formatCompactCnTokens } from "./token-badge-export.js";
import {
  FALLBACK_USD_TO_CNY_RATE,
  formatCostAmount,
  useCostCurrency,
} from "../session-stats.js";
import "./usage.css";

const format = (n: number) =>
  new Intl.NumberFormat(i18n.language, { notation: "compact", maximumFractionDigits: 1 }).format(n);
const total = (r: UsageRow) => r.input + r.output;
const day = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const shift = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
type UsagePeriod = "24h" | "7d" | "30d" | "12w" | "12m" | "all" | "custom";
const ALL_PERIODS: UsagePeriod[] = ["24h", "7d", "30d", "12w", "12m", "all", "custom"];
const COMPACT_PERIODS: UsagePeriod[] = ["all", "30d", "7d"];
const palette = [
  "var(--blue)",
  "var(--color-timeline-spine)",
  "var(--text-2)",
  "var(--amber)",
  "var(--muted)",
];
type Dimension = "model" | "botId" | "projectKey";

function dimValue(row: UsageRow, by: Dimension): string {
  if (by === "projectKey") return row.projectKey ?? "";
  return row[by];
}

function ranking(rows: UsageRow[], by: Dimension) {
  const sums = new Map<string, number>();
  for (const row of rows) {
    const key = dimValue(row, by);
    if (!key) continue;
    sums.set(key, (sums.get(key) ?? 0) + total(row));
  }
  return [...sums].sort((a, b) => b[1] - a[1]);
}

const modelColors = [
  "var(--color-usage-leaf)",
  "var(--color-usage-orange)",
  "var(--color-usage-jade)",
  "var(--color-usage-iris)",
  "var(--color-usage-heat)",
  "var(--color-timeline-spine)",
];

function costSums(rows: UsageRow[], by: Dimension) {
  const sums = new Map<string, { costUsd: number; hasPriced: boolean }>();
  for (const row of rows) {
    const key = dimValue(row, by);
    if (!key) continue;
    const entry = sums.get(key) ?? { costUsd: 0, hasPriced: false };
    if (typeof row.costUsd === "number" && Number.isFinite(row.costUsd)) {
      entry.costUsd += row.costUsd;
      entry.hasPriced = true;
    }
    sums.set(key, entry);
  }
  return sums;
}

export function buildUsageQueryParams(args: {
  from?: string;
  to?: string;
  compact?: boolean;
  page?: number;
  botFilter?: string;
  modelFilter?: string;
  scope?: UsageScope;
  sourceFilter?: string;
  projectFilter?: string;
}): URLSearchParams {
  const params = new URLSearchParams();
  if (args.from) params.set("from", args.from);
  if (args.to) params.set("to", args.to);
  if (args.compact) {
    params.set("scope", args.scope ?? "all");
  } else {
    params.set("page", String(args.page ?? 0));
    if (args.scope) params.set("scope", args.scope);
    if (args.botFilter) params.set("botId", args.botFilter);
    if (args.modelFilter) params.set("model", args.modelFilter);
    if (args.sourceFilter) params.set("source", args.sourceFilter);
    if (args.projectFilter) params.set("project", args.projectFilter);
  }
  return params;
}

export function buildUsageFilterOptions(
  facetValues: string[],
  activeValue: string,
  formatLabel: (value: string) => string,
  allLabel: string
): InspectorSelectOption[] {
  const values: string[] = [];
  const seen = new Set<string>();
  const add = (v: string) => {
    if (!v || seen.has(v)) return;
    seen.add(v);
    values.push(v);
  };
  for (const v of facetValues) add(v);
  if (activeValue) add(activeValue);
  return [
    { value: "", label: allLabel },
    ...values.map((value) => {
      const label = formatLabel(value);
      return {
        value,
        label,
        keywords: label !== value ? `${label} ${value}` : value,
      };
    }),
  ];
}

export function computeUsageLastPage(
  data: Pick<UsageResponse, "rows" | "total">,
  pageSize = 20
): number {
  const recordTotal =
    typeof data.total === "number" && Number.isFinite(data.total)
      ? data.total
      : data.rows.reduce((n, row) => n + row.records, 0);
  return Math.max(0, Math.ceil(recordTotal / pageSize) - 1);
}

export function UsageMilestoneCard({
  data,
  expanded,
  onToggleExpanded,
  onOpenBadge,
}: {
  data: TokenMilestonesResponse;
  expanded: boolean;
  onToggleExpanded: () => void;
  onOpenBadge: (id: TokenMilestoneId) => void;
}) {
  const { t } = useTranslation("accounts");
  const wallId = useId();
  const milestones = useMemo(() => buildTokenMilestones(data.totalTokens), [data.totalTokens]);
  const unlockedCount = data.milestones.filter((m) => m.unlocked).length;
  const nextLocked = milestones.find(
    (def) => !data.milestones.some((m) => m.id === def.id && m.unlocked)
  );
  const nextPct = nextLocked
    ? Math.max(0, Math.min(100, (data.totalTokens / nextLocked.threshold) * 100))
    : 100;
  const nextRemaining = nextLocked ? Math.max(0, nextLocked.threshold - data.totalTokens) : 0;
  const previewId: TokenMilestoneId = nextLocked?.id ?? data.highestUnlockedId ?? "1m";

  return (
    <div className="usage-milestone-section">
      <div className={`usage-milestone-strip${expanded ? " is-expanded" : ""}`}>
        <button
          type="button"
          className="usage-milestone-medal-btn"
          title={t("usage.milestones.title")}
          aria-label={t("usage.milestones.title")}
          onClick={() => onOpenBadge(data.highestUnlockedId ?? previewId)}
        >
          <TokenBadgeMedal tierId={data.highestUnlockedId ?? previewId} size={32} />
        </button>

        <div className="usage-milestone-body">
          <div className="usage-milestone-meta">
            <strong>{t("usage.milestones.title")}</strong>
            <span className="usage-milestone-count">
              {t("usage.milestones.count", {
                unlocked: unlockedCount,
                total: milestones.length,
              })}
            </span>
            <small className="usage-milestone-hint">
              {t("usage.milestones.internalOnlyNote")}
            </small>
            <small className="usage-milestone-hint">
              {nextLocked
                ? t("usage.milestones.nextHint", {
                    target: getMilestoneTexts(nextLocked.id).shortValue,
                    remaining: formatCompactCnTokens(nextRemaining),
                  })
                : t("usage.milestones.allDone", {
                    total: formatCompactCnTokens(data.totalTokens),
                  })}
            </small>
          </div>
          <div className="usage-milestone-progress-row">
            <div
              className="usage-milestone-progress"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(nextPct)}
              aria-label={t("usage.milestones.progressAria", { pct: nextPct.toFixed(1) })}
            >
              <i style={{ width: `${nextPct}%` }} />
            </div>
            <span className="usage-milestone-pct">{nextPct.toFixed(1)}%</span>
          </div>
        </div>

        <button
          type="button"
          className="usage-milestone-toggle"
          aria-expanded={expanded}
          aria-controls={wallId}
          onClick={onToggleExpanded}
        >
          <span>
            {expanded ? t("usage.milestones.collapse") : t("usage.milestones.expand")}
          </span>
          {expanded ? <IconChevronUp size={13} /> : <IconChevronDown size={13} />}
        </button>
      </div>

      {expanded && (
        <div id={wallId} className="usage-milestone-wall">
          <TokenBadgeWall data={data} onOpenBadge={onOpenBadge} />
        </div>
      )}
    </div>
  );
}

export function UsageFilterChips({
  botFilter,
  modelFilter,
  sourceFilter = "",
  projectFilter = "",
  botLabel,
  sourceLabel = (s) => s,
  projectLabel = (p) => p,
  onClearBot,
  onClearModel,
  onClearSource,
  onClearProject,
  onClearAll,
}: {
  botFilter: string;
  modelFilter: string;
  sourceFilter?: string;
  projectFilter?: string;
  botLabel: (botId: string) => string;
  sourceLabel?: (source: string) => string;
  projectLabel?: (projectKey: string) => string;
  onClearBot: () => void;
  onClearModel: () => void;
  onClearSource?: () => void;
  onClearProject?: () => void;
  onClearAll: () => void;
}) {
  const { t } = useTranslation("accounts");
  if (!botFilter && !modelFilter && !sourceFilter && !projectFilter) return null;
  const resolvedBot = botFilter ? botLabel(botFilter) : "";
  const resolvedSource = sourceFilter ? sourceLabel(sourceFilter) : "";
  const resolvedProject = projectFilter ? projectLabel(projectFilter) : "";

  return (
    <div className="usage-active-filters" role="region" aria-label={t("usage.filter.activeAria")}>
      {sourceFilter && onClearSource && (
        <button
          type="button"
          className="usage-filter-chip"
          onClick={onClearSource}
          aria-label={t("usage.filter.removeSourceAria", { name: resolvedSource })}
          title={t("usage.filter.removeSourceAria", { name: resolvedSource })}
        >
          <span>{t("usage.filter.sourceChip", { name: resolvedSource })}</span>
          <IconClose size={12} />
        </button>
      )}
      {projectFilter && onClearProject && (
        <button
          type="button"
          className="usage-filter-chip"
          onClick={onClearProject}
          aria-label={t("usage.filter.removeProjectAria", { name: resolvedProject })}
          title={t("usage.filter.removeProjectAria", { name: resolvedProject })}
        >
          <span>{t("usage.filter.projectChip", { name: resolvedProject })}</span>
          <IconClose size={12} />
        </button>
      )}
      {botFilter && (
        <button
          type="button"
          className="usage-filter-chip"
          onClick={onClearBot}
          aria-label={t("usage.filter.removeBotAria", { name: resolvedBot })}
          title={t("usage.filter.removeBotAria", { name: resolvedBot })}
        >
          <span>{t("usage.filter.botChip", { name: resolvedBot })}</span>
          <IconClose size={12} />
        </button>
      )}
      {modelFilter && (
        <button
          type="button"
          className="usage-filter-chip"
          onClick={onClearModel}
          aria-label={t("usage.filter.removeModelAria", { name: modelFilter })}
          title={t("usage.filter.removeModelAria", { name: modelFilter })}
        >
          <span>{t("usage.filter.modelChip", { name: modelFilter })}</span>
          <IconClose size={12} />
        </button>
      )}
      <button type="button" className="usage-filter-clear" onClick={onClearAll}>
        {t("usage.filter.clear")}
      </button>
    </div>
  );
}

function ModelBreakdown({
  rows,
  ranks,
  sum,
  last,
  span,
  animKey,
  currency,
  usdToCnyRate,
}: {
  rows: UsageRow[];
  ranks: [string, number][];
  sum: number;
  last: Date;
  span: number;
  animKey: string;
  currency: CostCurrency;
  usdToCnyRate: number;
}) {
  const { t } = useTranslation("accounts");
  const [expanded, setExpanded] = useState(false);
  const series = ranks.map(([name, value], i) => ({
    name,
    value,
    output: 0,
    costUsd: 0,
    hasPriced: false,
    color: modelColors[i % modelColors.length],
  }));
  const models = new Map(series.map((model) => [model.name, model]));
  const bars = Array.from({ length: Math.min(30, Math.max(7, span)) }, (_, i) => ({
    date: shift(last, -i),
    sum: 0,
    values: new Map<string, number>(),
  })).reverse();
  const dates = new Map(bars.map((bar) => [day(bar.date), bar]));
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
  const peak = Math.max(1, ...bars.map((bar) => bar.sum));
  const unit = 10 ** Math.floor(Math.log10(peak / 4)) / 2;
  const max = Math.ceil(peak / (4 * unit)) * 4 * unit;
  const labels = new Set(Array.from({ length: 5 }, (_, i) => Math.round((i * (bars.length - 1)) / 4)));
  const stagger = bars.length > 1 ? 200 / (bars.length - 1) : 0;
  return (
    <>
      <div className="usage-trend" aria-label={t("usage.trend.dailyAria", { days: bars.length })}>
        <div className="usage-scale">
          {[4, 3, 2, 1, 0].map((i) => (
            <small key={i}>{format((max * i) / 4)}</small>
          ))}
        </div>
        <div className="usage-columns" key={animKey}>
          {bars.map(({ date, sum: barSum, values }, i) => (
            <div
              key={day(date)}
              title={[
                `${day(date)} · ${format(barSum)} Token`,
                ...[...values].map(([name, n]) => `${name}: ${format(n)}`),
              ].join("\n")}
            >
              <span
                className="usage-bar-stack"
                style={{ "--usage-delay": `${Math.round(i * stagger)}ms` } as CSSProperties}
              >
                {series.map(({ name, color }) =>
                  values.get(name) ? (
                    <i
                      key={name}
                      style={{ height: `${(100 * values.get(name)!) / max}%`, background: color }}
                    />
                  ) : null
                )}
              </span>
              {labels.has(i) && (
                <small>
                  {t("usage.axis.monthDay", { month: date.getMonth() + 1, day: date.getDate() })}
                </small>
              )}
            </div>
          ))}
        </div>
      </div>
      <div className="usage-models">
        <div className={`usage-models-list${expanded ? " expanded" : ""}`}>
          {series.slice(0, expanded ? undefined : 6).map(({ name, value, output, costUsd, hasPriced, color }) => {
            const costLabel = hasPriced ? formatCostAmount(costUsd, currency, usdToCnyRate) : null;
            const title = costLabel
              ? t("usage.models.tooltipWithCost", {
                  name,
                  input: format(value - output),
                  output: format(output),
                  cost: costLabel,
                })
              : t("usage.models.tooltip", {
                  name,
                  input: format(value - output),
                  output: format(output),
                });
            return (
              <div key={name} title={title}>
                <i style={{ background: color }} />
                <span>{name}</span>
                <small>
                  {costLabel ? `${costLabel} · ` : ""}
                  {format(value - output)} in · {format(output)} out
                </small>
                <span>{((100 * value) / (sum || 1)).toFixed(1)}%</span>
              </div>
            );
          })}
        </div>
        {series.length > 6 && (
          <button className="usage-all" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded
              ? t("usage.models.collapse")
              : t("usage.models.showMore", { count: series.length - 6 })}
          </button>
        )}
      </div>
    </>
  );
}

type CompactSessionMetricKey =
  | "usage.metrics.sessionsTooltipAll"
  | "usage.metrics.sessionsTooltipAllNoDaily"
  | "usage.metrics.sessionsTooltipInternal"
  | "usage.metrics.sessionsTooltipDailyOnly";

export function resolveCompactSessionMetric(
  result: Pick<UsageResponse, "rows" | "sessionCounts"> | undefined,
  t: (key: CompactSessionMetricKey, opts?: Record<string, string | number>) => string,
  locale: string
): { value: string; title: string } {
  const counts = result?.sessionCounts;
  if (counts) {
    const totalSessions = counts.internal + counts.external;
    if (totalSessions === 0 && counts.hasDailyAggregates) {
      return {
        value: "—",
        title: t("usage.metrics.sessionsTooltipDailyOnly"),
      };
    }
    const title =
      counts.external > 0 || counts.hasDailyAggregates
        ? t(
            counts.hasDailyAggregates
              ? "usage.metrics.sessionsTooltipAllNoDaily"
              : "usage.metrics.sessionsTooltipAll",
            {
              internal: counts.internal.toLocaleString(locale),
              external: counts.external.toLocaleString(locale),
              sources: counts.sources.toLocaleString(locale),
            }
          )
        : t("usage.metrics.sessionsTooltipInternal", {
            internal: counts.internal.toLocaleString(locale),
          });
    return {
      value: totalSessions.toLocaleString(locale),
      title,
    };
  }
  const rows = result?.rows ?? [];
  const internalDistinct = new Set(
    rows.filter((r) => r.origin !== "external" && r.channelId).map((r) => r.channelId)
  ).size;
  return {
    value: internalDistinct.toLocaleString(locale),
    title: t("usage.metrics.sessionsTooltipInternal", {
      internal: internalDistinct.toLocaleString(locale),
    }),
  };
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
  const [scope, setScope] = useState<UsageScope>("all");
  const [by, setBy] = useState<Dimension>("model");
  const [botFilter, setBotFilter] = useState("");
  const [modelFilter, setModelFilter] = useState("");
  const [sourceFilter, setSourceFilter] = useState("");
  const [projectFilter, setProjectFilter] = useState("");
  const [scanStatus, setScanStatus] = useState<ExternalUsageScanStatus | null>(null);
  const [scanningManual, setScanningManual] = useState(false);
  const [badgesExpanded, setBadgesExpanded] = useState(false);
  const [models, setModels] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<UsageResponse>();
  const [localMilestones, setLocalMilestones] = useState<TokenMilestonesResponse | null>(null);
  const [localBadgeId, setLocalBadgeId] = useState<TokenMilestoneId | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [currency, toggleCurrency] = useCostCurrency();
  const custom = period === "custom";
  const hourly = period === "24h";
  const now = new Date();
  const first = custom
    ? new Date(`${start}T00:00:00`)
    : hourly
      ? new Date(now.getTime() - 86400000)
      : period === "12m"
        ? new Date(now.getFullYear(), now.getMonth() - 11, 1)
        : shift(now, period === "12w" ? -83 : 1 - (period === "30d" ? 30 : 7));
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
    const params = buildUsageQueryParams({
      from,
      to,
      compact,
      page,
      scope,
      botFilter,
      modelFilter,
      sourceFilter,
      projectFilter,
    });
    api
      .usage(params)
      .then((data) => {
        if (cancelled) return;
        if (!compact) {
          // A shrinking range or tighter filter can leave the current page past the end.
          const lastPage = computeUsageLastPage(data);
          if (page > lastPage) {
            setPage(lastPage);
            return;
          }
          if (data.externalScan) setScanStatus(data.externalScan);
        }
        setResult(data);
        setLoading(false);
      })
      .catch(() => {
        if (!cancelled) {
          setError(t("usage.loadError"));
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [period, start, end, compact, page, refresh, scope, botFilter, modelFilter, sourceFilter, projectFilter, t]);

  useEffect(() => {
    if (milestones) return;
    let cancelled = false;
    api
      .usageMilestones()
      .then((data) => {
        if (!cancelled) setLocalMilestones(data);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [milestones, refresh]);

  const effectiveMilestones = milestones ?? localMilestones ?? null;
  const handleOpenBadge = (id: TokenMilestoneId) => {
    if (onOpenBadge) onOpenBadge(id, effectiveMilestones ?? undefined);
    else setLocalBadgeId(id);
  };

  const rows = result?.rows ?? [];
  const usdToCnyRate = result?.usdToCnyRate ?? FALLBACK_USD_TO_CNY_RATE;
  const count = rows.reduce((n, r) => n + r.records, 0);
  const totalDetails =
    typeof result?.total === "number" && Number.isFinite(result.total) ? result.total : count;
  const sum = rows.reduce((n, r) => n + total(r), 0);
  const output = rows.reduce((n, r) => n + r.output, 0);
  const known = rows.reduce((n, r) => n + (r.cached === null ? 0 : r.input), 0);
  const hits = rows.reduce((n, r) => n + (r.cached ?? 0), 0);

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
  const peak = [...hours].sort((a, b) => b[1] - a[1])[0]?.[0];
  const peakLabel =
    peak == null
      ? "—"
      : peak === 12
        ? t("usage.peak.noon")
        : peak === 0
          ? t("usage.peak.midnight")
          : peak < 12
            ? t("usage.peak.am", { hour: peak })
            : t("usage.peak.pm", { hour: peak % 12 });

  const isScanning = scanningManual || Boolean(scanStatus?.scanning);
  const handleManualScan = async () => {
    if (isScanning) return;
    setScanningManual(true);
    try {
      const next = await api.scanExternalUsage();
      setScanStatus(next);
      if (next.error) {
        onToast?.(t("usage.external.scanError", { error: next.error }));
      } else {
        const totalExt = Object.values(next.sources ?? {}).reduce((n, s) => n + (s.records > 0 ? s.records : 0), 0);
        onToast?.(t("usage.external.scanDone", { count: totalExt }));
      }
      setRefresh((v) => v + 1);
    } catch {
      setError(t("usage.loadError"));
    } finally {
      setScanningManual(false);
    }
  };

  const projectNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of result?.facets?.projects ?? []) {
      if (p.key) map.set(p.key, p.name || p.key);
    }
    for (const r of rows) {
      if (r.projectKey && !map.has(r.projectKey)) {
        map.set(r.projectKey, r.projectName || r.projectKey);
      }
    }
    return map;
  }, [result?.facets?.projects, rows]);

  const sourceLabel = (src: string): string => {
    switch (src) {
      case "haoagent":
        return t("usage.sources.haoagent");
      case "claude":
        return t("usage.sources.claude");
      case "codex":
        return t("usage.sources.codex");
      case "opencode":
        return t("usage.sources.opencode");
      case "dsh":
        return t("usage.sources.dsh");
      case "antigravity":
        return t("usage.sources.antigravity");
      default:
        return src;
    }
  };

  const ranks = {
    botId: ranking(rows, "botId"),
    model: ranking(rows, "model"),
    projectKey: ranking(rows, "projectKey"),
  };
  const costsByDim = {
    botId: costSums(rows, "botId"),
    model: costSums(rows, "model"),
    projectKey: costSums(rows, "projectKey"),
  };
  const label = (key: Dimension, value: string) => {
    if (key === "model") return value;
    if (key === "projectKey") return projectNames.get(value) ?? value;
    return bots.find((b) => b.id === value)?.name ?? value;
  };

  const hasActiveFilter = Boolean(!compact && (botFilter || modelFilter || sourceFilter || projectFilter));
  const facetBots = result?.facets?.bots ?? ranks.botId.map(([id]) => id);
  const facetModels = result?.facets?.models ?? ranks.model.map(([m]) => m);
  const facetSources = result?.facets?.sources ?? [];
  const facetProjects = result?.facets?.projects ?? [];
  const botOptions = buildUsageFilterOptions(
    facetBots,
    botFilter,
    (id) => label("botId", id),
    t("usage.filter.allBots")
  );
  const modelOptions = buildUsageFilterOptions(
    facetModels,
    modelFilter,
    (m) => m,
    t("usage.filter.allModels")
  );
  const sourceOptions = buildUsageFilterOptions(
    facetSources,
    sourceFilter,
    sourceLabel,
    t("usage.filter.allSources")
  );
  const projectOptions = buildUsageFilterOptions(
    facetProjects.map((p) => p.key),
    projectFilter,
    (k) => projectNames.get(k) ?? k,
    t("usage.filter.allProjects")
  );

  const handleSelectScope = (next: UsageScope) => {
    setScope(next);
    if (next === "external") setBotFilter("");
    if (next === "internal") setSourceFilter("");
    setPage(0);
  };
  const handleSelectBot = (next: string) => {
    setBotFilter(next);
    setPage(0);
  };
  const handleSelectModel = (next: string) => {
    setModelFilter(next);
    setPage(0);
  };
  const handleSelectSource = (next: string) => {
    setSourceFilter(next);
    if (next && next !== "haoagent") setBotFilter("");
    setPage(0);
  };
  const handleSelectProject = (next: string) => {
    setProjectFilter(next);
    setPage(0);
  };
  const handleClearFilters = () => {
    setBotFilter("");
    setModelFilter("");
    setSourceFilter("");
    setProjectFilter("");
    setPage(0);
  };
  const handleToggleRankFilter = (key: Dimension, value: string) => {
    if (compact) return;
    if (key === "botId") {
      setBotFilter((prev) => (prev === value ? "" : value));
    } else if (key === "projectKey") {
      setProjectFilter((prev) => (prev === value ? "" : value));
    } else {
      setModelFilter((prev) => (prev === value ? "" : value));
    }
    setPage(0);
  };

  const compactSessionMetric = compact
    ? resolveCompactSessionMetric(
        result,
        (key, opts) =>
          key === "usage.metrics.sessionsTooltipDailyOnly"
            ? t(key)
            : key === "usage.metrics.sessionsTooltipInternal"
              ? t(key, { internal: opts?.internal ?? 0 })
              : t(key, {
                  internal: opts?.internal ?? 0,
                  external: opts?.external ?? 0,
                  sources: opts?.sources ?? 0,
                }),
        i18n.language
      )
    : null;

  const metrics: Array<{ label: string; value: string | number; title?: string; isCost?: boolean }> =
    compact
      ? [
          {
            label: t("usage.metrics.sessions"),
            value: compactSessionMetric!.value,
            title: compactSessionMetric!.title,
          },
          {
            label: t("usage.metrics.officialCost"),
            value: formattedTotalCost,
            title: costTooltip,
            isCost: true,
          },
          {
            label: t("usage.metrics.totalTokens"),
            value: format(sum),
            title: `${format(sum)} Token`,
          },
          { label: t("usage.metrics.activeDays"), value: days.size },
          { label: t("usage.metrics.peakHour"), value: peakLabel },
          { label: t("usage.metrics.topModel"), value: ranks.model[0]?.[0] ?? "—" },
        ]
      : [
          {
            label: t("usage.metrics.totalTokens"),
            value: format(sum),
            title: `${format(sum)} Token`,
          },
          {
            label: t("usage.metrics.officialCost"),
            value: formattedTotalCost,
            title: costTooltip,
            isCost: true,
          },
          {
            label: t("usage.metrics.cacheHitRate"),
            value: known ? `${((100 * hits) / known).toFixed(1)}%` : "—",
          },
          {
            label: t("usage.metrics.output"),
            value: format(output),
            title: `${format(output)} Token`
          },
          { label: t("usage.metrics.records"), value: totalDetails.toLocaleString(i18n.language) },
        ];

  const renderRank = (key: Dimension) => {
    const activeVal = key === "botId" ? botFilter : key === "projectKey" ? projectFilter : modelFilter;
    const rankTitleLabel =
      key === "model"
        ? t("usage.ranking.model")
        : key === "projectKey"
          ? t("usage.ranking.project")
          : t("usage.ranking.bot");
    return (
      <section className={`usage-ranking${!compact ? " usage-card usage-card-rank" : ""}`} key={key}>
        {!compact && (
          <div className="usage-rank-head">
            <strong>
              {rankTitleLabel} · {ranks[key].length}
            </strong>
          </div>
        )}
        <div className="usage-rank-list">
          {ranks[key].map(([name, n], i) => {
            const costEntry = costsByDim[key].get(name);
            const costStr = costEntry?.hasPriced
              ? formatCostAmount(costEntry.costUsd, currency, usdToCnyRate)
              : null;
            const displayName = label(key, name);
            const isActive = !compact && activeVal === name;
            const baseTitle = costStr
              ? t("usage.ranking.tooltipWithCost", {
                  name: displayName,
                  tokens: format(n),
                  cost: costStr,
                })
              : t("usage.ranking.tooltip", {
                  name: displayName,
                  tokens: format(n),
                });
            const rankTitle = compact
              ? baseTitle
              : `${baseTitle}\n${isActive ? t("usage.ranking.clearHint") : t("usage.ranking.filterHint")}`;
            const pct = (100 * n) / (sum || 1);
            const content = (
              <>
                <span>{displayName}</span>
                <b className="usage-rank-val">
                  {costStr && <em className="usage-rank-cost">{costStr}</em>}
                  {format(n)}
                </b>
                <small>{pct.toFixed(1)}%</small>
                <div className="usage-rank-track">
                  <i style={{ width: `${pct}%`, background: palette[Math.min(i, 4)] }} />
                </div>
              </>
            );
            if (compact) {
              return (
                <div key={name} className="usage-rank" title={rankTitle}>
                  {content}
                </div>
              );
            }
            return (
              <button
                key={name}
                type="button"
                className={`usage-rank usage-rank-btn${isActive ? " is-active" : ""}`}
                aria-pressed={isActive}
                title={rankTitle}
                onClick={() => handleToggleRankFilter(key, name)}
              >
                {content}
              </button>
            );
          })}
        </div>
      </section>
    );
  };

  const firstDay = period === "all" ? new Date(rows[0]?.at ?? now) : first;
  const span = Math.round((+shift(last, 0) - +shift(firstDay, 0)) / 86400000) + 1;
  const monthly = !hourly && span > 100;
  const monthlySlots =
    (last.getFullYear() - firstDay.getFullYear()) * 12 +
    last.getMonth() -
    firstDay.getMonth() +
    1;
  const yearly = monthly && monthlySlots > 120;
  const slots = hourly
    ? 25
    : yearly
      ? last.getFullYear() - firstDay.getFullYear() + 1
      : monthly
        ? monthlySlots
        : span;
  const hourKey = (d: Date) => `${day(d)}T${String(d.getHours()).padStart(2, "0")}`;
  const bucket = (d: Date) =>
    hourly ? hourKey(d) : yearly ? day(d).slice(0, 4) : monthly ? day(d).slice(0, 7) : day(d).slice(0, 10);
  // When the range exceeds the bar budget, drop the oldest buckets instead of the newest.
  const visible = Math.max(0, Math.min(120, slots));
  const offset = Math.max(0, slots - visible);
  const bars = Array.from({ length: visible }, (_, i) => {
    const index = offset + i;
    const date = hourly
      ? new Date(+last - (24 - index) * 3600000)
      : yearly
        ? new Date(last.getFullYear() - slots + 1 + index, 0, 1)
        : monthly
          ? new Date(last.getFullYear(), last.getMonth() - slots + 1 + index, 1)
          : shift(firstDay, index);
    return { date, values: [0, 0, 0, 0, 0], sum: 0 };
  });
  const lookup = new Map(bars.map((b) => [bucket(b.date), b]));
  const top = ranks[by].slice(0, 4).map(([k]) => k);
  for (const row of rows) {
    const bar = lookup.get(bucket(new Date(row.at)));
    if (!bar) continue;
    const keyVal = dimValue(row, by);
    const index = keyVal ? top.indexOf(keyVal) : -1;
    bar.values[index < 0 ? 4 : index] += total(row);
    bar.sum += total(row);
  }
  const max = Math.max(1, ...bars.map((b) => b.sum));
  const heatDays = period === "all" ? 182 : span;
  const heatRows = heatDays === 7 ? 1 : heatDays === 30 ? 2 : 7;
  const heatCols = Math.max(1, Math.ceil(heatDays / heatRows));
  const chartStagger = bars.length > 1 ? 220 / (bars.length - 1) : 0;
  const heat = compact
    ? Array.from({ length: heatDays }, (_, i) => {
        const key = day(shift(now, i + 1 - heatDays));
        return { key, n: days.get(key) ?? 0 };
      })
    : [];
  const dailyMax = Math.max(1, ...heat.map((d) => d.n));
  const ranges = (
    <div className="usage-switch">
      {(compact ? COMPACT_PERIODS : ALL_PERIODS).map((v) => (
        <button
          key={v}
          aria-pressed={period === v}
          onClick={() => {
            setPeriod(v);
            setPage(0);
          }}
        >
          {t(`usage.periods.${v}`)}
        </button>
      ))}
    </div>
  );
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
  const totalPages = Math.max(1, Math.ceil(totalDetails / 20));
  const filterControls = (
    <div className="usage-filter-controls">
      {scope !== "internal" && sourceOptions.length > 1 && (
        <FormSelect
          size="sm"
          align="right"
          className="usage-filter-select"
          popoverWidth={200}
          ariaLabel={t("usage.filter.sourceAria")}
          value={sourceFilter}
          options={sourceOptions}
          searchable={false}
          onChange={handleSelectSource}
        />
      )}
      {projectOptions.length > 1 && (
        <FormSelect
          size="sm"
          align="right"
          className="usage-filter-select"
          popoverWidth={260}
          ariaLabel={t("usage.filter.projectAria")}
          value={projectFilter}
          options={projectOptions}
          searchable={projectOptions.length >= 7}
          searchPlaceholder={t("usage.filter.projectSearchPlaceholder")}
          onChange={handleSelectProject}
        />
      )}
      {scope !== "external" && (
        <FormSelect
          size="sm"
          align="right"
          className="usage-filter-select"
          popoverWidth={240}
          ariaLabel={t("usage.filter.botAria")}
          value={botFilter}
          options={botOptions}
          searchable={botOptions.length >= 7}
          onChange={handleSelectBot}
        />
      )}
      <FormSelect
        size="sm"
        align="right"
        className="usage-filter-select usage-filter-select-model"
        popoverWidth={300}
        ariaLabel={t("usage.filter.modelAria")}
        value={modelFilter}
        options={modelOptions}
        searchable={modelOptions.length >= 6}
        searchPlaceholder={t("usage.filter.modelSearchPlaceholder")}
        onChange={handleSelectModel}
      />
    </div>
  );
  const detailsHeader = (showPager: boolean) => (
    <div className="usage-details-head">
      <div className="usage-details-title">
        <strong>{t("usage.details.title")}</strong>
        {totalDetails > 0 && (
          <span className="usage-details-count">
            {t("usage.details.count", { count: totalDetails })}
          </span>
        )}
      </div>
      <div className="usage-details-actions">
        {filterControls}
        {showPager && (
          <div className="usage-pages">
            <button
              type="button"
              className="usage-icon"
              title={t("usage.details.prevPage")}
              aria-label={t("usage.details.prevPage")}
              disabled={!page}
              onClick={() => setPage(page - 1)}
            >
              <IconChevronLeft size={14} />
            </button>
            <span className="usage-page-label">
              {page + 1} / {totalPages}
            </span>
            <button
              type="button"
              className="usage-icon"
              title={t("usage.details.nextPage")}
              aria-label={t("usage.details.nextPage")}
              disabled={(page + 1) * 20 >= totalDetails}
              onClick={() => setPage(page + 1)}
            >
              <IconChevronRight size={14} />
            </button>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div className={`usage-panel ${compact ? "usage-compact" : "settings-section"}`}>
      <div className="usage-line">
        {compact ? (
          <div className="usage-switch">
            {[t("usage.compactTabs.overview"), t("usage.compactTabs.models")].map((v, i) => (
              <button key={i} aria-pressed={models === !!i} onClick={() => setModels(!!i)}>
                {v}
              </button>
            ))}
          </div>
        ) : (
          <h3>{t("usage.title")}</h3>
        )}
        {compact ? (
          ranges
        ) : (
          <div className="usage-actions">
            <button
              type="button"
              className={`usage-rescan-btn${isScanning ? " is-spinning" : ""}`}
              disabled={isScanning}
              title={
                scanStatus?.lastScannedAt
                  ? t("usage.external.lastScanned", {
                      time: new Date(scanStatus.lastScannedAt).toLocaleString(i18n.language),
                    })
                  : t("usage.external.rescan")
              }
              onClick={() => void handleManualScan()}
            >
              <IconRefresh size={13} />
              <span>{isScanning ? t("usage.external.scanning") : t("usage.external.rescan")}</span>
            </button>
            <button
              type="button"
              className="usage-currency-btn"
              title={t("usage.currency.switchTitle", {
                currency:
                  currency === "CNY" ? t("usage.currency.cnyName") : t("usage.currency.usdName"),
              })}
              onClick={toggleCurrency}
            >
              {currency === "CNY" ? "¥ CNY" : "$ USD"}
            </button>
            <button
              type="button"
              className="usage-icon"
              title={t("usage.refreshTitle")}
              aria-label={t("usage.refreshTitle")}
              onClick={() => setRefresh(refresh + 1)}
            >
              <IconRefresh size={15} />
            </button>
          </div>
        )}
      </div>

      {!compact && (
        <div className="usage-toolbar">
          {ranges}
          <div className="usage-switch" role="group" aria-label={t("usage.scope.aria")}>
            {(["all", "internal", "external"] as UsageScope[]).map((s) => (
              <button
                key={s}
                type="button"
                aria-pressed={scope === s}
                onClick={() => handleSelectScope(s)}
              >
                {t(`usage.scope.${s}`)}
              </button>
            ))}
          </div>
        </div>
      )}
      {!compact && (isScanning || scanStatus?.error) && (
        <div className={`usage-scan-status${scanStatus?.error && !isScanning ? " is-error" : ""}`} role="status">
          <span>
            {isScanning
              ? t("usage.external.scanning")
              : t("usage.external.scanError", { error: scanStatus?.error ?? "" })}
          </span>
        </div>
      )}
      {custom && (
        <DateRangePicker
          start={start}
          end={end}
          onChange={(nextStart, nextEnd) => {
            setStart(nextStart);
            setEnd(nextEnd);
            setPage(0);
          }}
        />
      )}

      {!compact && effectiveMilestones && (
        <UsageMilestoneCard
          data={effectiveMilestones}
          expanded={badgesExpanded}
          onToggleExpanded={() => setBadgesExpanded((v) => !v)}
          onOpenBadge={handleOpenBadge}
        />
      )}

      {!compact && hasActiveFilter && (
        <UsageFilterChips
          botFilter={botFilter}
          modelFilter={modelFilter}
          sourceFilter={sourceFilter}
          projectFilter={projectFilter}
          botLabel={(id) => label("botId", id)}
          sourceLabel={sourceLabel}
          projectLabel={(k) => projectNames.get(k) ?? k}
          onClearBot={() => handleSelectBot("")}
          onClearModel={() => handleSelectModel("")}
          onClearSource={() => handleSelectSource("")}
          onClearProject={() => handleSelectProject("")}
          onClearAll={handleClearFilters}
        />
      )}

      {result && error && (
        <p className="usage-error" role="alert">
          {error}
        </p>
      )}

      {!result ? (
        compact ? (
          <p role="status">{error || t("usage.loading")}</p>
        ) : (
          <div className="usage-card usage-state">
            <p role="status">{error || t("usage.loading")}</p>
          </div>
        )
      ) : !count ? (
        compact ? (
          <p>{t("usage.empty")}</p>
        ) : hasActiveFilter ? (
          <section className="usage-card usage-card-details">
            {detailsHeader(false)}
            <div className="usage-filter-empty">
              <p>{t("usage.filter.empty")}</p>
              <button
                type="button"
                className="usage-filter-empty-btn"
                onClick={handleClearFilters}
              >
                {t("usage.filter.clear")}
              </button>
            </div>
          </section>
        ) : scope === "external" ? (
          <div className="usage-card usage-state">
            <p>{isScanning ? t("usage.external.scanning") : t("usage.external.empty")}</p>
            {!isScanning && (
              <div style={{ display: "flex", justifyContent: "center" }}>
                <button
                  type="button"
                  className="usage-filter-empty-btn"
                  onClick={() => void handleManualScan()}
                >
                  {t("usage.external.scanNow")}
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="usage-card usage-state">
            <p>{t("usage.empty")}</p>
          </div>
        )
      ) : compact && models ? (
        <ModelBreakdown
          rows={rows}
          ranks={ranks.model}
          sum={sum}
          span={span}
          last={last}
          animKey={`${period}-${refresh}`}
          currency={currency}
          usdToCnyRate={usdToCnyRate}
        />
      ) : (
        <>
          {compact ? (
            <div className="usage-metrics">
              {metrics.map((m) => (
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
              ))}
            </div>
          ) : (
            <section className="usage-card usage-card-metrics">
              <div className="usage-metrics has-cost">
                {metrics.map((m) => (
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
                ))}
              </div>
            </section>
          )}

          {compact ? (
            <div
              className="usage-heat"
              key={`${period}-${refresh}-${heatDays}`}
              data-days={heatDays}
              aria-label={t("usage.trend.heatAria", { days: heatDays })}
            >
              {heat.map(({ key, n }, i) => {
                const col = Math.floor(i / heatRows);
                const row = i % heatRows;
                const delayMs = heatCols > 1 ? Math.round((col / (heatCols - 1)) * 260 + row * 8) : 0;
                const cellStyle = {
                  "--usage-delay": `${delayMs}ms`,
                  ...(n
                    ? {
                        background: `color-mix(in srgb, var(--color-usage-heat) ${20 + 80 * Math.sqrt(n / dailyMax)}%, var(--usage-cell))`,
                      }
                    : null),
                } as CSSProperties;
                return (
                  <i
                    key={key}
                    title={`${key} · ${format(n)} Token`}
                    style={cellStyle}
                  />
                );
              })}
            </div>
          ) : (
            <>
              <section className="usage-card usage-card-trend">
                <div className="usage-line">
                  <strong>{t("usage.trend.title", { unit: trendUnit })}</strong>
                  <div className="usage-switch">
                    <button aria-pressed={by === "botId"} onClick={() => setBy("botId")}>
                      {t("usage.trend.byBot")}
                    </button>
                    <button aria-pressed={by === "model"} onClick={() => setBy("model")}>
                      {t("usage.trend.byModel")}
                    </button>
                    <button aria-pressed={by === "projectKey"} onClick={() => setBy("projectKey")}>
                      {t("usage.trend.byProject")}
                    </button>
                  </div>
                </div>
                <div
                  className="usage-chart"
                  key={`${period}-${scope}-${by}-${botFilter}-${modelFilter}-${sourceFilter}-${projectFilter}-${refresh}`}
                >
                  {bars.map(({ date, values, sum: n }, i) => {
                    const axis = hourly
                      ? t("usage.axis.hour", { value: date.getHours() })
                      : yearly
                        ? t("usage.axis.year", { value: date.getFullYear() })
                        : monthly
                          ? t("usage.axis.month", { value: date.getMonth() + 1 })
                          : t("usage.axis.monthDay", { month: date.getMonth() + 1, day: date.getDate() });
                    const tooltip = values
                      .map((value, j) =>
                        value
                          ? `${j === 4 ? t("usage.ranking.other") : label(by, top[j])}: ${format(value)}`
                          : ""
                      )
                      .filter(Boolean);
                    return (
                      <div
                        key={i}
                        title={[
                          `${hourly ? date.toLocaleString(i18n.language) : bucket(date)} · ${format(n)} Token`,
                          ...tooltip,
                        ].join("\n")}
                      >
                        <span
                          className="usage-bar-stack"
                          style={{ "--usage-delay": `${Math.round(i * chartStagger)}ms` } as CSSProperties}
                        >
                          {values.map((v, j) => (
                            <i key={j} style={{ height: `${(100 * v) / max}%`, background: palette[j] }} />
                          ))}
                        </span>
                        {i % Math.ceil(bars.length / 7) === 0 && <small>{axis}</small>}
                      </div>
                    );
                  })}
                </div>
                <div className="usage-legend">
                  {ranks[by].slice(0, 5).map(([name], i) => (
                    <span key={name}>
                      <i style={{ background: palette[i] }} />
                      {i === 4 ? t("usage.ranking.other") : label(by, name)}
                    </span>
                  ))}
                </div>
              </section>

              <div className={`usage-ranks${scope === "external" ? " usage-ranks-2" : ""}`}>
                {scope !== "external" && renderRank("botId")}
                {renderRank("model")}
                {renderRank("projectKey")}
              </div>

              <section className="usage-card usage-card-details">
                {detailsHeader(true)}
                <div className={`usage-table${loading ? " is-loading" : ""}`} aria-busy={loading}>
                  <table>
                    <thead>
                      <tr>
                        {tableColumns.map((h, idx) => (
                          <th key={idx}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {result.details.map((r, i) => {
                        const isExternal = r.origin === "external";
                        const extProjectLabel =
                          r.projectName || r.cwd || r.channelId || t("usage.external.unattributed");
                        const extSub = isExternal
                          ? r.source === "dsh" && r.meta
                            ? t("usage.external.dshDailyMeta", {
                                origin:
                                  r.meta === "fold"
                                    ? t("usage.external.originFold")
                                    : t("usage.external.originLedger"),
                              })
                            : r.source === "antigravity" && (r.meta === "app" || r.meta === "cli")
                              ? t("usage.external.antigravityMeta", {
                                  origin:
                                    r.meta === "app"
                                      ? t("usage.external.originApp")
                                      : t("usage.external.originCli"),
                                  project: extProjectLabel,
                                })
                              : extProjectLabel
                          : channels?.find((c) => c.id === r.channelId)?.name ?? r.channelId;
                        return (
                          <tr key={i}>
                            <td>{new Date(r.at).toLocaleString(i18n.language)}</td>
                            <td title={isExternal ? r.cwd || r.channelId : r.channelId}>
                              {isExternal ? sourceLabel(r.source || r.runtime) : label("botId", r.botId)}
                              <small>{extSub}</small>
                            </td>
                            <td title={r.model}>
                              {r.model}
                              <small>{r.runtime}</small>
                            </td>
                            <td>{r.input.toLocaleString(i18n.language)}</td>
                            <td>{r.cached?.toLocaleString(i18n.language) ?? "—"}</td>
                            <td>{r.output.toLocaleString(i18n.language)}</td>
                            <td>{total(r).toLocaleString(i18n.language)}</td>
                            <td
                              title={
                                r.costUsd != null
                                  ? t("usage.cost.tablePricedTitle")
                                  : t("usage.cost.tableUnpricedTitle")
                              }
                            >
                              {r.costUsd != null
                                ? formatCostAmount(r.costUsd, currency, usdToCnyRate)
                                : "—"}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <small className="usage-footnote">{t("usage.footnote")}</small>
              </section>
            </>
          )}
        </>
      )}

      {compact && (
        <div className="usage-line usage-foot">
          <small>
            {!!count &&
              (models
                ? t("usage.compactFoot.models", {
                    days: Math.min(Math.max(span, 7), 30),
                    period: t(`usage.periods.${period}`),
                  })
                : t("usage.compactFoot.overview", { avg: format(sum / days.size) }))}
          </small>
          <div className="usage-line">
            {effectiveMilestones && (
              <TokenBadgeCompactPill data={effectiveMilestones} onOpenBadge={handleOpenBadge} />
            )}
            <button className="usage-all" onClick={onOpen}>
              {t("usage.compactFoot.openAll")} <IconChevronRight size={12} />
            </button>
          </div>
        </div>
      )}

      {!onOpenBadge && localBadgeId && effectiveMilestones && (
        <TokenBadgeModal
          data={effectiveMilestones}
          milestoneId={localBadgeId}
          onSelectMilestone={setLocalBadgeId}
          onClose={() => setLocalBadgeId(null)}
          onToast={onToast}
        />
      )}
    </div>
  );
}
