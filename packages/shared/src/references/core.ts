export const REFERENCE_KINDS = [
  "file",
  "project",
  "host",
  "bot",
  "skill",
  "channel",
  "message",
  "item",
  "memory",
  "mcp",
] as const;

export type ReferenceKind = (typeof REFERENCE_KINDS)[number];

const KIND_SET = new Set<string>(REFERENCE_KINDS);

export interface ParsedReference {
  raw: string;
  label: string;
  uri: string;
  kind: ReferenceKind;
  id: string;
}

export interface ResolvedReferenceCard {
  uri: string;
  kind: ReferenceKind;
  id: string;
  title: string;
  summary: string;
  missing?: boolean;
  content?: string;
  meta?: Record<string, string | number | boolean>;
}

/**
 * Builds a canonical `hao://<kind>/<id>` URI.
 */
export function buildReferenceUri(kind: ReferenceKind, id: string): string {
  const encodedId = id
    .split("/")
    .map((segment) =>
      encodeURIComponent(segment).replace(/\(/g, "%28").replace(/\)/g, "%29")
    )
    .join("/");
  return `hao://${kind}/${encodedId}`;
}

/**
 * Formats an inline Markdown reference token: `@[label](hao://kind/id)`.
 */
export function formatReferenceToken(kind: ReferenceKind, id: string, label: string): string {
  const safeLabel = label.replace(/[\[\]]/g, " ").trim() || id;
  return `@[${safeLabel}](${buildReferenceUri(kind, id)})`;
}

/**
 * Parses a canonical `hao://<kind>/<id>` URI, returning null for unsupported schemes/kinds.
 */
export function parseReferenceUri(uri: string): { kind: ReferenceKind; id: string } | null {
  const trimmed = uri.trim();
  if (!trimmed.startsWith("hao://")) return null;
  const rest = trimmed.slice("hao://".length);
  const slashIdx = rest.indexOf("/");
  if (slashIdx <= 0) return null;
  const kind = rest.slice(0, slashIdx);
  const rawId = rest.slice(slashIdx + 1).trim();
  if (!KIND_SET.has(kind) || !rawId) return null;
  try {
    const segments = rawId.split("/");
    if (segments.some((seg) => !seg)) return null;
    const decoded = segments.map((seg) => decodeURIComponent(seg)).join("/");
    if (decoded.includes("\0")) return null;
    return { kind: kind as ReferenceKind, id: decoded };
  } catch {
    return null;
  }
}

const REFERENCE_TOKEN_RE = /@?\[([^\]]+)\]\((hao:\/\/[a-z]+\/[^)\s]+)\)/g;

/**
 * Extracts all unique `hao://` references embedded in Markdown text.
 */
export function extractReferencesFromText(text: string): ParsedReference[] {
  if (!text || !text.includes("hao://")) return [];
  const results: ParsedReference[] = [];
  const seen = new Set<string>();
  REFERENCE_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = REFERENCE_TOKEN_RE.exec(text)) !== null) {
    const [raw, label, uri] = match;
    const parsed = parseReferenceUri(uri);
    if (!parsed) continue;
    const canonicalUri = buildReferenceUri(parsed.kind, parsed.id);
    if (seen.has(canonicalUri)) continue;
    seen.add(canonicalUri);
    results.push({
      raw,
      label: label.trim(),
      uri: canonicalUri,
      kind: parsed.kind,
      id: parsed.id,
    });
  }
  return results;
}

/**
 * Renders a compact `<referenced_objects>` context block containing short cards
 * (not full file contents) so agents can selectively resolve full details on demand.
 */
function escapeXmlText(value: string): string {
  return value.replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function buildReferencedObjectsBlock(cards: ResolvedReferenceCard[]): string {
  if (cards.length === 0) return "";
  const lines = cards.map((card) => {
    const safeUri = escapeXmlText(card.uri);
    if (card.missing) {
      return `- [${card.kind}] ${safeUri} (missing — object not found)`;
    }
    const cleanTitle = escapeXmlText(card.title.replace(/\s+/g, " ").trim().slice(0, 120));
    const cleanSummary = escapeXmlText(card.summary.replace(/\s+/g, " ").trim().slice(0, 180));
    return cleanSummary
      ? `- [${card.kind}] **${cleanTitle}** (${safeUri}): ${cleanSummary}`
      : `- [${card.kind}] **${cleanTitle}** (${safeUri})`;
  });
  return [
    "<referenced_objects>",
    ...lines,
    "</referenced_objects>",
  ].join("\n");
}
