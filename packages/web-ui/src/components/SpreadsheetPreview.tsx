import { useEffect, useRef, useState } from "react";
import SheetWorker from "./sheet.worker.ts?worker&inline";
import type { SheetPage, SheetRequest } from "./sheet-page.js";
import { FormSelect } from "./InspectorSelect.js";

export default function SpreadsheetPreview({ bytes }: { bytes: ArrayBuffer }) {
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

  if (page === undefined) return <div className="file-pane-empty">正在解析工作簿…</div>;
  if (!page) return <div className="file-pane-empty">无法读取工作簿，请检查文件格式或是否加密。</div>;
  const { sheet, names, row, col, rows, cols, startRow, rowStep, colStep, columns, data } = page;
  const show = (sheet: number, row: number, col: number) => worker.current?.postMessage({ sheet, row, col } satisfies SheetRequest);
  return <>
    <div className="doc-controls">
      <FormSelect
        size="sm"
        className="doc-sheet-select"
        ariaLabel="工作表"
        value={String(sheet)}
        popoverTitle="切换工作表"
        popoverWidth={220}
        options={names.map((name, i) => ({ value: String(i), label: name }))}
        onChange={(val) => show(Number(val), 0, 0)}
      />
      <span>{rows} 行 × {cols} 列</span>
      {rows > rowStep && <>
        <button disabled={!row} onClick={() => show(sheet, row - rowStep, col)}>上一页</button>
        <span>{row / rowStep + 1} / {Math.ceil(rows / rowStep)}</span>
        <button disabled={row + rowStep >= rows} onClick={() => show(sheet, row + rowStep, col)}>下一页</button>
      </>}
      {cols > colStep && <>
        <button disabled={!col} onClick={() => show(sheet, row, col - colStep)}>前一组列</button>
        <span>{columns[0]} – {columns.at(-1)}</span>
        <button disabled={col + colStep >= cols} onClick={() => show(sheet, row, col + colStep)}>后一组列</button>
      </>}
    </div>
    {!data.length ? <div className="file-pane-empty">空工作表</div> :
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
