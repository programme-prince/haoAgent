export function telegramProviderId(botToken?: string): string | undefined {
  return /^[1-9]\d*(?=:)/.exec(botToken ?? "")?.[0];
}

export function telegramChatKind(externalId: string): "group" | "p2p" {
  return /^[1-9]\d*$/.test(externalId) ? "p2p" : "group";
}

/** Split plain text at line boundaries when possible, preserving every code point. */
export function splitImText(text: string, limit: number, measure: (text: string) => number): string[] {
  const chunks: string[] = [];
  let start = 0;
  let offset = 0;
  let size = 0;
  let lineEnd = 0;
  let sizeAtLineEnd = 0;
  for (const character of text) {
    const width = measure(character);
    if (size + width > limit) {
      const cut = lineEnd > start && size - sizeAtLineEnd + width <= limit ? lineEnd : offset;
      chunks.push(text.slice(start, cut));
      size = cut === lineEnd ? size - sizeAtLineEnd : 0;
      start = cut;
    }
    size += width;
    offset += character.length;
    if (character === "\n") {
      lineEnd = offset;
      sizeAtLineEnd = size;
    }
  }
  chunks.push(text.slice(start));
  return chunks;
}
