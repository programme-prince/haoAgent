import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconCalendar, IconChevronLeft, IconChevronRight } from "../icons.js";
import "./date-range-picker.css";

export function parseYmd(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isNaN(date.getTime()) ? null : date;
}

export function toYmd(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function startOfMonth(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), 1);
}

function addMonths(date: Date, delta: number): Date {
  return new Date(date.getFullYear(), date.getMonth() + delta, 1);
}

/** Returns 0 = Sunday … 6 = Saturday for the given locale. */
export function firstDayOfWeek(locale: string): number {
  try {
    const intlLocale = new Intl.Locale(locale) as Intl.Locale & {
      getWeekInfo?: () => { firstDay?: number };
      weekInfo?: { firstDay?: number };
    };
    const info = intlLocale.getWeekInfo?.() ?? intlLocale.weekInfo;
    if (typeof info?.firstDay === "number") return info.firstDay % 7;
  } catch {
    // Fall through to locale heuristic.
  }
  return locale.toLowerCase().startsWith("zh") ? 1 : 0;
}

/** Builds a fixed 6×7 month grid so popover height stays stable across months. */
export function buildMonthGrid(month: Date, weekStart: number): Array<Date | null> {
  const year = month.getFullYear();
  const monthIndex = month.getMonth();
  const lead = (new Date(year, monthIndex, 1).getDay() - weekStart + 7) % 7;
  const daysInMonth = new Date(year, monthIndex + 1, 0).getDate();
  const cells: Array<Date | null> = Array.from({ length: lead }, () => null);
  for (let day = 1; day <= daysInMonth; day++) cells.push(new Date(year, monthIndex, day));
  while (cells.length < 42) cells.push(null);
  return cells;
}

export function DateRangePicker({
  start,
  end,
  onChange,
  className,
}: {
  start: string;
  end: string;
  onChange: (start: string, end: string) => void;
  className?: string;
}) {
  const { t, i18n } = useTranslation("accounts");
  const locale = i18n.resolvedLanguage ?? i18n.language ?? "zh-CN";
  const rootRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<"start" | "end" | null>(null);
  const [view, setView] = useState<Date>(() => startOfMonth(parseYmd(start) ?? new Date()));
  const [selStart, setSelStart] = useState(start);
  const [selEnd, setSelEnd] = useState(end);
  const [hover, setHover] = useState("");

  const weekStart = useMemo(() => firstDayOfWeek(locale), [locale]);
  const weekdays = useMemo(() => {
    const formatter = new Intl.DateTimeFormat(locale, {
      weekday: locale.toLowerCase().startsWith("zh") ? "narrow" : "short",
    });
    // 2023-01-01 is a Sunday, so adding the weekday index lands on the right day.
    return Array.from({ length: 7 }, (_, i) => formatter.format(new Date(2023, 0, 1 + ((weekStart + i) % 7))));
  }, [locale, weekStart]);
  const monthFormatter = useMemo(
    () => new Intl.DateTimeFormat(locale, { year: "numeric", month: "long" }),
    [locale]
  );
  const dateFormatter = useMemo(
    () => new Intl.DateTimeFormat(locale, { year: "numeric", month: "2-digit", day: "2-digit" }),
    [locale]
  );
  const fullDateFormatter = useMemo(
    () => new Intl.DateTimeFormat(locale, { weekday: "long", year: "numeric", month: "long", day: "numeric" }),
    [locale]
  );

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setOpen(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const toggle = (which: "start" | "end") => {
    if (open === which) {
      setOpen(null);
      return;
    }
    setSelStart(start);
    setSelEnd(end);
    setHover("");
    const focusDate = parseYmd(which === "start" ? start : end) ?? parseYmd(start) ?? new Date();
    setView(startOfMonth(focusDate));
    setOpen(which);
  };

  const pick = (ymd: string) => {
    if (!selStart || selEnd) {
      setSelStart(ymd);
      setSelEnd("");
      setHover("");
      return;
    }
    if (ymd < selStart) {
      setSelStart(ymd);
      setHover("");
      return;
    }
    setSelEnd(ymd);
    onChange(selStart, ymd);
    setOpen(null);
  };

  const isEndpoint = (ymd: string) => ymd === selStart || ymd === selEnd;
  const isInRange = (ymd: string) => {
    if (!selStart) return false;
    if (selEnd) return ymd > selStart && ymd < selEnd;
    if (hover && hover > selStart) return ymd > selStart && ymd <= hover;
    return false;
  };
  const todayYmd = toYmd(new Date());
  const formatTrigger = (value: string) => {
    const date = parseYmd(value);
    return date ? dateFormatter.format(date) : "—";
  };

  const renderPopover = () => {
    const cells = buildMonthGrid(view, weekStart);
    const monthLabel = monthFormatter.format(view);
    return (
      <div className="drp-popover" role="dialog" aria-label={t("usage.dateRange.calendarAria")}>
        <div className="drp-head">
          <button
            type="button"
            className="icon-btn drp-nav"
            aria-label={t("usage.dateRange.prevMonth")}
            title={t("usage.dateRange.prevMonth")}
            onClick={() => setView(addMonths(view, -1))}
          >
            <IconChevronLeft size={14} />
          </button>
          <strong className="drp-month" aria-live="polite">{monthLabel}</strong>
          <button
            type="button"
            className="icon-btn drp-nav"
            aria-label={t("usage.dateRange.nextMonth")}
            title={t("usage.dateRange.nextMonth")}
            onClick={() => setView(addMonths(view, 1))}
          >
            <IconChevronRight size={14} />
          </button>
        </div>
        <div className="drp-weekdays" aria-hidden="true">
          {weekdays.map((label, i) => <span key={i}>{label}</span>)}
        </div>
        <div className="drp-grid" role="group" aria-label={monthLabel}>
          {cells.map((date, index) => {
            if (!date) return <span key={`blank-${index}`} className="drp-blank" aria-hidden="true" />;
            const ymd = toYmd(date);
            const className = [
              "drp-day",
              isEndpoint(ymd) ? "is-selected" : "",
              isInRange(ymd) ? "is-in-range" : "",
              ymd === todayYmd ? "is-today" : "",
            ].filter(Boolean).join(" ");
            return (
              <button
                key={ymd}
                type="button"
                className={className}
                aria-label={fullDateFormatter.format(date)}
                aria-pressed={isEndpoint(ymd)}
                aria-current={ymd === todayYmd ? "date" : undefined}
                onClick={() => pick(ymd)}
                onMouseEnter={() => setHover(ymd)}
                onMouseLeave={() => setHover("")}
              >
                {date.getDate()}
              </button>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <div ref={rootRef} className={className ? `drp ${className}` : "drp"}>
      <div className="drp-field">
        <button
          type="button"
          className={`input drp-trigger${open === "start" ? " is-open" : ""}`}
          aria-label={t("usage.dateRange.startAria")}
          aria-haspopup="dialog"
          aria-expanded={open === "start"}
          onClick={() => toggle("start")}
        >
          <span className="drp-value">{formatTrigger(start)}</span>
          <IconCalendar size={14} className="drp-icon" />
        </button>
        {open === "start" && renderPopover()}
      </div>
      <span className="drp-sep">{t("usage.dateRange.to")}</span>
      <div className="drp-field drp-field-end">
        <button
          type="button"
          className={`input drp-trigger${open === "end" ? " is-open" : ""}`}
          aria-label={t("usage.dateRange.endAria")}
          aria-haspopup="dialog"
          aria-expanded={open === "end"}
          onClick={() => toggle("end")}
        >
          <span className="drp-value">{formatTrigger(end)}</span>
          <IconCalendar size={14} className="drp-icon" />
        </button>
        {open === "end" && renderPopover()}
      </div>
    </div>
  );
}
