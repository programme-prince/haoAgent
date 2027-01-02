export interface QuickOpenLocation {
  line?: number;
  column?: number;
}

export const MAX_QUICK_OPEN_VISIBLE_RESULTS = 200;

export function parseQuickOpenInput(input: string): { query: string; location: QuickOpenLocation } {
  const match = input.match(/^(.*?)(?::(\d+)(?::(\d+))?)?$/);
  if (!match) return { query: input.trim(), location: {} };
  const line = match[2] ? Number(match[2]) : undefined;
  const column = match[3] ? Number(match[3]) : undefined;
  return {
    query: (match[1] ?? "").trim(),
    location: {
      ...(line && line > 0 ? { line } : {}),
      ...(column && column > 0 ? { column } : {}),
    },
  };
}

function tokenize(value: string): string[] {
  return value.toLocaleLowerCase().split(/[\\/._\-\s]+/).filter(Boolean);
}

function isSubsequence(needle: string, haystack: string): boolean {
  let cursor = 0;
  for (let i = 0; i < haystack.length && cursor < needle.length; i += 1) {
    if (haystack[i] === needle[cursor]) cursor += 1;
  }
  return cursor === needle.length;
}

export function scoreQuickOpenPath(path: string, query: string, recentRank = 0): number {
  const normalizedPath = path.toLocaleLowerCase();
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return recentRank * 100;
  const tokens = tokenize(normalizedQuery);
  const pathTokens = tokenize(normalizedPath);
  if (normalizedPath.includes(normalizedQuery)) {
    let score = 100 - normalizedPath.length / 100;
    if (normalizedPath === normalizedQuery) score += 500;
    if (normalizedPath.startsWith(normalizedQuery)) score += 120;
    if (normalizedPath.endsWith(`/${normalizedQuery}`)) score += 140;
    if (tokens.every(token => pathTokens.some(pathToken => pathToken.startsWith(token)))) score += 80;
    return score + recentRank * 60;
  }
  if (tokens.length === 0) return -1;
  // Fuzzy fallback for multi-token or abbreviated queries such as "comp app" or "sapp":
  // every token must either appear inside the path or as an ordered subsequence of it.
  const everyTokenPresent = tokens.every(token =>
    normalizedPath.includes(token) || isSubsequence(token, normalizedPath)
  );
  if (!everyTokenPresent) return -1;
  let score = 40 - normalizedPath.length / 100;
  if (tokens.every(token => pathTokens.some(pathToken => pathToken.startsWith(token)))) score += 60;
  else if (tokens.every(token => normalizedPath.includes(token))) score += 40;
  return score + recentRank * 60;
}

export function filterQuickOpenPaths(paths: string[], query: string, recentPaths: string[] = []): string[] {
  const recent = new Map(recentPaths.map((path, index) => [path, recentPaths.length - index]));
  return paths
    .map(path => ({ path, score: scoreQuickOpenPath(path, query, recent.get(path) ?? 0) }))
    .filter(row => row.score >= 0)
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path, undefined, { sensitivity: "base" }))
    .map(row => row.path);
}

/** Bounds the number of rows rendered by Quick Open so huge workspaces cannot freeze the dialog. */
export function sliceQuickOpenResults(
  results: string[],
  limit = MAX_QUICK_OPEN_VISIBLE_RESULTS,
): { visible: string[]; hidden: number } {
  if (results.length <= limit) return { visible: results, hidden: 0 };
  return { visible: results.slice(0, limit), hidden: results.length - limit };
}
