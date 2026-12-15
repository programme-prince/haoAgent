import { expect, it } from "vitest";
import { utils, write } from "@e965/xlsx";
import { openWorkbook, sheetPage } from "./sheet-page.js";

it.each(["xlsx", "xls"] as const)("reads %s sheets, preserving labels, ranges and formatted values", bookType => {
  const book = utils.book_new();
  const sheet = utils.aoa_to_sheet([["样本", 0.123]]);
  sheet.B1.z = "0.0%";
  utils.sheet_add_aoa(sheet, [["末尾"]], { origin: "AO101" });
  utils.book_append_sheet(book, sheet, "样本数据");
  utils.book_append_sheet(book, utils.aoa_to_sheet([["不显示"]]), "隐藏页");
  utils.book_set_sheet_visibility(book, 1, 1);
  utils.book_append_sheet(book, utils.aoa_to_sheet([["总计", 123]]), "汇总");
  const parsed = openWorkbook(write(book, { type: "array", bookType }));
  const first = sheetPage(parsed, { sheet: 0, row: 0, col: 0 });
  expect(first.names).toEqual(["样本数据", "汇总"]);
  expect(first.data[0].slice(0, 2)).toEqual(["样本", "12.3%"]);
  expect(first.data).toHaveLength(100);
  expect(first.columns).toHaveLength(40);
  const last = sheetPage(parsed, { sheet: 0, row: first.rowStep, col: first.colStep });
  expect(last).toMatchObject({ startRow: 100, columns: ["AO"], data: [["末尾"]] });
  expect(sheetPage(parsed, { sheet: 1, row: 0, col: 0 }).data).toEqual([["总计", "123"]]);
});

it("rejects mislabeled text and handles empty sheets", () => {
  expect(() => openWorkbook(new TextEncoder().encode("not a workbook").buffer)).toThrow();
  const book = utils.book_new();
  utils.book_append_sheet(book, utils.aoa_to_sheet([]), "空白");
  expect(sheetPage(book, { sheet: 0, row: 0, col: 0 })).toMatchObject({ rows: 0, cols: 0, data: [] });
});
