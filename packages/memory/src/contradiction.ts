/**
 * Prefix/suffix structural contradiction detector ported from dsh-memory-plugin.
 * Example: "我的导师是张老师" vs "我的导师是李老师" -> contradiction.
 */
export function hasPrefixSuffixConflict(textA: string, textB: string): boolean {
  if (!textA || !textB || textA === textB) return false;

  const maxLen = Math.max(textA.length, textB.length);
  if (Math.abs(textA.length - textB.length) > maxLen * 0.5) {
    return false;
  }

  const minLen = Math.min(textA.length, textB.length);
  let i = 0;
  while (i < minLen && textA[i] === textB[i]) {
    i++;
  }

  let j = 0;
  while (j < minLen && textA[textA.length - 1 - j] === textB[textB.length - 1 - j]) {
    j++;
  }

  if (i >= 5 && j >= 2 && i + j < minLen) {
    const commonRatio = (i + j) / minLen;
    if (commonRatio < 0.5) return false;
    const midA = textA.slice(i, textA.length - j);
    const midB = textB.slice(i, textB.length - j);
    return midA !== midB;
  }

  return false;
}

export function detectContradictingFact<T extends { text: string; supersededBy?: string }>(
  newText: string,
  existingFacts: T[]
): T | null {
  for (const fact of existingFacts) {
    if (fact.supersededBy) continue;
    if (!fact.text) continue;
    if (fact.text === newText) return null;
    if (hasPrefixSuffixConflict(fact.text, newText)) {
      return fact;
    }
  }
  return null;
}

const SENSITIVE_PATTERNS = [
  /\b(?:sk|pk|ghp|gho|xoxb|xoxp)-[A-Za-z0-9_-]{16,}\b/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i,
  /(?:密码|口令|token|api[_ -]?key|secret|access[_ -]?token)\s*[:：=]\s*\S{6,}/i,
];

export function looksSensitiveSecret(text: string): boolean {
  return SENSITIVE_PATTERNS.some((re) => re.test(text));
}
