import { describe, expect, it } from "vitest";
import { Terminal, type IBuffer, type IBufferCell, type IBufferLine } from "@xterm/xterm";
import {
  captureCursorLogicalPosition,
  createTerminalReflow,
  measureWrappedRowSpan,
  resolveReflowedCursor,
} from "./terminal-reflow.js";

type CellSpec = { code: number; width: number };

function makeLine(cells: CellSpec[], isWrapped = false): IBufferLine {
  return {
    isWrapped,
    length: cells.length,
    getCell(x: number): IBufferCell | undefined {
      const c = cells[x];
      if (!c) return undefined;
      return {
        getCode: () => c.code,
        getWidth: () => c.width,
      } as IBufferCell;
    },
    translateToString: () => "",
  };
}

function makeAsciiRow(text: string, cols: number, isWrapped = false): IBufferLine {
  const cells: CellSpec[] = [];
  for (let i = 0; i < cols; i++) {
    if (i < text.length) {
      cells.push({ code: text.charCodeAt(i), width: 1 });
    } else {
      cells.push({ code: 0, width: 1 });
    }
  }
  return makeLine(cells, isWrapped);
}

function makeBuffer(
  lines: IBufferLine[],
  cursorX: number,
  cursorY: number,
  baseY = 0,
  type: "normal" | "alternate" = "normal"
): IBuffer {
  return {
    type,
    cursorX,
    cursorY,
    baseY,
    viewportY: baseY,
    length: lines.length,
    getLine: (y: number) => lines[y],
    getNullCell: () => ({ getCode: () => 0, getWidth: () => 1 } as IBufferCell),
  };
}

describe("terminal reflow cursor tracking", () => {
  it("preserves cursor at prompt end across narrow wrap, wide unwrap, and stray cursorY drift", () => {
    const prompt = "(base) D:\\Desktop\\Agent\\haoAgent> "; // 34 chars
    const initial = makeBuffer([makeAsciiRow(prompt, 50)], 34, 0);
    const captured = captureCursorLogicalPosition(initial, 50);
    expect(captured).toEqual({ startY: 0, absY: 0, logicalOffset: 34 });

    // Even if an async write temporarily leaves cursorY on an empty row 3 below the prompt,
    // anchoring on startY=0 still resolves straight back to row 2 col 2 (right after "> ").
    const narrowWithDriftedCursor = makeBuffer(
      [
        makeAsciiRow(prompt.slice(0, 16), 16, false),
        makeAsciiRow(prompt.slice(16, 32), 16, true),
        makeAsciiRow(prompt.slice(32), 16, true),
        makeAsciiRow("", 16, false),
      ],
      15,
      3
    );
    expect(resolveReflowedCursor(narrowWithDriftedCursor, 16, 10, captured!.startY, captured!.logicalOffset)).toEqual({
      x: 2,
      y: 2,
    });

    // Widen back to 50 cols -> 1 row, xterm left cursorX stuck at 14
    const widened = makeBuffer([makeAsciiRow(prompt, 50, false)], 14, 0);
    expect(resolveReflowedCursor(widened, 50, 10, captured!.startY, captured!.logicalOffset)).toEqual({
      x: 34,
      y: 0,
    });
  });

  it("handles wide CJK wrap padding cell at row end without drifting cursor", () => {
    const row0Cells: CellSpec[] = [
      ...Array.from({ length: 9 }, () => ({ code: 97, width: 1 })),
      { code: 0, width: 1 },
    ];
    const row0 = makeLine(row0Cells, false);
    expect(measureWrappedRowSpan(row0, 10)).toBe(10);

    const fullWideRow = makeLine(
      [
        ...Array.from({ length: 8 }, () => ({ code: 97, width: 1 })),
        { code: 0x6bdb, width: 2 },
        { code: 0, width: 0 },
      ],
      false
    );
    expect(measureWrappedRowSpan(fullWideRow, 10)).toBe(10);

    const row1 = makeLine(
      [
        { code: 0x6bdb, width: 2 },
        { code: 0, width: 0 },
        { code: 62, width: 1 }, // '>'
        { code: 32, width: 1 }, // ' '
        ...Array.from({ length: 6 }, () => ({ code: 0, width: 1 })),
      ],
      true
    );
    expect(measureWrappedRowSpan(row0, 10, row1)).toBe(9);
    const wrappedBuf = makeBuffer([row0, row1], 4, 1);
    const captured = captureCursorLogicalPosition(wrappedBuf, 10);
    expect(captured).toEqual({ startY: 0, absY: 1, logicalOffset: 13 });

    const unwrappedBuf = makeBuffer([makeAsciiRow("aaaaaaaaaXX> ", 20, false)], 4, 0);
    expect(resolveReflowedCursor(unwrappedBuf, 20, 10, captured!.startY, captured!.logicalOffset)).toEqual({
      x: 13,
      y: 0,
    });
  });

  it("rejects missing lines, invalid coordinates and non-integer dimensions", () => {
    const buf = makeBuffer([makeAsciiRow("abc", 6)], 3, 0);
    expect(captureCursorLogicalPosition(makeBuffer([], 0, 0), 6)).toBeNull();
    for (const invalid of [0, -1, NaN, Infinity, 1.5]) {
      expect(captureCursorLogicalPosition(buf, invalid)).toBeNull();
      expect(resolveReflowedCursor(buf, invalid, 5, 0, 3)).toBeNull();
      expect(resolveReflowedCursor(buf, 6, invalid, 0, 3)).toBeNull();
    }
    for (const y of [-1, 1, NaN, Infinity, 0.5]) {
      expect(resolveReflowedCursor(buf, 6, 5, y, 3)).toBeNull();
    }
    expect(resolveReflowedCursor(buf, 6, 5, 0, 7)).toBeNull();
  });

  it("ignores alternate screen buffers used by full-screen TUI apps", () => {
    const alt = makeBuffer([makeAsciiRow("vim", 40)], 3, 0, 0, "alternate");
    expect(captureCursorLogicalPosition(alt, 40)).toBeNull();
    expect(resolveReflowedCursor(alt, 40, 10, 0, 3)).toBeNull();
  });
});

describe("xterm 6 resize and write ordering", () => {
  function setup(cols: number, resizedCols: number) {
    const term = new Terminal({ cols, rows: 5, reflowCursorLine: true });
    const reflow = createTerminalReflow(term, () => term.resize(resizedCols, 5));
    const write = (data: string) => new Promise<void>(done => reflow.write(data, done));
    const line = (y: number) => term.buffer.active.getLine(y)?.translateToString(true);
    return { term, reflow, write, line };
  }

  it("wraps the next character instead of overwriting the rightmost cell", async () => {
    const { term, reflow, write, line } = setup(12, 6);
    try {
      await write("abcdef");
      reflow.fit();
      await write("X");
      expect([line(0), line(1)]).toEqual(["abcdef", "X"]);
      expect(term.buffer.active.getLine(1)?.isWrapped).toBe(true);
    } finally { term.dispose(); }
  });

  it.each([
    ["abcde f", "abcde fX"],
    ["abcdefg\x1b[1;6H\x1b[K\x1b[2;2H", "abcde gX"],
    ["12345\u4e2da", "12345\u4e2daX"],
  ])("keeps ordinary blanks and drops only wide-glyph padding for %j", async (text, expected) => {
    const { term, reflow, write, line } = setup(6, 12);
    try {
      await write(text);
      reflow.fit();
      await write("X");
      expect(line(0)).toBe(expected);
    } finally { term.dispose(); }
  });

  it("drops the old correction if PTY output arrives during fit", async () => {
    const { term, reflow, write, line } = setup(12, 6);
    try {
      await write("abcdefg");
      term.onResize(() => reflow.write("\rKK"));
      reflow.fit();
      await write("Z");
      expect([line(0), line(1)]).toEqual(["abcdef", "KKZ"]);
    } finally { term.dispose(); }
  });

  it("keeps K before Z when a resize races queued PTY output", async () => {
    const { term, reflow, write, line } = setup(12, 6);
    try {
      await write("abcdefg");
      const pending = write("K");
      reflow.fit();
      await Promise.all([pending, write("Z")]);
      expect(term.cols).toBe(6);
      expect([line(0), line(1)]).toEqual(["abcdef", "gKZ"]);
    } finally { term.dispose(); }
  });
});
