import { read, utils, type WorkBook, type CellObject } from "@e965/xlsx";

export interface SheetRequest { bytes?: ArrayBuffer; sheet: number; row: number; col: number }
const ROWS = 100;
const COLS = 40;

export function openWorkbook(bytes: ArrayBuffer) {
  // SheetJS also accepts arbitrary plain text as CSV. Reject that fallback for binary tabs.
  const magic = new Uint8Array(bytes, 0, 2);
  if (!(magic[0] === 0x50 && magic[1] === 0x4b) && !(magic[0] === 0xd0 && magic[1] === 0xcf)) {
    throw new Error("Invalid workbook");
  }
  return read(bytes, { type: "array", cellHTML: false, bookVBA: false });
}

export function sheetPage(book: WorkBook, { sheet, row, col }: SheetRequest) {
  const names = book.SheetNames.filter((_, i) => !book.Workbook?.Sheets?.[i]?.Hidden);
  const ws = book.Sheets[names[sheet]];
  if (!ws) throw new Error("No visible worksheet");
  const range = ws["!ref"] && utils.decode_range(ws["!ref"]);
  const rows = range ? range.e.r - range.s.r + 1 : 0;
  const cols = range ? range.e.c - range.s.c + 1 : 0;
  const startRow = (range ? range.s.r : 0) + row;
  const startCol = (range ? range.s.c : 0) + col;
  const columns = Array.from({ length: Math.min(COLS, cols - col) }, (_, i) => utils.encode_col(startCol + i));
  const data = Array.from({ length: Math.min(ROWS, rows - row) }, (_, i) =>
    columns.map(c => {
      const cell: CellObject | undefined = ws[c + (startRow + i + 1)];
      if (!cell) return "";
      if (cell.v == null && cell.f) return `=${cell.f}`;
      return cell.w ?? utils.format_cell(cell);
    }));
  return { names, sheet, row, col, startRow, rows, cols, columns, data, rowStep: ROWS, colStep: COLS };
}

export type SheetPage = ReturnType<typeof sheetPage>;
