import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import SheetWorker from "./sheet.worker.ts?worker&inline";
import type { SheetPage, SheetRequest } from "./sheet-page.js";
import { FormSelect } from "./InspectorSelect.js";

export default function SpreadsheetPreview({ bytes }: { bytes: ArrayBuffer }) {
  const { t } = useTranslation("inspector");
  const worker = useRef<Worker | null>(null);
  const [page, setPage] = useState<SheetPage | null>();
  useEffect(() => {
    const reader = new SheetWorker();
    worker.current = reader;
    reader.onmessage = (event: MessageEvent<SheetPage | null>) => setPage(event.data);
    reader.onerror = () => setPage(null);
    reader.postMessage({ bytes, sheet: 0, row: 0, col: 0 } satisfies SheetRequest);
    return () => reader.terminate();
  }, [bytes]);

  if (page === undefined) return <div className="file-pane-empty">{t("spreadsheetPreview.loading")}</div>;
  if (!page) return <div className="file-pane-empty">{t("spreadsheetPreview.readError")}</div>;
  const { sheet, names, row, col, rows, cols, startRow, rowStep, colStep, columns, data } = page;
  const show = (sheet: number, row: number, col: number) => worker.current?.postMessage({ sheet, row, col } satisfies SheetRequest);
  return <>
    <div className="doc-controls">
      <FormSelect
        size="sm"
        className="doc-sheet-select"
        ariaLabel={t("spreadsheetPreview.sheetAria")}
        value={String(sheet)}
        popoverTitle={t("spreadsheetPreview.sheetPopover")}
        popoverWidth={220}
        options={names.map((name, i) => ({ value: String(i), label: name }))}
        onChange={(val) => show(Number(val), 0, 0)}
      />
      <span>{t("spreadsheetPreview.dimensions", { rows, cols })}</span>
      {rows > rowStep && <>
        <button disabled={!row} onClick={() => show(sheet, row - rowStep, col)}>{t("spreadsheetPreview.prevPage")}</button>
        <span>{row / rowStep + 1} / {Math.ceil(rows / rowStep)}</span>
        <button disabled={row + rowStep >= rows} onClick={() => show(sheet, row + rowStep, col)}>{t("spreadsheetPreview.nextPage")}</button>
      </>}
      {cols > colStep && <>
        <button disabled={!col} onClick={() => show(sheet, row, col - colStep)}>{t("spreadsheetPreview.prevCols")}</button>
        <span>{columns[0]} – {columns.at(-1)}</span>
        <button disabled={col + colStep >= cols} onClick={() => show(sheet, row, col + colStep)}>{t("spreadsheetPreview.nextCols")}</button>
      </>}
    </div>
    {!data.length ? <div className="file-pane-empty">{t("spreadsheetPreview.emptySheet")}</div> :
      <div className="doc-sheet" key={`${sheet}:${row}:${col}`}>
        <table aria-label={names[sheet]}>
          <thead><tr><th />{columns.map(c => <th key={c} scope="col">{c}</th>)}</tr></thead>
          <tbody>{data.map((values, i) => <tr key={i}>
            <th scope="row">{startRow + i + 1}</th>
            {values.map((value, j) => <td key={j}>{value}</td>)}
          </tr>)}</tbody>
        </table>
      </div>}
  </>;
}
