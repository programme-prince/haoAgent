export interface QuickOpenLocation {
  line?: number;
  column?: number;
}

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

export function scoreQuickOpenPath(path: string, query: string, recentRank = 0): number {
  const normalizedPath = path.toLocaleLowerCase();
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return recentRank * 100;
  if (!normalizedPath.includes(normalizedQuery)) return -1;
  const tokens = tokenize(normalizedQuery);
  const pathTokens = tokenize(normalizedPath);
  let score = 100 - normalizedPath.length / 100;
  if (normalizedPath === normalizedQuery) score += 500;
  if (normalizedPath.startsWith(normalizedQuery)) score += 120;
  if (normalizedPath.endsWith(`/${normalizedQuery}`)) score += 140;
  if (tokens.every(token => pathTokens.some(pathToken => pathToken.startsWith(token)))) score += 80;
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
