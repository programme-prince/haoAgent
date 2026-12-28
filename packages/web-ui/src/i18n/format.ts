import type { ResolvedLocale } from "./language-prefs.js";

const DEFAULT_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  hour: "2-digit", minute: "2-digit",
};
const DEFAULT_DATE_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
};
const DEFAULT_COMPACT_NUMBER_OPTIONS: Intl.NumberFormatOptions = {
  notation: "compact",
  maximumFractionDigits: 1,
};
const DEFAULT_RELATIVE_TIME_OPTIONS: Intl.RelativeTimeFormatOptions = {
  numeric: "auto",
};
const FORMATTER_CACHE_LIMIT = 32;

const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();
const numberFormatters = new Map<string, Intl.NumberFormat>();
const relativeTimeFormatters = new Map<string, Intl.RelativeTimeFormat>();

function getDateTimeFormatter(
  locale: ResolvedLocale,
  options?: Intl.DateTimeFormatOptions,
  defaultKey?: string,
): Intl.DateTimeFormat {
  const key = options === undefined ? `${locale}:${defaultKey ?? "default"}` : `${locale}:${JSON.stringify(options)}`;
  let formatter = dateTimeFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, options);
    if (dateTimeFormatters.size >= FORMATTER_CACHE_LIMIT) dateTimeFormatters.clear();
    dateTimeFormatters.set(key, formatter);
  }
  return formatter;
}

function getNumberFormatter(
  locale: ResolvedLocale,
  options?: Intl.NumberFormatOptions,
  defaultKey?: string,
): Intl.NumberFormat {
  const key = options === undefined ? `${locale}:${defaultKey ?? "default"}` : `${locale}:${JSON.stringify(options)}`;
  let formatter = numberFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, options);
    if (numberFormatters.size >= FORMATTER_CACHE_LIMIT) numberFormatters.clear();
    numberFormatters.set(key, formatter);
  }
  return formatter;
}

function getRelativeTimeFormatter(locale: ResolvedLocale): Intl.RelativeTimeFormat {
  let formatter = relativeTimeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(locale, DEFAULT_RELATIVE_TIME_OPTIONS);
    if (relativeTimeFormatters.size >= FORMATTER_CACHE_LIMIT) relativeTimeFormatters.clear();
    relativeTimeFormatters.set(locale, formatter);
  }
  return formatter;
}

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
  return getDateTimeFormatter(locale, options, "date").format(d);
}

export function formatTime(
  value: Date | string | number,
  locale: ResolvedLocale,
  options?: Intl.DateTimeFormatOptions
): string {
  const d = toDate(value);
  if (!d) return "";
  return getDateTimeFormatter(locale, options ?? DEFAULT_TIME_OPTIONS, "time").format(d);
}

export function formatDateTime(
  value: Date | string | number,
  locale: ResolvedLocale,
  options?: Intl.DateTimeFormatOptions,
): string {
  const d = toDate(value);
  if (!d) return "";
  const resolved = options ?? DEFAULT_DATE_TIME_OPTIONS;
  const key = resolved === DEFAULT_DATE_TIME_OPTIONS ? `${locale}:dateTime` : `${locale}:${JSON.stringify(resolved)}`;
  let formatter = dateTimeFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, resolved);
    if (dateTimeFormatters.size >= FORMATTER_CACHE_LIMIT) dateTimeFormatters.clear();
    dateTimeFormatters.set(key, formatter);
  }
  return formatter.format(d);
}

export function formatNumber(
  value: number,
  locale: ResolvedLocale,
  options?: Intl.NumberFormatOptions
): string {
  return getNumberFormatter(locale, options, "number").format(value);
}

export function formatCompactNumber(
  value: number,
  locale: ResolvedLocale,
  maximumFractionDigits = 1
): string {
  if (!Number.isFinite(value)) return "0";
  const options = maximumFractionDigits === 1
    ? DEFAULT_COMPACT_NUMBER_OPTIONS
    : { notation: "compact" as const, maximumFractionDigits };
  return getNumberFormatter(locale, options).format(value);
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
  const formatted = getNumberFormatter(locale, {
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
  const rtf = getRelativeTimeFormatter(locale);
  const abs = Math.abs(diffSec);
  if (abs < 60) return rtf.format(diffSec, "second");
  const diffMin = Math.round(diffSec / 60);
  if (Math.abs(diffMin) < 60) return rtf.format(diffMin, "minute");
  const diffHour = Math.round(diffMin / 60);
  if (Math.abs(diffHour) < 24) return rtf.format(diffHour, "hour");
  const diffDay = Math.round(diffHour / 24);
  return rtf.format(diffDay, "day");
}
