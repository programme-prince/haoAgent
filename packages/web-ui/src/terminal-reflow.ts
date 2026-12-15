import type { IBuffer, IBufferLine, IMarker, Terminal } from "@xterm/xterm";

export interface CursorReflowAnchor {
  marker: IMarker;
  logicalOffset: number;
}

/** Match xterm's wrapped-line measurement: only a wide glyph on the next
 * line can account for a single null padding cell. Erased columns still count. */
export function measureWrappedRowSpan(line: IBufferLine, cols: number, next?: IBufferLine): number {
  const last = line.getCell(cols - 1);
  return last?.getCode() === 0 && last.getWidth() === 1 && next?.getCell(0)?.getWidth() === 2
    ? cols - 1 : cols;
}

/**
 * Find the first buffer row of the wrapped logical line containing `absY`
 * and compute the cursor's logical column offset from the start of that line.
 */
export function captureCursorLogicalPosition(
  buf: IBuffer,
  cols: number
): { startY: number; absY: number; logicalOffset: number } | null {
  const absY = buf.baseY + buf.cursorY;
  if (buf.type !== "normal" || !Number.isSafeInteger(cols) || cols < 1 ||
      !Number.isSafeInteger(absY) || absY < 0 || absY >= buf.length || !buf.getLine(absY) ||
      !Number.isSafeInteger(buf.cursorX) || buf.cursorX < 0 || buf.cursorX > cols) return null;
  let startY = absY;
  while (startY > 0 && buf.getLine(startY)?.isWrapped) {
    startY--;
  }
  let logicalOffset = buf.cursorX;
  for (let r = startY; r < absY; r++) {
    const line = buf.getLine(r);
    if (!line) return null;
    logicalOffset += measureWrappedRowSpan(line, cols, buf.getLine(r + 1));
  }
  return { startY, absY, logicalOffset };
}

/**
 * Register a live xterm marker on the first row of the cursor's wrapped line
 * so repeated shrink/grow resizes never lose track of which row holds the prompt.
 */
export function captureCursorReflowAnchor(term: Terminal): CursorReflowAnchor | null {
  const pos = captureCursorLogicalPosition(term.buffer.active, term.cols);
  if (!pos) return null;
  const marker = term.registerMarker(pos.startY - pos.absY);
  if (!marker || marker.line < 0) {
    marker?.dispose();
    return null;
  }
  return { marker, logicalOffset: pos.logicalOffset };
}

/**
 * Map a previously captured logical column offset back onto viewport (x, y)
 * coordinates anchored at `startY` (from `marker.line`), after xterm.js reflows
 * the wrapped line to new dimensions.
 */
export function resolveReflowedCursor(
  buf: IBuffer,
  cols: number,
  rows: number,
  startY: number,
  logicalOffset: number
): { x: number; y: number } | null {
  if (buf.type !== "normal" || ![cols, rows, startY, logicalOffset].every(Number.isSafeInteger) ||
      cols < 1 || rows < 1 || startY < 0 || startY >= buf.length || !buf.getLine(startY) || logicalOffset < 0) {
    return null;
  }
  let firstY = startY;
  while (firstY > 0 && buf.getLine(firstY)?.isWrapped) {
    firstY--;
  }
  let remaining = logicalOffset;
  for (let r = firstY; r < buf.length; r++) {
    const line = buf.getLine(r);
    if (!line) return null;
    const next = buf.getLine(r + 1);
    if (next?.isWrapped) {
      const span = measureWrappedRowSpan(line, cols, next);
      if (remaining >= span) {
        remaining -= span;
        continue;
      }
    }
    const y = r - buf.baseY;
    // x === cols means pending wrap, never a CUP address on the last cell.
    return y < 0 || y >= rows || remaining > cols ? null : { x: remaining, y };
  }
  return null;
}

function cursorCorrection(term: Terminal, anchor: CursorReflowAnchor): string | undefined {
  const buf = term.buffer.active;
  const target = resolveReflowedCursor(buf, term.cols, term.rows, anchor.marker.line, anchor.logicalOffset);
  if (!target || term.modes.originMode || (target.x === buf.cursorX && target.y === buf.cursorY)) return;
  if (target.x < term.cols) return `\x1b[${target.y + 1};${target.x + 1}H`;

  // xterm 6 clamps x on shrink. CUP cannot restore pending wrap. Only replay a
  // plain printable cell already under the cursor, otherwise leave it alone.
  if (buf.cursorX !== term.cols - 1 || buf.cursorY !== target.y || !term.modes.wraparoundMode || term.modes.insertMode) return;
  const cell = buf.getLine(buf.baseY + target.y)?.getCell(buf.cursorX);
  if (cell?.getWidth() === 1 && cell.isAttributeDefault() && /^[\x20-\x7e]$/.test(cell.getChars())) {
    return cell.getChars();
  }
}

/** Defer layout until all queued output (including cursor corrections) has
 * actually reached the public buffer. Coalesce multiple fits to the latest size. */
export function createTerminalReflow(term: Terminal, fit: () => void) {
  let anchor: CursorReflowAnchor | null = null;
  let generation = 0;
  let pending = 0;
  let fitRequested = false;

  function reset() {
    generation++;
    anchor?.marker.dispose();
    anchor = null;
  }

  function enqueue(data: string, done?: () => void) {
    pending++;
    term.write(data, () => {
      pending--;
      if (!pending && fitRequested) fitAndSync();
      done?.();
    });
  }

  function fitAndSync() {
    fitRequested = pending > 0;
    if (fitRequested) return;
    const { cols, rows } = term;
    const beforeFit = generation;
    anchor ??= captureCursorReflowAnchor(term);
    fit();
    if (beforeFit !== generation || !anchor || (term.cols === cols && term.rows === rows)) return;
    const correction = cursorCorrection(term, anchor);
    if (correction && beforeFit === generation) enqueue(correction);
  }

  return {
    fit: fitAndSync,
    reset,
    cancel() {
      fitRequested = false;
      reset();
    },
    write(data: string, done?: () => void) {
      reset();
      enqueue(data, done);
    },
  };
}
