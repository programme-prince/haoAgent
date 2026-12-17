import type { MemoryCategory } from "@haoagent/shared";
import { cosineSimilarity } from "./embeddings.js";

const ENGLISH_STOP_WORDS = new Set(
  `a an the and or but is are was were be been being am do does did can could
would should will shall have has had i me my mine you your yours we our us
it its this that these those to of in on at for from with about what which
who when where why how please tell know remember`.split(/\s+/)
);

const CHINESE_QUERY_FILLER = new RegExp(
  [
    "怎么样|什么|怎么|如何|请问|帮我|我的|关于|之前|曾经|知道|记得",
    "这个|那个|这些|那些|问题|需要|不要|不用|没有|可以|是不是|不是|一个",
    "调用|工具|查询|记忆|解释|说明|回答|直接|根据|上下文|信息|内容",
    "采用|方法|时候|现在|今天|然后|这样|如果|因为|所以|但是|还是",
    "我们|你们|他们|一下|继续|接着|好的|好吧|算了|不用了",
    "最后|首先|其次|接下来|总之|综上|所述|上面|下面",
    "嗯|哦|呃|唉",
    "[我你他她它的了是有在和与吗呢吧啊呀谁哪这那些个之就都也很还要会能去说做个]",
  ].join("|"),
  "g"
);

const GENERIC_QUERY_NOUNS = new Set(
  "学校 学院 方法 方式 地方 东西 事情 情况 名字 时间 工作 问题 内容 结果 原因 thing things stuff".split(
    /\s+/
  )
);

const SEMANTIC_ONLY_FLOOR = 0.85;
const UNIT_PARTIAL_RUN_FRACTION = 0.5;
const UNIT_PARTIAL_MIN_RUN = 2;
const UNIT_PARTIAL_WEIGHT = 0.7;
const MIN_UNIT_COVERAGE = 0.7;

const MAX_QUERY_CHARS = 24000;
const MAX_SUBQUERY_CHARS = 768;

const TASK_PREFIX =
  /^(?:(?:请帮我|帮我|麻烦|继续|接着|检查|修复|优化|实现|分析|处理|完成|查看|介绍|比较|分别|请|再|也)\s*|(?:please|help me|implement|fix|check|review|explain|compare|optimize)\b\s*)+/i;

const STATUS_TAIL =
  /(?:目前|现在|当前)?的?(?:状态|进展|进度)(?!机|条)了?(?:(?:现在|目前|如何|怎么样|怎样|到哪(?:里)?|到什么程度|是什么|[呢吗啊]|\s)了?)*[？?！!。.]*$|(?:what(?:'s| is) (?:the )?)?(?:current )?(?:status|progress)(?: update| now| so far)?[?!.\s]*$/i;

const CODE_OR_LOG_LINE =
  /^(?:>|["“「]|\[?(?:DEBUG|INFO|WARN(?:ING)?|ERROR|TRACE)\b|\d{4}-\d{2}-\d{2}[ T]|Traceback|File "|at \S+\(|(?:def|class|import|from|const|let|var|function|return)\s|[{}\[\]])/i;

const TOKEN_CACHE_MAX = 4096;
const tokenCache = new Map<string, string[]>();

export function stripStatusTail(query: string): string {
  const stripped = query.replace(STATUS_TAIL, "").trim();
  let end = stripped.length;
  while (end > 0 && /[\s，,：:;]/.test(stripped[end - 1])) end--;
  return stripped.slice(0, end);
}

function isTopicEdgeChar(ch: string): boolean {
  return /\s/.test(ch) || ch === "," || ch === "，" || ch === ":" || ch === "：";
}

function trimTopicEdges(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isTopicEdgeChar(text[start])) start++;
  while (end > start && isTopicEdgeChar(text[end - 1])) end--;
  return text.slice(start, end);
}

const QUOTE_PAIRS: Record<string, string> = { '"': '"', "“": "”", "「": "」" };

function stripQuotedSpans(text: string): string {
  let out = "";
  let closer: string | null = null;
  let buffer = "";
  for (const ch of text) {
    if (closer) {
      if (ch === closer) {
        out += " ";
        closer = null;
        buffer = "";
      } else if (ch === "\n") {
        out += buffer + ch;
        closer = null;
        buffer = "";
      } else {
        buffer += ch;
      }
    } else if (Object.hasOwn(QUOTE_PAIRS, ch)) {
      closer = QUOTE_PAIRS[ch];
      buffer = ch;
    } else {
      out += ch;
    }
  }
  if (closer) out += buffer;
  return out;
}

export function tokenizeText(text: string): string[] {
  if (!text) return [];
  const cached = tokenCache.get(text);
  if (cached) return cached;

  const raw = text.match(/[\u4e00-\u9fff]+|[a-zA-Z0-9_]{2,}|\d+/g) ?? [];
  const tokens: string[] = [];
  for (const seg of raw) {
    if (/^[\u4e00-\u9fff]+$/.test(seg)) {
      if (seg.length >= 2) tokens.push(seg);
      for (let i = 0; i < seg.length - 1; i++) {
        tokens.push(seg.slice(i, i + 2));
      }
      if (seg.length === 1) {
        tokens.push(seg);
      }
    } else {
      tokens.push(seg.toLowerCase());
    }
  }

  if (tokenCache.size >= TOKEN_CACHE_MAX) {
    const firstKey = tokenCache.keys().next().value;
    if (firstKey !== undefined) tokenCache.delete(firstKey);
  }
  tokenCache.set(text, tokens);
  return tokens;
}

/**
 * Extract content-bearing phrases that a memory must cover.
 * Returns empty array for conversational filler such as "继续", "好", "嗯".
 */
export function queryContentUnits(query: string): string[] {
  const cleaned = stripStatusTail(query || "").replace(CHINESE_QUERY_FILLER, " ");
  const rawSegments = cleaned.match(/[\u4e00-\u9fff]+|[a-zA-Z0-9_]+/g) ?? [];
  const units: string[] = [];
  const seen = new Set<string>();

  for (const seg of rawSegments) {
    const unit = seg.toLowerCase();
    if (!unit) continue;
    if (ENGLISH_STOP_WORDS.has(unit) || GENERIC_QUERY_NOUNS.has(unit)) continue;
    if (unit.length <= 1 && !/^\d+$/.test(unit)) continue;
    if (!seen.has(unit)) {
      seen.add(unit);
      units.push(unit);
    }
  }
  return units;
}

/**
 * Extract up to 3 bounded local topics from a user turn, skipping fenced code, logs, and quotes.
 */
export function extractLocalQueries(rawQuery: string): string[] {
  let query = rawQuery || "";
  if (query.length > MAX_QUERY_CHARS) {
    const half = Math.floor(MAX_QUERY_CHARS / 2);
    query = query.slice(0, half) + "\n" + query.slice(-(half - 1));
  }

  const prose: string[] = [];
  const tasks: string[] = [];
  const fallback: string[] = [];
  let fenced = false;

  for (const line of query.split(/\r?\n/)) {
    const stripped = line.trim();
    if (stripped.startsWith("```") || stripped.startsWith("~~~")) {
      fenced = !fenced;
      continue;
    }
    if (!stripped) continue;
    fallback.push(stripped);
    if (fenced || CODE_OR_LOG_LINE.test(stripped)) continue;

    let cleaned = stripQuotedSpans(stripped).replace(/`([^`\n]*)`/g, "$1");
    if (TASK_PREFIX.test(cleaned) && queryContentUnits(cleaned.replace(TASK_PREFIX, "")).length === 0) {
      cleaned = stripped.replace(/["“”「」`]/g, "");
    }
    if (queryContentUnits(cleaned).length > 0) {
      prose.push(cleaned);
      const bulletStripped = cleaned.replace(/^(?:[-*]|\d+[.)、])\s*/, "");
      if (TASK_PREFIX.test(bulletStripped)) {
        tasks.push(cleaned);
      }
    }
  }

  const orderedProse = [...tasks, ...prose.filter((l) => !tasks.includes(l))];
  const text = (orderedProse.length > 0 ? orderedProse : fallback).join("\n");
  const topics = text.split(
    /[\n；;。！？!?、，,]+|(?:另外|此外|同时|还有|以及|并且)|\b(?:also|additionally|and then|and)\b/i
  );

  const queries: string[] = [];
  const seen = new Set<string>();
  for (let topic of topics) {
    topic = trimTopicEdges(
      topic.trimStart().replace(/^(?:[-*]|\d+[.)、])\s*/, "")
    );
    topic = stripStatusTail(topic);
    topic = topic.replace(TASK_PREFIX, "").trim();
    if (topic.length > MAX_SUBQUERY_CHARS) {
      const half = Math.floor(MAX_SUBQUERY_CHARS / 2);
      topic = topic.slice(0, half) + " " + topic.slice(-(half - 1));
    }
    const key = topic.replace(/\s+/g, "").toLowerCase();
    const isInventoryEn = /(?:know|remember).*(?:about me|my profile)/i.test(topic);
    if (key && !seen.has(key) && (queryContentUnits(topic).length > 0 || isInventoryEn)) {
      queries.push(topic);
      seen.add(key);
      if (queries.length === 3) break;
    }
  }

  return queries;
}

function sharedRunLength(unit: string, text: string): number {
  let best = 0;
  for (let start = 0; start < unit.length; start++) {
    let end = start + best + 1;
    while (end <= unit.length && text.includes(unit.slice(start, end))) {
      best = Math.max(best, end - start);
      end++;
    }
  }
  return best;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isAscii(str: string): boolean {
  return /^[\x00-\x7f]+$/.test(str);
}

export function computeUnitCoverage(
  unitWeights: Array<[string, number]>,
  text: string
): number {
  const total = unitWeights.reduce((acc, [, w]) => acc + w, 0);
  if (total <= 0 || !text) return 0;
  const lowered = text.toLowerCase();
  let matched = 0;

  for (const [unit, weight] of unitWeights) {
    if (isAscii(unit)) {
      const re = new RegExp(`(?<![0-9a-z])${escapeRegExp(unit)}(?![0-9a-z])`);
      if (re.test(lowered)) {
        matched += weight;
      }
      continue;
    }
    const run = sharedRunLength(unit, lowered);
    if (run >= unit.length) {
      matched += weight;
    } else if (
      run >= Math.max(UNIT_PARTIAL_MIN_RUN, Math.floor(unit.length * UNIT_PARTIAL_RUN_FRACTION))
    ) {
      matched += weight * UNIT_PARTIAL_WEIGHT;
    }
  }

  return matched / total;
}

function idf(docFreq: number, nDocs: number): number {
  return Math.log((Math.max(nDocs - docFreq, 0) + 0.5) / (docFreq + 0.5) + 1);
}

export function substringScore(query: string, docText: string): number {
  if (!query || !docText) return 0;
  let score = 0;

  const qCjk = query.replace(/[^\u4e00-\u9fff]/g, "");
  const dCjk = docText.replace(/[^\u4e00-\u9fff]/g, "");
  if (qCjk && dCjk) {
    if (dCjk.includes(qCjk)) {
      score = Math.max(score, 1.0);
    } else if (qCjk.includes(dCjk)) {
      score = Math.max(score, 0.8);
    } else {
      let maxOverlap = 0;
      const capLen = Math.min(qCjk.length, 32);
      for (let len = capLen; len >= 2; len--) {
        for (let start = 0; start <= qCjk.length - len; start++) {
          if (dCjk.includes(qCjk.slice(start, start + len))) {
            maxOverlap = len;
            break;
          }
        }
        if (maxOverlap > 0) break;
      }
      if (maxOverlap > 0) {
        score = Math.max(score, maxOverlap / qCjk.length);
      }
    }
  }

  const qEn = (query.toLowerCase().match(/[a-z]{2,}/g) ?? []).filter(
    (w) => !ENGLISH_STOP_WORDS.has(w)
  );
  const dEn = docText.toLowerCase().replace(/[^a-z\s]/g, " ");
  if (qEn.length > 0 && dEn.trim()) {
    let matched = 0;
    for (const w of qEn) {
      if (dEn.includes(w)) matched++;
    }
    score = Math.max(score, (matched / qEn.length) * 0.9);
  }

  return score;
}

function bm25Score(
  docTokens: string[],
  queryUnits: string[],
  docFreq: Map<string, number>,
  nDocs: number,
  avgDl: number,
  k1 = 1.5,
  b = 0.75
): number {
  if (docTokens.length === 0 || queryUnits.length === 0) return 0;

  const dl = docTokens.length;
  const tfMap = new Map<string, number>();
  for (const tok of docTokens) {
    tfMap.set(tok, (tfMap.get(tok) ?? 0) + 1);
  }

  // Expand query units into sub-tokens (bigrams for CJK) so BM25 aligns with tokenizeText
  const expandedQueryTokens = Array.from(
    new Set(queryUnits.flatMap((u) => tokenizeText(u)))
  );
  if (expandedQueryTokens.length === 0) return 0;

  let score = 0;
  for (const qt of expandedQueryTokens) {
    const tf = tfMap.get(qt) ?? 0;
    if (tf === 0) continue;
    const df = docFreq.get(qt) ?? 0;
    if (df === 0) continue;
    const termIdf = idf(df, nDocs);
    const tfNorm = (tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * dl) / Math.max(avgDl, 1)));
    score += termIdf * tfNorm;
  }

  return Math.min(1.0, score / Math.max(expandedQueryTokens.length, 1));
}

export interface SearchableMemoryDoc {
  type: "fact" | "experience";
  id: string;
  scope: string;
  category: MemoryCategory;
  text: string;
  importance: number; // 0..1
  updatedAt: string;
  supersededBy?: string;
  embedding?: Float32Array | null;
  // Experience-only fields
  title?: string;
  summary?: string;
  details?: string[];
}

export interface RankedMemoryDoc<T extends SearchableMemoryDoc = SearchableMemoryDoc> {
  doc: T;
  score: number;
  matchedBy: Array<"lexical" | "vector">;
  matchedDetail?: string;
  matchedQueries?: string[];
}

const CATEGORY_BOOST: Record<MemoryCategory, number> = {
  identity: 0.1,
  preference: 0.08,
  decision: 0.05,
  lesson: 0.05,
  general: 0.02,
};

function stableKey(doc: SearchableMemoryDoc): string {
  return `${doc.type}:${doc.text.replace(/\s+/g, "").toLowerCase()}:${doc.id}`;
}

export function rankMemoryCandidates<T extends SearchableMemoryDoc>(
  query: string,
  documents: T[],
  options: {
    topK?: number;
    minScore?: number;
    semanticThreshold?: number;
    queryEmbedding?: Float32Array | null;
    nowMs?: number;
  } = {}
): Array<RankedMemoryDoc<T>> {
  const topK = options.topK ?? 5;
  const minScore = options.minScore ?? 0.05;
  const semanticThreshold = options.semanticThreshold ?? 0.35;
  const queryEmbedding = options.queryEmbedding ?? null;
  const nowMs = options.nowMs ?? Date.now();

  const activeDocs = documents.filter((d) => !d.supersededBy);
  if (activeDocs.length === 0 || !query.trim() || topK <= 0) return [];

  const queryUnits = queryContentUnits(query);
  const lexicalQuery = stripStatusTail(query).replace(CHINESE_QUERY_FILLER, " ").trim();
  if (queryUnits.length === 0) return [];

  const nDocs = activeDocs.length;
  const docFreq = new Map<string, number>();
  const docTokensList: string[][] = [];
  const loweredTexts: string[] = [];

  for (const doc of activeDocs) {
    const tokens = tokenizeText(doc.text);
    docTokensList.push(tokens);
    loweredTexts.push(doc.text.toLowerCase());
    for (const t of new Set(tokens)) {
      docFreq.set(t, (docFreq.get(t) ?? 0) + 1);
    }
  }

  const unitWeights: Array<[string, number]> = queryUnits.map((unit) => {
    const matching = loweredTexts.reduce((count, t) => count + (t.includes(unit) ? 1 : 0), 0);
    return [unit, idf(matching, nDocs)];
  });

  const totalDl = docTokensList.reduce((sum, list) => sum + list.length, 0);
  const avgDl = totalDl / Math.max(docTokensList.length, 1);

  const scored: Array<RankedMemoryDoc<T>> = [];

  for (let i = 0; i < activeDocs.length; i++) {
    const doc = activeDocs[i];
    const bm25 = bm25Score(docTokensList[i], queryUnits, docFreq, nDocs, avgDl);
    const sub = substringScore(lexicalQuery, doc.text);
    const coverage = computeUnitCoverage(unitWeights, doc.text);
    const lexicalOk = coverage >= MIN_UNIT_COVERAGE;

    let sem = 0;
    const hasDocVector = Boolean(queryEmbedding && doc.embedding);
    if (queryEmbedding && doc.embedding) {
      sem = Math.max(0, cosineSimilarity(queryEmbedding, doc.embedding));
    }

    const vectorPass = sem >= Math.max(SEMANTIC_ONLY_FLOOR, semanticThreshold);
    if (!lexicalOk && !vectorPass) {
      continue;
    }

    let score = bm25 * 0.3 + sub * 0.2;
    const matchedBy: Array<"lexical" | "vector"> = [];
    if (lexicalOk) matchedBy.push("lexical");
    if (hasDocVector && sem >= semanticThreshold && (lexicalOk || sem >= SEMANTIC_ONLY_FLOOR)) {
      score += sem * 0.2;
      matchedBy.push("vector");
    }

    // Importance (0..0.15)
    score += Math.max(0, Math.min(1, doc.importance)) * 0.15;
    // Category boost (0..0.10)
    score += CATEGORY_BOOST[doc.category] ?? 0.02;
    // Freshness decay (0..0.05)
    const updatedMs = Date.parse(doc.updatedAt);
    if (Number.isFinite(updatedMs)) {
      const daysOld = Math.max(0, (nowMs - updatedMs) / 86_400_000);
      score += Math.max(0, 0.05 - daysOld * 0.002);
    } else {
      score += 0.025;
    }

    const maxPossible = hasDocVector ? 1.0 : 0.8;
    const normalized = Math.min(1.0, score / maxPossible);
    if (normalized < minScore) continue;

    // For experiences, locate the most relevant detail line
    let matchedDetail: string | undefined;
    if (doc.type === "experience" && Array.isArray(doc.details) && doc.details.length > 0) {
      let bestDetailScore = -1;
      for (const detail of doc.details) {
        const dCov = computeUnitCoverage(unitWeights, detail);
        const dSub = substringScore(lexicalQuery, detail);
        const combined = dCov * 0.7 + dSub * 0.3;
        if (combined > bestDetailScore) {
          bestDetailScore = combined;
          matchedDetail = detail;
        }
      }
      if (bestDetailScore <= 0) {
        matchedDetail = doc.details[0];
      }
    }

    scored.push({
      doc,
      score: Number(normalized.toFixed(4)),
      matchedBy,
      matchedDetail,
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return stableKey(a.doc).localeCompare(stableKey(b.doc));
  });

  return scored.slice(0, topK);
}

export function rankMemoryQueries<T extends SearchableMemoryDoc>(
  queries: string[],
  documents: T[],
  options: {
    topK?: number;
    minScore?: number;
    semanticThreshold?: number;
    queryEmbeddings?: Map<string, Float32Array | null>;
    nowMs?: number;
  } = {}
): Array<RankedMemoryDoc<T>> {
  const topK = options.topK ?? 5;
  const merged = new Map<string, RankedMemoryDoc<T>>();

  for (const query of queries.slice(0, 3)) {
    const queryEmbedding = options.queryEmbeddings?.get(query) ?? null;
    const hits = rankMemoryCandidates(query, documents, {
      ...options,
      topK: documents.length,
      queryEmbedding,
    });
    for (const hit of hits) {
      const key =
        hit.doc.type === "experience"
          ? `experience:${hit.doc.id}`
          : `fact:${hit.doc.text.replace(/\s+/g, "").toLowerCase()}`;
      const prev = merged.get(key);
      if (!prev) {
        merged.set(key, { ...hit, matchedQueries: [query] });
      } else {
        const matchedQueries = [...(prev.matchedQueries ?? []), query];
        if (
          hit.score > prev.score ||
          (hit.score === prev.score && stableKey(hit.doc) < stableKey(prev.doc))
        ) {
          merged.set(key, { ...hit, matchedQueries });
        } else {
          prev.matchedQueries = matchedQueries;
        }
      }
    }
  }

  return Array.from(merged.values())
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return stableKey(a.doc).localeCompare(stableKey(b.doc));
    })
    .slice(0, Math.max(0, topK));
}
