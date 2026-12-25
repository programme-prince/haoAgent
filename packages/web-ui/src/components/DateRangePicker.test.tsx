import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  buildMonthGrid,
  DateRangePicker,
  firstDayOfWeek,
  parseYmd,
  toYmd,
} from "./DateRangePicker.js";

describe("DateRangePicker helpers", () => {
  it("parses and formats YYYY-MM-DD without timezone drift", () => {
    const date = parseYmd("2026-12-10");
    expect(date).not.toBeNull();
    expect(date!.getFullYear()).toBe(2026);
    expect(date!.getMonth()).toBe(11);
    expect(date!.getDate()).toBe(10);
    expect(toYmd(date!)).toBe("2026-12-10");
    expect(parseYmd("not-a-date")).toBeNull();
  });

  it("resolves locale week start", () => {
    expect(firstDayOfWeek("zh-CN")).toBe(1);
    expect(firstDayOfWeek("en-US")).toBe(0);
  });

  it("builds a fixed 6×7 month grid", () => {
    const cells = buildMonthGrid(new Date(2026, 11, 1), 1);
    expect(cells).toHaveLength(42);
    // 2026-12-01 is a Tuesday, so Monday-start grid leaves 1 leading blank.
    expect(cells[0]).toBeNull();
    expect(cells[1] && toYmd(cells[1])).toBe("2026-12-01");
    expect(cells[31] && toYmd(cells[31])).toBe("2026-12-31");
    expect(cells[32]).toBeNull();
  });
});

describe("DateRangePicker rendering", () => {
  it("renders token-styled trigger buttons instead of native date inputs", () => {
    const html = renderToStaticMarkup(
      <DateRangePicker start="2026-12-10" end="2026-12-18" onChange={() => {}} />
    );
    expect(html).not.toContain('type="date"');
    expect(html).not.toContain("datetime-local");
    expect(html).toContain("drp-trigger");
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('aria-expanded="false"');
    expect(html.match(/<button/g)).toHaveLength(2);
  });
});
