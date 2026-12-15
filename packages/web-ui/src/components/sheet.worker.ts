import { openWorkbook, sheetPage, type SheetRequest } from "./sheet-page.js";

let book: ReturnType<typeof openWorkbook>;
self.onmessage = ({ data }: MessageEvent<SheetRequest>) => {
  try {
    if (data.bytes) book = openWorkbook(data.bytes);
    self.postMessage(sheetPage(book, data));
  } catch {
    self.postMessage(null);
  }
};
