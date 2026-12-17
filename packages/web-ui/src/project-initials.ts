/**
 * Derives the 1–2 character badge text for a project name.
 * Pure CJK names without separators yield a single character so they fit in the 20px sidebar badge.
 */
export function initials(name: string): string {
  const trimmed = name.trim();
  const words = trimmed.split(/[-_ .]+|(?=[A-Z][a-z])/).filter(Boolean);
  if (words.length > 1) {
    return Array.from(words.map((word) => Array.from(word)[0]).join(""))
      .slice(0, 2)
      .join("")
      .toUpperCase() || "P";
  }
  const chars = Array.from(trimmed);
  const narrow = chars.length > 1 && chars.slice(0, 2).every((char) => char.charCodeAt(0) <= 0x7f);
  return (narrow ? chars.slice(0, 2) : chars.slice(0, 1)).join("").toUpperCase() || "P";
}
