export const MENTION_ALL_TOKENS = ["all", "everyone", "所有人", "全体成员"] as const;
const ALL_MENTIONS = new Set<string>(MENTION_ALL_TOKENS);

export function isMentionAllToken(token: string): boolean {
  return ALL_MENTIONS.has(token.trim().toLowerCase());
}

export function parseGroupMentions(
  content: string,
  bots: ReadonlyArray<{ id: string; name: string }>
): string[] {
  if (!content.includes("@")) return [];

  const byToken = new Map<string, string>();
  for (const bot of bots) {
    byToken.set(bot.name.toLowerCase(), bot.id);
  }
  for (const bot of bots) {
    byToken.set(bot.id.toLowerCase(), bot.id);
  }
  for (const token of ALL_MENTIONS) byToken.set(token, "all");

  const alternatives = [...byToken.keys()]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map((token) => {
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return /[a-z0-9_-]$/i.test(token) ? `${escaped}(?![a-z0-9_-])` : escaped;
    });
  const pattern = new RegExp(`(?<![a-z0-9_])@(${alternatives.join("|")})`, "gi");
  const text = content.replace(/^[ \t]*>[^\n]*/gm, "");
  const result = [...text.matchAll(pattern)].map((match) => byToken.get(match[1].toLowerCase())!);
  return result.includes("all") ? ["all"] : [...new Set(result)];
}
