import fs from "node:fs";
import path from "node:path";
import type { ToolCallSnapshot } from "@haoagent/shared";

const MAX_SNAPSHOT_BYTES = 512 * 1024;
const BINARY_PROBE_BYTES = 8 * 1024;
const MAX_MYERS_EDIT_DISTANCE = 1500;
const MAX_PATCH_LINES = 600;
const DEFAULT_CONTEXT_LINES = 3;

export interface FileContentSnapshot {
  rawPath: string;
  resolvedPath: string;
  existed: boolean;
  content: string;
  skipped?: boolean;
}

interface DiffOp {
  kind: " " | "-" | "+";
  text: string;
  oldLine: number;
  newLine: number;
}

function splitLines(text: string): string[] {
  if (!text) return [];
  return text.replace(/\r?\n$/, "").split(/\r?\n/);
}

function looksBinary(buf: Buffer): boolean {
  const limit = Math.min(buf.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function readUtf8FileForDiff(resolvedPath: string): { existed: boolean; content: string; skipped?: boolean } {
  try {
    const stat = fs.statSync(resolvedPath);
    if (!stat.isFile() || stat.size > MAX_SNAPSHOT_BYTES) {
      return { existed: true, content: "", skipped: true };
    }
    const buf = fs.readFileSync(resolvedPath);
    if (looksBinary(buf)) {
      return { existed: true, content: "", skipped: true };
    }
    return { existed: true, content: buf.toString("utf8") };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return { existed: false, content: "" };
    }
    return { existed: false, content: "", skipped: true };
  }
}

export function captureFileSnapshot(rawPath: string, cwd?: string): FileContentSnapshot {
  const resolvedPath = path.isAbsolute(rawPath)
    ? rawPath
    : path.resolve(cwd || process.cwd(), rawPath);
  const state = readUtf8FileForDiff(resolvedPath);
  return {
    rawPath,
    resolvedPath,
    existed: state.existed,
    content: state.content,
    ...(state.skipped ? { skipped: true } : {}),
  };
}

function diffMidMyers(aMid: string[], bMid: string[]): Array<{ kind: " " | "-" | "+"; text: string }> {
  const n = aMid.length;
  const m = bMid.length;
  const maxD = Math.min(n + m, MAX_MYERS_EDIT_DISTANCE);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];

  let foundD = -1;
  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && aMid[x] === bMid[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD >= 0) break;
  }

  if (foundD < 0) {
    return [
      ...aMid.map((text) => ({ kind: "-" as const, text })),
      ...bMid.map((text) => ({ kind: "+" as const, text })),
    ];
  }

  const revOps: Array<{ kind: " " | "-" | "+"; text: string }> = [];
  let x = n;
  let y = m;
  for (let step = foundD; step > 0; step--) {
    const prevV = trace[step];
    const k = x - y;
    const prevK =
      k === -step || (k !== step && prevV[offset + k - 1] < prevV[offset + k + 1])
        ? k + 1
        : k - 1;
    const prevX = prevV[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      revOps.push({ kind: " ", text: aMid[x - 1] });
      x--;
      y--;
    }
    if (x === prevX) {
      revOps.push({ kind: "+", text: bMid[prevY] });
      y--;
    } else {
      revOps.push({ kind: "-", text: aMid[prevX] });
      x--;
    }
  }
  while (x > 0 && y > 0) {
    revOps.push({ kind: " ", text: aMid[x - 1] });
    x--;
    y--;
  }
  revOps.reverse();
  return revOps;
}

function capPatchLines(lines: string[]): string[] {
  if (lines.length <= MAX_PATCH_LINES) return lines;
  const omitted = lines.length - MAX_PATCH_LINES;
  return [...lines.slice(0, MAX_PATCH_LINES), `\\ ... 省略其余 ${omitted} 行差异`];
}

export function buildUnifiedDiffLines(
  before: string,
  after: string,
  contextLines = DEFAULT_CONTEXT_LINES
): string[] {
  const oldLines = splitLines(before);
  const newLines = splitLines(after);
  const n = oldLines.length;
  const m = newLines.length;

  let prefix = 0;
  while (prefix < n && prefix < m && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    oldLines[n - 1 - suffix] === newLines[m - 1 - suffix]
  ) {
    suffix++;
  }
  if (prefix + suffix === n && prefix + suffix === m) {
    return [];
  }

  const aMid = oldLines.slice(prefix, n - suffix);
  const bMid = newLines.slice(prefix, m - suffix);
  const midOps = diffMidMyers(aMid, bMid);

  const leadingStart = Math.max(0, prefix - contextLines);
  const trailingEnd = Math.min(n, n - suffix + contextLines);

  const ops: DiffOp[] = [];
  let oldLine = leadingStart + 1;
  let newLine = leadingStart + 1;

  for (let i = leadingStart; i < prefix; i++) {
    ops.push({ kind: " ", text: oldLines[i], oldLine, newLine });
    oldLine++;
    newLine++;
  }
  for (const op of midOps) {
    ops.push({ kind: op.kind, text: op.text, oldLine, newLine });
    if (op.kind === " ") {
      oldLine++;
      newLine++;
    } else if (op.kind === "-") {
      oldLine++;
    } else {
      newLine++;
    }
  }
  for (let i = n - suffix; i < trailingEnd; i++) {
    ops.push({ kind: " ", text: oldLines[i], oldLine, newLine });
    oldLine++;
    newLine++;
  }

  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].kind !== " ") changeIndices.push(i);
  }
  if (changeIndices.length === 0) return [];

  const result: string[] = [];
  let groupStart = changeIndices[0];
  let groupEnd = changeIndices[0];

  const emitHunk = (startChange: number, endChange: number) => {
    const start = Math.max(0, startChange - contextLines);
    const end = Math.min(ops.length - 1, endChange + contextLines);
    const slice = ops.slice(start, end + 1);
    let oldCount = 0;
    let newCount = 0;
    for (const op of slice) {
      if (op.kind !== "+") oldCount++;
      if (op.kind !== "-") newCount++;
    }
    const first = slice[0];
    const oldStart = oldCount === 0 ? Math.max(0, first.oldLine - 1) : first.oldLine;
    const newStart = newCount === 0 ? Math.max(0, first.newLine - 1) : first.newLine;
    result.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      result.push(`${op.kind}${op.text}`);
    }
  };

  for (let i = 1; i < changeIndices.length; i++) {
    const idx = changeIndices[i];
    if (idx - groupEnd - 1 <= contextLines * 2) {
      groupEnd = idx;
    } else {
      emitHunk(groupStart, groupEnd);
      groupStart = idx;
      groupEnd = idx;
    }
  }
  emitHunk(groupStart, groupEnd);

  return capPatchLines(result);
}

export function buildFilePatchFromSnapshot(
  snapshot: FileContentSnapshot
): ToolCallSnapshot["filePatch"] | undefined {
  if (snapshot.skipped) return undefined;
  const after = readUtf8FileForDiff(snapshot.resolvedPath);
  if (after.skipped || !after.existed) return undefined;

  if (!snapshot.existed) {
    const lines = capPatchLines(splitLines(after.content).map((line) => `+${line}`));
    return {
      path: snapshot.rawPath,
      kind: "create",
      lines,
    };
  }

  if (snapshot.content === after.content) return undefined;
  const lines = buildUnifiedDiffLines(snapshot.content, after.content);
  if (lines.length === 0) return undefined;
  return {
    path: snapshot.rawPath,
    kind: "update",
    lines,
  };
}
