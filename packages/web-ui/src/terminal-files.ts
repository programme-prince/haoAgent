import type { TerminalShell } from "@haoagent/shared";
import type { Terminal, ILink } from "@xterm/xterm";
import { resolveChatFile } from "./chat-files.js";

export const fileDrag = "application/x-haoagent-file";
export const fileListDrag = "application/x-haoagent-files";

export function parseDraggedFilePaths(data: Pick<DataTransfer, "getData">): string[] {
  const listRaw = data.getData(fileListDrag);
  if (listRaw) {
    try {
      const parsed = JSON.parse(listRaw);
      if (Array.isArray(parsed)) {
        const valid = parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
        if (valid.length > 0) return valid;
      }
    } catch {
      // Fall back to single-file payload below.
    }
  }
  const single = data.getData(fileDrag);
  return single ? [single] : [];
}

/** Image types the desktop bridge can persist for a pasted clipboard image. */
export const CLIPBOARD_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/** A clipboard image has no path, so it must be written to disk before a CLI can read it. */
export function clipboardImageFile(
  data: { files?: ArrayLike<File>; items?: ArrayLike<DataTransferItem> } | null | undefined
): File | null {
  if (!data) return null;
  const isImage = (file: File | null | undefined): file is File => !!file && CLIPBOARD_IMAGE_TYPES.includes(file.type);
  for (let i = 0; i < (data.files?.length ?? 0); i++) {
    const file = data.files![i];
    if (isImage(file)) return file;
  }
  for (let i = 0; i < (data.items?.length ?? 0); i++) {
    const item = data.items![i];
    if (item.kind !== "file" || !CLIPBOARD_IMAGE_TYPES.includes(item.type)) continue;
    const file = item.getAsFile();
    if (isImage(file)) return file;
  }
  return null;
}
export function quotedPath(path: string, shell: TerminalShell, wslMountRoot = "/mnt/") {
  if (!path || /[\x00-\x1f\x7f]/.test(path)) return "";
  if (shell === "cmd") return /["%!]/.test(path) ? "" : `"${path}"`;
  if (shell === "powershell") return `'${path.replace(/['‘’‚‛]/g, "''")}'`;
  const normWslRoot = wslMountRoot ? (wslMountRoot.endsWith("/") ? wslMountRoot : `${wslMountRoot}/`) : "/mnt/";
  const prefix = shell === "wsl" ? normWslRoot : "/";
  if (shell === "wsl" || shell === "git-bash") {
    path = path.replaceAll("\\", "/").replace(/^([A-Z]):\//i, (_, d) => `${prefix}${d.toLowerCase()}/`);
  }
  return `'${path.replaceAll("'", "'\\''")}'`;
}

export type OpenTerminalFile = (path: string, line?: number) => void;
function readWrappedRow(term: Terminal, row: number): { text: string; cells: { x: number; y: number }[] } {
  const buffer = term.buffer.active;
  let first = row - 1;
  while (first > 0 && buffer.getLine(first)?.isWrapped && row - first < 64) first--;
  // UTF-16 indices do not correspond to xterm columns for wide or combined glyphs.
  const cells: { x: number; y: number }[] = [];
  let text = "";
  for (let y = first; y < first + 64; y++) {
    const line = buffer.getLine(y);
    if (!line || (y > first && !line.isWrapped)) break;
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x);
      if (!cell?.getWidth()) continue;
      const chars = cell.getChars() || " ";
      text += chars;
      for (let i = 0; i < chars.length; i++) cells.push({ x: x + 1, y: y + 1 });
    }
  }
  return { text, cells };
}
export function fileLinks(
  term: Terminal,
  row: number,
  cwd: string,
  open: OpenTerminalFile,
  onActivate?: (event: MouseEvent, path: string, line?: number) => void
): ILink[] {
  const { text, cells } = readWrappedRow(term, row);
  const links: ILink[] = [];
  const pattern = /(?<![^\s('"`\[])(?:[a-z]:[\\/]|\/(?:mnt\/)?[a-z]\/)[^<>:"|?*\r\n]+?\.[a-z0-9]{1,12}(?=$|[\s)'"`,:;#\]])|(?<![^\s('"`\[])(?:[\w.\-\u0080-\uffff]+[\\/])*[\w.\-\u0080-\uffff]+\.[a-z0-9]{1,12}/gi;
  for (const match of text.matchAll(pattern)) {
    const index = match.index;
    const suffix = /^(?:(?::|#L)(\d+)(?::\d+)?)?(?=$|[\s)'"`,:;\]])/.exec(text.slice(index + match[0].length));
    if (!suffix) continue;
    const raw = match[0] + suffix[0];
    const file = match[0].replace(/^\/(?:mnt\/)?([a-z])\//i, "$1:/");
    const path = resolveChatFile(/^(?:[a-z]:|\/)/i.test(file) ? file : `${cwd}/${file}`, { root: cwd, paths: [], open });
    if (!path) continue;
    const lineNum = Number(suffix[1]) || undefined;
    links.push({ text: raw, range: { start: cells[index], end: cells[index + raw.length - 1] },
      activate: (event) => {
        if (onActivate) onActivate(event, path, lineNum);
        else open(path, lineNum);
      } });
  }
  return links;
}
export function httpLinks(
  term: Terminal,
  row: number,
  onActivate: (event: MouseEvent, url: string) => void
): ILink[] {
  const { text, cells } = readWrappedRow(term, row);
  const links: ILink[] = [];
  const pattern = /https?:\/\/[^\s<>"'`\])}>]+/gi;
  for (const match of text.matchAll(pattern)) {
    const index = match.index;
    const raw = match[0].replace(/[.,;:!?]+$/, "");
    if (!raw || raw.length < 10) continue;
    const endIdx = index + raw.length - 1;
    if (!cells[index] || !cells[endIdx]) continue;
    links.push({
      text: raw,
      range: { start: cells[index], end: cells[endIdx] },
      activate: (event) => onActivate(event, raw),
    });
  }
  return links;
}
