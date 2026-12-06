export interface SqliteStatementLike {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
}

/**
 * 将中英文混合文本切分为适合 SQLite FTS5 unicode61 检索的词元：
 * - 英文/数字连续串转小写保留整词
 * - CJK 连续串切分为重叠二元语法（bigram），单字保留原字
 */
export function tokenizeForFts(text: string): string {
  const tokens: string[] = [];
  const lowered = text.toLowerCase();

  // 英文、数字、下划线词元
  const latinMatches = lowered.match(/[a-z0-9_]+/g);
  if (latinMatches) {
    for (const m of latinMatches) {
      if (m.length > 0) tokens.push(m);
    }
  }

  // 中日韩字符连续片段 -> bigram
  const cjkRuns = text.match(/[\u4e00-\u9fff\u3400-\u4dbf]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      if (run.length === 1) {
        tokens.push(run);
      } else {
        for (let i = 0; i < run.length - 1; i++) {
          tokens.push(run.slice(i, i + 2));
        }
      }
    }
  }

  return tokens.join(" ");
}

/**
 * 构造安全的 FTS5 MATCH 表达式（自动转义引号，避免特殊字符触发语法错误）
 */
export function buildFtsMatchQuery(query: string): string {
  const rawTokens = tokenizeForFts(query)
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);

  if (rawTokens.length === 0) return "";
  const unique = Array.from(new Set(rawTokens)).slice(0, 24);
  return unique.map((tok) => `"${tok.replace(/"/g, '""')}"`).join(" OR ");
}
