import type { ResolvedLocale } from "./language-prefs.js";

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
  options?: Intl.DateTimeFormatOptions
): string {
  const d = toDate(value);
  if (!d) return "";
  return new Intl.DateTimeFormat(
    locale,
    options ?? {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }
  ).format(d);
}

export function formatNumber(
  value: number,
  locale: ResolvedLocale,
  options?: Intl.NumberFormatOptions
): string {
  return new Intl.NumberFormat(locale, options).format(value);
}
