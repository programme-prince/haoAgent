const STREAMED_DEDUP_FULL_LIMIT = 64 * 1024;
const STREAMED_DEDUP_TAIL_LIMIT = 4 * 1024;

export interface StreamedCommandOutputState {
  receivedDelta: boolean;
  emittedChars: number;
  fullText: string | null;
  tail: string;
}

export function createStreamedCommandOutputState(): StreamedCommandOutputState {
  return { receivedDelta: false, emittedChars: 0, fullText: "", tail: "" };
}

export function recordStreamedCommandDelta(state: StreamedCommandOutputState, delta: string): void {
  if (!delta) return;
  state.receivedDelta = true;
  state.emittedChars += delta.length;
  if (state.fullText !== null) {
    if (state.fullText.length + delta.length <= STREAMED_DEDUP_FULL_LIMIT) {
      state.fullText += delta;
    } else {
      state.fullText = null;
    }
  }
  const combined = state.tail + delta;
  state.tail =
    combined.length > STREAMED_DEDUP_TAIL_LIMIT
      ? combined.slice(-STREAMED_DEDUP_TAIL_LIMIT)
      : combined;
}

/**
 * Computes only the portion of `aggregatedOutput` not already delivered via live output deltas.
 * Prevents duplicating streamed chunks when a command tool completes.
 */
export function computeMissingCommandOutput(
  state: StreamedCommandOutputState | undefined,
  aggregatedOutput: string
): string {
  if (!aggregatedOutput) return "";
  if (!state || !state.receivedDelta) return aggregatedOutput;
  if (state.fullText !== null) {
    if (aggregatedOutput === state.fullText) return "";
    if (aggregatedOutput.startsWith(state.fullText)) {
      return aggregatedOutput.slice(state.fullText.length);
    }
    if (state.fullText.includes(aggregatedOutput)) return "";
    const normAgg = aggregatedOutput.replace(/\r\n/g, "\n");
    const normFull = state.fullText.replace(/\r\n/g, "\n");
    if (normAgg === normFull || normFull.includes(normAgg)) return "";
    if (normAgg.startsWith(normFull)) return normAgg.slice(normFull.length);
    return "";
  }
  if (aggregatedOutput.length <= state.emittedChars) return "";
  if (state.tail.length >= 32) {
    const idx = aggregatedOutput.lastIndexOf(state.tail);
    if (idx >= 0) return aggregatedOutput.slice(idx + state.tail.length);
  }
  return "";
}
