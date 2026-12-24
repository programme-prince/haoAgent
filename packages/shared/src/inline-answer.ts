export const INLINE_ANSWER_RETRY = "未能读取完整的提问结果，原文未改动，请重试。";

/** Only repair answer text. Repaired JSON must never supply edits to the daemon. */
function repairAnswerEscapes(source: string): string {
  let inString = false;
  // Consume escaped backslashes in pairs so an already encoded formula is unchanged.
  return source.replace(/\\(?:\\|["/]|u[\da-fA-F]{4}|[a-zA-Z]+|.)|\$\$?|["\r\n\t]/g, token => {
    if (token === '"') {
      inString = !inString;
      return token;
    }
    if (!inString) return token;
    if (token === "\n" || token === "\r" || token === "\t") return JSON.stringify(token).slice(1, -1);
    if (!token.startsWith("\\") || /^\\(?:[\\/"]|u[\da-fA-F]{4})$/.test(token)) return token;
    // A bare two-letter \n, \t, ... is a real JSON escape, but word tokens like
    // \theta, \frac, \note would otherwise decode into control characters.
    if (token.length === 2 && /^\\[bfnrt]$/.test(token)) return token;
    return "\\" + token;
  });
}

/** Decode a single protocol envelope, including replies cached by older desktop builds. */
export function unwrapInlineAnswer(raw: string): string | undefined {
  let source = raw.trim();
  if (source.startsWith('"')) {
    try {
      const inner: unknown = JSON.parse(source);
      if (typeof inner !== "string") return undefined;
      source = inner.trim();
    } catch { return undefined; }
  }
  // Fence stripping without a regex: `/^```(?:json)?\s*([\s\S]*?)\s*```$/` backtracks
  // polynomially on inputs of repeated whitespace (CodeQL js/polynomial-redos).
  const fence = source.match(/^```(?:json)?/i);
  if (fence && source.endsWith("```") && source.length >= fence[0].length + 3) {
    source = source.slice(fence[0].length, -3).trim();
  }
  if (!source.startsWith("{") || !/"reply"\s*:/.test(source)) return undefined;
  try {
    const obj = JSON.parse(repairAnswerEscapes(source));
    if (obj.mode !== "answer" && !(obj.mode === undefined && typeof obj.reply === "string" &&
        Array.isArray(obj.patches) && !obj.patches.length)) {
      return undefined;
    }
    return typeof obj.reply === "string" && obj.reply.trim() ? obj.reply.trim() : INLINE_ANSWER_RETRY;
  } catch {
    return /"mode"\s*:\s*"answer"/.test(source) ? INLINE_ANSWER_RETRY : undefined;
  }
}
