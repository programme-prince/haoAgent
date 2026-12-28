import type { ResolvedLocale } from "./language-prefs.js";

const DEFAULT_DATE_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
};
const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function toDate(value: Date | string | number): Date | null {
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function formatDate(
  value: Date | string | number,
  locale: ResolvedLocale,
  options?: Intl.DateTimeFormatOptions
): string {
  const d = toDate(value);
  if (!d) return "";
  return new Intl.DateTimeFormat(locale, options).format(d);
}

export function formatTime(
  value: Date | string | number,
  locale: ResolvedLocale,
  options?: Intl.DateTimeFormatOptions
): string {
  const d = toDate(value);
  if (!d) return "";
  return new Intl.DateTimeFormat(
    locale,
    options ?? { hour: "2-digit", minute: "2-digit" }
  ).format(d);
}

export function formatDateTime(
  value: Date | string | number,
  locale: ResolvedLocale,
  options = DEFAULT_DATE_TIME_OPTIONS,
): string {
  const d = toDate(value);
  if (!d) return "";
  const key = `${locale}:${JSON.stringify(options)}`;
  let formatter = dateTimeFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, options);
    if (dateTimeFormatters.size >= 32) dateTimeFormatters.clear();
    dateTimeFormatters.set(key, formatter);
  }
  return formatter.format(d);
}

export function formatNumber(
  value: number,
  locale: ResolvedLocale,
  options?: Intl.NumberFormatOptions
): string {
  return new Intl.NumberFormat(locale, options).format(value);
}

export function formatCompactNumber(
  value: number,
  locale: ResolvedLocale,
  maximumFractionDigits = 1
): string {
  if (!Number.isFinite(value)) return "0";
  return new Intl.NumberFormat(locale, {
    notation: "compact",
    maximumFractionDigits,
  }).format(value);
}

export function formatBytes(
  bytes: number,
  locale: ResolvedLocale = "zh-CN",
  decimals = 1
): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const scaled = bytes / Math.pow(1024, idx);
  const formatted = new Intl.NumberFormat(locale, {
    maximumFractionDigits: idx === 0 ? 0 : decimals,
  }).format(scaled);
  return `${formatted} ${units[idx]}`;
}

export function formatDuration(ms: number, locale: ResolvedLocale = "zh-CN"): string {
  if (!Number.isFinite(ms) || ms < 0) return locale === "en-US" ? "0s" : "0秒";
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return locale === "en-US" ? `${totalSec}s` : `${totalSec}秒`;
  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (totalMin < 60) {
    return locale === "en-US" ? `${totalMin}m ${sec}s` : `${totalMin}分${sec}秒`;
  }
  const hours = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  return locale === "en-US" ? `${hours}h ${min}m` : `${hours}小时${min}分`;
}

export function formatRelativeTime(
  value: Date | string | number,
  locale: ResolvedLocale = "zh-CN",
  now: number = Date.now()
): string {
  const d = toDate(value);
  if (!d) return "";
  const diffSec = Math.round((d.getTime() - now) / 1000);
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  const abs = Math.abs(diffSec);
  if (abs < 60) return rtf.format(diffSec, "second");
  const diffMin = Math.round(diffSec / 60);
  if (Math.abs(diffMin) < 60) return rtf.format(diffMin, "minute");
  const diffHour = Math.round(diffMin / 60);
  if (Math.abs(diffHour) < 24) return rtf.format(diffHour, "hour");
  const diffDay = Math.round(diffHour / 24);
  return rtf.format(diffDay, "day");
}
