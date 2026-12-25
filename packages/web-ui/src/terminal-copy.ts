const MAX_OSC52_DECODED_BYTES = 1024 * 1024;

/**
 * Strips the common leading whitespace (spaces or tabs) across all non-empty lines.
 */
export function dedentSelection(raw: string): string {
  if (!raw) return "";
  const lines = raw.split(/\r?\n/);
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) return raw;
  const minIndent = Math.min(
    ...nonEmpty.map((line) => line.match(/^[ \t]*/)?.[0].length ?? 0)
  );
  if (minIndent === 0) return raw;
  return lines
    .map((line) => (line.trim().length === 0 ? "" : line.slice(minIndent)))
    .join("\n");
}

/**
 * Parses an OSC 52 payload (`<selection>;<base64>`).
 * Rejects clipboard read queries (`?`) and payloads exceeding 1MB decoded size.
 */
export function decodeOsc52ClipboardPayload(data: string): string | null {
  const semi = data.indexOf(";");
  if (semi < 0) return null;
  const payload = data.slice(semi + 1).trim();
  if (!payload || payload === "?") return null;
  if (payload.length > Math.ceil((MAX_OSC52_DECODED_BYTES * 4) / 3) + 4) return null;
  try {
    const binary = atob(payload);
    if (binary.length > MAX_OSC52_DECODED_BYTES) return null;
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}
