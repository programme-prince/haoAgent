import { useEffect, useState } from "react";
import type { ChannelSessionStats, CostCurrency, CostSource } from "@haoagent/shared";
import { tr } from "./i18n/tr.js";

const STORAGE_KEY = "haoagent.costCurrency";
export const FALLBACK_USD_TO_CNY_RATE = 7.25;

let currentCurrency: CostCurrency = readInitialCurrency();
const listeners = new Set<(c: CostCurrency) => void>();

function readInitialCurrency(): CostCurrency {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved === "USD" || saved === "CNY") return saved;
    }
  } catch {
    // ignore storage errors in restricted environments
  }
  return "CNY";
}

export function getCostCurrency(): CostCurrency {
  return currentCurrency;
}

export function setCostCurrency(next: CostCurrency): void {
  if (currentCurrency === next) return;
  currentCurrency = next;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(STORAGE_KEY, next);
    }
  } catch {
    // ignore storage errors
  }
  for (const listener of listeners) listener(next);
}

export function toggleCostCurrency(): CostCurrency {
  const next: CostCurrency = currentCurrency === "CNY" ? "USD" : "CNY";
  setCostCurrency(next);
  return next;
}

export function useCostCurrency(): [CostCurrency, () => void] {
  const [currency, setCurrency] = useState<CostCurrency>(() => getCostCurrency());
  useEffect(() => {
    const onChange = (next: CostCurrency) => setCurrency(next);
    listeners.add(onChange);
    setCurrency(getCostCurrency());
    return () => {
      listeners.delete(onChange);
    };
  }, []);
  return [currency, () => void toggleCostCurrency()];
}

export function formatSessionDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return tr("misc:usageLib.zeroSeconds");
  if (ms < 1000) return tr("misc:usageLib.underOneSecond");
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return tr("misc:usageLib.seconds", { count: totalSec });
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return tr("misc:usageLib.minutesSeconds", { mins, secs });
}

export function formatTtft(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "--";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return tr("misc:usageLib.secondsDecimal", { count: (ms / 1000).toFixed(1) });
  return formatSessionDuration(ms);
}

export function formatTps(tps: number | null): string {
  if (tps === null || !Number.isFinite(tps) || tps <= 0) return "--";
  const value = tps >= 10 ? String(Math.round(tps)) : tps.toFixed(1);
  return `${value} tok/s`;
}

export function formatCostAmount(
  costUsd: number | null | undefined,
  currency: CostCurrency,
  usdToCnyRate = FALLBACK_USD_TO_CNY_RATE
): string {
  if (costUsd === null || costUsd === undefined || !Number.isFinite(costUsd) || costUsd < 0) {
    return "--";
  }
  const symbol = currency === "CNY" ? "¥" : "$";
  const rate = Number.isFinite(usdToCnyRate) && usdToCnyRate > 0 ? usdToCnyRate : FALLBACK_USD_TO_CNY_RATE;
  const amount = currency === "CNY" ? costUsd * rate : costUsd;
  if (amount === 0) return `${symbol}0.00`;
  if (amount < 0.0001) return `<${symbol}0.0001`;
  if (amount < 0.01) return `${symbol}${amount.toFixed(4).replace(/0+$/, "")}`;
  return `${symbol}${amount.toFixed(2)}`;
}

export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(Math.round(n));
}

export function formatCacheHitRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate) || rate < 0) return "--";
  return `${Math.round(Math.min(1, rate) * 100)}%`;
}

export function formatCostSourceLabel(source: CostSource): string {
  if (source === "reported") return tr("misc:usageLib.sourceReported");
  if (source === "catalog") return tr("misc:usageLib.sourceCatalog");
  if (source === "builtin") return tr("misc:usageLib.sourceBuiltin");
  return tr("misc:usageLib.sourceUnpriced");
}

export function buildCostBreakdownTooltip(
  stats: ChannelSessionStats,
  currency: CostCurrency
): string {
  const lines: string[] = [];
  const rate = stats.usdToCnyRate || FALLBACK_USD_TO_CNY_RATE;
  const altCurrency: CostCurrency = currency === "CNY" ? "USD" : "CNY";
  if (stats.totalCostUsd !== null) {
    const main = formatCostAmount(stats.totalCostUsd, currency, rate);
    const alt = formatCostAmount(stats.totalCostUsd, altCurrency, rate);
    lines.push(tr("misc:usageLib.estimate", { main, alt }));
  } else {
    lines.push(tr("misc:usageLib.noPricedModels"));
  }
  if (stats.byModel.length > 0) {
    for (const item of stats.byModel.slice(0, 6)) {
      const priceStr = formatCostAmount(item.costUsd, currency, rate);
      lines.push(tr("misc:usageLib.modelLine", {
        model: item.model,
        price: priceStr,
        source: formatCostSourceLabel(item.costSource),
      }));
    }
    if (stats.byModel.length > 6) {
      lines.push(tr("misc:usageLib.moreModels", { count: stats.byModel.length }));
    }
  }
  if (stats.hasUnpricedModels) {
    lines.push(tr("misc:usageLib.unpricedModels", {
      models: stats.unpricedModels.join(tr("misc:usageLib.listSeparator")),
    }));
  }
  lines.push(currency === "CNY"
    ? tr("misc:usageLib.switchToUsd")
    : tr("misc:usageLib.switchToCny"));
  return lines.join("\n");
}
