export interface ConflictBlock {
  startLine: number;
  baseLine: number;
  separatorLine: number;
  endLine: number;
}

const CONFLICT_START_RE = /^<{7}(?: |$)/;
const CONFLICT_BASE_RE = /^\|{7}(?: |$)/;
const CONFLICT_SEP_RE = /^={7}$/;
const CONFLICT_END_RE = /^>{7}(?: |$)/;

export function findConflictBlocks(lines: readonly string[]): ConflictBlock[] {
  const blocks: ConflictBlock[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!CONFLICT_START_RE.test(lines[i])) continue;
    let baseIdx = -1;
    let sepIdx = -1;
    let endIdx = -1;
    for (let j = i + 1; j < lines.length; j++) {
      const text = lines[j];
      if (CONFLICT_START_RE.test(text)) break;
      if (sepIdx < 0 && baseIdx < 0 && CONFLICT_BASE_RE.test(text)) {
        baseIdx = j;
      } else if (sepIdx < 0 && CONFLICT_SEP_RE.test(text)) {
        sepIdx = j;
      } else if (sepIdx >= 0 && CONFLICT_END_RE.test(text)) {
        endIdx = j;
        break;
      }
    }
    if (sepIdx >= 0 && endIdx > sepIdx) {
      blocks.push({
        startLine: i + 1,
        baseLine: baseIdx >= 0 ? baseIdx + 1 : 0,
        separatorLine: sepIdx + 1,
        endLine: endIdx + 1,
      });
      i = endIdx;
    }
  }
  return blocks;
}

export function resolveConflictBlockText(
  lines: readonly string[],
  block: ConflictBlock,
  side: "current" | "incoming",
): { startLine: number; endLine: number; text: string; deleteFullLines: boolean } {
  const chosenLines =
    side === "current"
      ? lines.slice(block.startLine, (block.baseLine > 0 ? block.baseLine : block.separatorLine) - 1)
      : lines.slice(block.separatorLine, block.endLine - 1);
  return {
    startLine: block.startLine,
    endLine: block.endLine,
    text: chosenLines.join("\n"),
    deleteFullLines: chosenLines.length === 0,
  };
}
