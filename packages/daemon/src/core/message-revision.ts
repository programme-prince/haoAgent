import { INLINE_ANSWER_RETRY, unwrapInlineAnswer } from "@haoagent/shared";
import type {
  MessageRevisionPatch,
  MessageRevisionRecord,
  MessageTimelineBlock,
} from "@haoagent/shared";

export interface RawRevisionPatch {
  find: string;
  replace: string;
}

export interface ParsedRevisionResponse {
  mode: "revise" | "answer";
  reply: string;
  patches: RawRevisionPatch[];
}

export interface RevisionAnchor {
  selectedText: string;
  prefixContext?: string;
  suffixContext?: string;
}

export const INLINE_REVISION_PROMPT_TAG = "[HAOAGENT_INLINE_REVISION]";

/**
 * 将 Markdown 片段轻量化转换为接近前端渲染后的纯文本，用于上下文打分与高亮定位。
 */
export function stripMarkdownToPlainText(markdown: string): string {
  if (!markdown) return "";
  return markdown
    .replace(/\r\n/g, "\n")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([\s\S]+?)\*\*/g, "$1")
    .replace(/__([\s\S]+?)__/g, "$1")
    .replace(/~~([\s\S]+?)~~/g, "$1")
    .replace(/(^|[^\w])\*([^*\n]+)\*(?!\w)/g, "$1$2")
    .replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, "$1$2")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/gm, "")
    .replace(/\|/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeForContextScore(text: string): string {
  return stripMarkdownToPlainText(text).replace(/\s+/g, "").toLowerCase();
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  if (!needle) return [];
  const positions: number[] = [];
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    positions.push(idx);
    idx = haystack.indexOf(needle, idx + Math.max(1, needle.length));
  }
  return positions;
}

function scoreOccurrence(
  haystack: string,
  index: number,
  matchLen: number,
  prefixContext: string,
  suffixContext: string
): number {
  let score = 0;
  const wantPrefix = normalizeForContextScore(prefixContext);
  const wantSuffix = normalizeForContextScore(suffixContext);
  if (wantPrefix) {
    const before = normalizeForContextScore(haystack.slice(Math.max(0, index - 160), index));
    let matched = 0;
    const maxLen = Math.min(wantPrefix.length, before.length);
    for (let i = 1; i <= maxLen; i++) {
      if (wantPrefix[wantPrefix.length - i] === before[before.length - i]) {
        matched++;
      } else {
        break;
      }
    }
    score += matched * 3;
    const tail = wantPrefix.slice(-12);
    if (tail && before.includes(tail)) score += 20;
  }
  if (wantSuffix) {
    const after = normalizeForContextScore(
      haystack.slice(index + matchLen, Math.min(haystack.length, index + matchLen + 160))
    );
    let matched = 0;
    const maxLen = Math.min(wantSuffix.length, after.length);
    for (let i = 0; i < maxLen; i++) {
      if (wantSuffix[i] === after[i]) {
        matched++;
      } else {
        break;
      }
    }
    score += matched * 3;
    const head = wantSuffix.slice(0, 12);
    if (head && after.includes(head)) score += 20;
  }
  return score;
}

function pickBestOccurrence(
  haystack: string,
  needle: string,
  prefixContext = "",
  suffixContext = ""
): number {
  const positions = findAllOccurrences(haystack, needle);
  if (positions.length === 0) return -1;
  if (positions.length === 1) return positions[0];
  let bestPos = positions[0];
  let bestScore = -1;
  for (const pos of positions) {
    const score = scoreOccurrence(haystack, pos, needle.length, prefixContext, suffixContext);
    if (score > bestScore) {
      bestScore = score;
      bestPos = pos;
    }
  }
  return bestPos;
}

function extractPlainNeighborhood(
  markdown: string,
  index: number,
  length: number
): { prefixContext: string; suffixContext: string } {
  const rawBefore = markdown.slice(Math.max(0, index - 120), index);
  const rawAfter = markdown.slice(index + length, Math.min(markdown.length, index + length + 120));
  const plainBefore = stripMarkdownToPlainText(rawBefore);
  const plainAfter = stripMarkdownToPlainText(rawAfter);
  return {
    prefixContext: plainBefore.slice(-36),
    suffixContext: plainAfter.slice(0, 36),
  };
}

/**
 * 构建发往当前会话的静默原位修订 / 追问提示词。
 */
export function buildSilentRevisionPrompt(params: {
  messageId: string;
  messageContent: string;
  selectedText: string;
  prefixContext?: string;
  suffixContext?: string;
  instruction: string;
  locale?: "zh-CN" | "en-US";
}): string {
  const isEn = params.locale === "en-US";
  const ctxLines: string[] = [];
  if (params.prefixContext?.trim()) {
    ctxLines.push(
      isEn ? `Before selection: ${params.prefixContext.trim()}` : `选中前文：${params.prefixContext.trim()}`
    );
  }
  ctxLines.push(isEn ? `Selected text: ${params.selectedText}` : `选中片段：${params.selectedText}`);
  if (params.suffixContext?.trim()) {
    ctxLines.push(
      isEn ? `After selection: ${params.suffixContext.trim()}` : `选中后文：${params.suffixContext.trim()}`
    );
  }

  if (isEn) {
    return [
      INLINE_REVISION_PROMPT_TAG,
      `The user initiated an inline question/revision on part of your previous reply (message ID: ${params.messageId}). This turn will not appear as a new bubble in the main chat stream.`,
      "",
      "Follow these rules strictly:",
      "1. Text-only analysis and revision: do not call any tools, run commands, or modify workspace files.",
      '2. If the user expresses intent to modify, replace, add, remove, or correct text, return mode="revise" with exact Markdown replacement patches. If the user is only asking a question or seeking an explanation, return mode="answer" with patches=[].',
      "3. Keep changes minimal and local—edit only the selected passage and statements in the same reply that directly conflict with it, preserving original Markdown formatting (bold `**...**`, table separators, inline code, etc.).",
      "4. Each patch's `find` field must be an exact substring present in the ORIGINAL_MESSAGE below.",
      '5. Context authority: once you return mode="revise", treat the revised text as authoritative for all subsequent discussion and execution in this session.',
      '6. Output a single valid JSON object only. Escape newlines as \\n and double-escape LaTeX backslashes. Keep `reply` plain text with no nested JSON.',
      'Answer example: {"mode":"answer","reply":"$\\\\sum_{k=0}^n$ sums from 0 to n.","patches":[]}',
      'Revise example: {"mode":"revise","reply":"Revision note","patches":[{"find":"exact original Markdown substring","replace":"revised Markdown substring"}]}',
      "",
      "[Selection]",
      ...ctxLines,
      "",
      "[User Question / Revision Request]",
      params.instruction,
      "",
      "[Original Reply Markdown]",
      "<<<ORIGINAL_MESSAGE",
      params.messageContent,
      "ORIGINAL_MESSAGE>>>",
    ].join("\n");
  }

  return [
    INLINE_REVISION_PROMPT_TAG,
    `用户对你之前的回复（消息 ID: ${params.messageId}）中的局部内容发起了原位「提问 / 修订」，该轮次不会作为新气泡展示在主聊天流中。`,
    "",
    "请严格遵守以下规则：",
    "1. 纯文本分析与修订：禁止调用任何工具、执行命令或修改工作区文件。",
    "2. 如果用户在表达修改、替换、补充、删减或纠正意图（例如“我希望改成…”、“把这里换成…”、“删掉这句”），请返回 mode=\"revise\" 并给出精准的 Markdown 替换补丁 patches；如果用户只是单纯追问原因/解释概念、没有要求改动原文，请返回 mode=\"answer\" 并将 patches 设为 []。",
    "3. 修订原则：保持局部最小改动，只修改选中处及同一条回复中与该改动直接冲突的关联表述；必须保留原有 Markdown 格式（加粗 `**...**`、表格分隔符、行内代码等）。",
    "4. patches 中每项的 find 必须是下方【原回复 Markdown】里原样精确存在的子串。",
    "5. 上下文权威性：一旦返回 mode=\"revise\"，你在本会话后续的所有讨论与代码/任务执行中，必须严格以修订后的内容为准，不要再沿用修改前的旧表述。",
    "6. 只输出一个合法 JSON 对象。字符串中的换行写成 \\n，LaTeX 的每个反斜杠写成两个反斜杠。reply 只填正文，不要嵌套 JSON。",
    '回答示例：{"mode":"answer","reply":"$\\\\sum_{k=0}^n$ 表示从 0 阶加到 n 阶。","patches":[]}',
    '修订示例：{"mode":"revise","reply":"修改说明","patches":[{"find":"原文精确Markdown子串","replace":"修订后Markdown子串"}]}',
    "",
    "【用户选区】",
    ...ctxLines,
    "",
    "【用户提问 / 修改意见】",
    params.instruction,
    "",
    "【原回复 Markdown】",
    "<<<ORIGINAL_MESSAGE",
    params.messageContent,
    "ORIGINAL_MESSAGE>>>",
  ].join("\n");
}

function tryParseJsonCandidate(candidate: string): unknown | null {
  try {
    return JSON.parse(candidate);
  } catch {
    return null;
  }
}

function extractBalancedJsonObjects(text: string): string[] {
  const results: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && start !== -1) {
        results.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return results;
}

/**
 * 解析模型返回的静默修订结果，兼容 ```json 代码块与附带前后文的情况。
 */
export function parseRevisionResponse(raw: string): ParsedRevisionResponse {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { mode: "answer", reply: "模型未返回有效内容。", patches: [] };
  }

  const candidates: string[] = [trimmed];
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let fenceMatch: RegExpExecArray | null;
  while ((fenceMatch = fenceRegex.exec(trimmed)) !== null) {
    if (fenceMatch[1]?.trim()) candidates.push(fenceMatch[1].trim());
  }
  for (const obj of extractBalancedJsonObjects(trimmed)) {
    candidates.push(obj);
  }

  for (const cand of new Set(candidates)) {
    const answer = unwrapInlineAnswer(cand);
    if (answer === INLINE_ANSWER_RETRY) continue;
    if (answer !== undefined) return { mode: "answer", reply: answer, patches: [] };
    const parsed = tryParseJsonCandidate(cand);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const obj = parsed as Record<string, unknown>;
    if (!("reply" in obj || "patches" in obj || obj.mode === "answer" || obj.mode === "revise")) continue;
    const rawPatches = Array.isArray(obj.patches)
      ? obj.patches
          .filter(
            (p): p is { find: string; replace: string } =>
              Boolean(p) &&
              typeof p === "object" &&
              typeof (p as Record<string, unknown>).find === "string" &&
              typeof (p as Record<string, unknown>).replace === "string"
          )
          .map((p) => ({ find: p.find, replace: p.replace }))
          .filter((p) => p.find.length > 0 && p.find !== p.replace)
      : [];
    const mode: "revise" | "answer" =
      obj.mode === "revise" && rawPatches.length > 0
        ? "revise"
        : obj.mode === "answer"
          ? "answer"
          : rawPatches.length > 0
            ? "revise"
            : "answer";
    const reply =
      typeof obj.reply === "string" && obj.reply.trim()
        ? obj.reply.trim()
        : mode === "revise"
          ? "已按你的要求完成原位修订。"
          : INLINE_ANSWER_RETRY;
    return { mode, reply, patches: mode === "revise" ? rawPatches : [] };
  }

  const brokenEnvelope = /\{\s*"(?:mode"\s*:\s*"(?:answer|revise)|reply"\s*:|patches"\s*:)/.test(trimmed);
  return { mode: "answer", reply: brokenEnvelope ? INLINE_ANSWER_RETRY : trimmed, patches: [] };
}

function patchBlocksText(
  blocks: MessageTimelineBlock[],
  find: string,
  replace: string,
  prefixContext: string,
  suffixContext: string
): MessageTimelineBlock[] {
  if (blocks.length === 0) return blocks;
  let bestBlockIdx = -1;
  let bestPos = -1;
  let bestScore = -1;

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (block.type !== "text") continue;
    const pos = pickBestOccurrence(block.text, find, prefixContext, suffixContext);
    if (pos === -1) continue;
    const score = scoreOccurrence(block.text, pos, find.length, prefixContext, suffixContext);
    // 优先匹配后半段（最终回复文本）以避开中间旁白
    const finalBias = i === blocks.length - 1 ? 1 : 0;
    if (bestBlockIdx === -1 || score + finalBias > bestScore) {
      bestBlockIdx = i;
      bestPos = pos;
      bestScore = score + finalBias;
    }
  }

  if (bestBlockIdx === -1 || bestPos === -1) return blocks;
  return blocks.map((block, idx) => {
    if (idx !== bestBlockIdx || block.type !== "text") return block;
    return {
      ...block,
      text:
        block.text.slice(0, bestPos) +
        replace +
        block.text.slice(bestPos + find.length),
    };
  });
}

/**
 * 将补丁安全应用到消息正文（content）与时间线文本块（blocks），并记录供前端高亮的精准锚点。
 */
export function applyRevisionPatches(
  content: string,
  blocks: MessageTimelineBlock[],
  rawPatches: RawRevisionPatch[],
  anchor: RevisionAnchor
): {
  content: string;
  blocks: MessageTimelineBlock[];
  appliedPatches: MessageRevisionPatch[];
} {
  let nextContent = content;
  let nextBlocks = blocks.map((b) => ({ ...b }));
  const appliedPatches: MessageRevisionPatch[] = [];
  const basePrefix = anchor.prefixContext ?? "";
  const baseSuffix = anchor.suffixContext ?? "";

  for (let i = 0; i < rawPatches.length; i++) {
    const raw = rawPatches[i];
    if (!raw.find || raw.find === raw.replace) continue;

    let findStr = raw.find;
    let pos = pickBestOccurrence(nextContent, findStr, basePrefix, baseSuffix);
    if (pos === -1 && findStr.trim() !== findStr) {
      findStr = findStr.trim();
      pos = pickBestOccurrence(nextContent, findStr, basePrefix, baseSuffix);
    }
    if (pos === -1 && rawPatches.length === 1 && anchor.selectedText) {
      const fallbackPos = pickBestOccurrence(
        nextContent,
        anchor.selectedText,
        basePrefix,
        baseSuffix
      );
      if (fallbackPos !== -1) {
        findStr = anchor.selectedText;
        pos = fallbackPos;
      }
    }
    if (pos === -1) continue;

    const updatedContent =
      nextContent.slice(0, pos) + raw.replace + nextContent.slice(pos + findStr.length);
    const { prefixContext, suffixContext } = extractPlainNeighborhood(
      updatedContent,
      pos,
      raw.replace.length
    );

    nextBlocks = patchBlocksText(nextBlocks, findStr, raw.replace, basePrefix, baseSuffix);
    nextContent = updatedContent;

    appliedPatches.push({
      originalMarkdown: findStr,
      revisedMarkdown: raw.replace,
      originalText: stripMarkdownToPlainText(findStr) || findStr,
      revisedText: stripMarkdownToPlainText(raw.replace) || raw.replace,
      prefixContext,
      suffixContext,
    });
  }

  return {
    content: nextContent,
    blocks: nextBlocks,
    appliedPatches,
  };
}

/**
 * 按逆序撤销某次修订的所有补丁，同步恢复 content 与 blocks。
 */
export function revertRevisionPatches(
  content: string,
  blocks: MessageTimelineBlock[],
  patches: MessageRevisionPatch[]
): {
  content: string;
  blocks: MessageTimelineBlock[];
  revertedCount: number;
} {
  let nextContent = content;
  let nextBlocks = blocks.map((b) => ({ ...b }));
  let revertedCount = 0;

  for (let i = patches.length - 1; i >= 0; i--) {
    const p = patches[i];
    if (!p.revisedMarkdown) continue;
    const pos = pickBestOccurrence(
      nextContent,
      p.revisedMarkdown,
      p.prefixContext,
      p.suffixContext
    );
    if (pos === -1) continue;
    nextContent =
      nextContent.slice(0, pos) +
      p.originalMarkdown +
      nextContent.slice(pos + p.revisedMarkdown.length);
    nextBlocks = patchBlocksText(
      nextBlocks,
      p.revisedMarkdown,
      p.originalMarkdown,
      p.prefixContext,
      p.suffixContext
    );
    revertedCount++;
  }

  return { content: nextContent, blocks: nextBlocks, revertedCount };
}

/**
 * 将尚未同步给活跃运行时会话的修订/撤销记录拼成增量上下文提示块。
 */
export function buildUnsyncedRevisionsNotice(
  revisions: MessageRevisionRecord[],
  locale: "zh-CN" | "en-US" = "zh-CN"
): string {
  if (revisions.length === 0) return "";
  const isEn = locale === "en-US";
  const lines: string[] = [];
  for (const rev of revisions) {
    if (rev.status === "reverted") {
      const diffs = rev.patches
        .map((p) =>
          isEn
            ? `"${p.revisedText}" restored to "${p.originalText}"`
            : `「${p.revisedText}」恢复为原内容「${p.originalText}」`
        )
        .join(isEn ? "; " : "；");
      lines.push(
        isEn
          ? `- Reverted revision (message ${rev.messageId}): ${diffs}`
          : `- 撤销修订（消息 ${rev.messageId}）：已将 ${diffs}`
      );
    } else {
      const diffs = rev.patches
        .map((p) =>
          isEn
            ? `"${p.originalText}" changed to "${p.revisedText}"`
            : `「${p.originalText}」改为「${p.revisedText}」`
        )
        .join(isEn ? "; " : "；");
      const reason = rev.userInstruction
        ? isEn
          ? ` (user note: ${rev.userInstruction})`
          : `（用户意见：${rev.userInstruction}）`
        : "";
      lines.push(
        isEn
          ? `- Inline revision (message ${rev.messageId}): ${diffs}${reason}`
          : `- 原位修订（消息 ${rev.messageId}）：将 ${diffs}${reason}`
      );
    }
  }
  return [
    isEn
      ? "[Before sending this message, the user made the following inline revisions/reversions to your previous replies. Treat the latest text as authoritative.]"
      : "[用户在发送本消息前，对你之前的回复做了以下原位修订/撤销，后续讨论与执行请严格以最新内容为准]",
    "<<<",
    ...lines,
    ">>>",
  ].join("\n");
}
