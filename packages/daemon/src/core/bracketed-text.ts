/** Replace each opening bracket through the next closing bracket in one pass. */
export function replaceBracketedText(text: string, replacement: (length: number) => string): string {
  const parts: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    const start = text.indexOf("[", offset);
    if (start < 0) break;
    const end = text.indexOf("]", start + 1);
    if (end < 0) break;
    parts.push(text.slice(offset, start), replacement(end - start + 1));
    offset = end + 1;
  }
  return parts.length === 0 ? text : parts.join("") + text.slice(offset);
}
