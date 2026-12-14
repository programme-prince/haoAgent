import crypto from "node:crypto";
import type { MemoryCategory } from "@haoagent/shared";

export interface ParsedMemoryEntry {
  id: string;
  category: MemoryCategory;
  importance: number;
  tags: string[];
  content: string;
  createdAt: string;
  contentHash: string;
}

const VALID_CATEGORIES = new Set<MemoryCategory>([
  "identity",
  "preference",
  "decision",
  "general",
  "lesson",
]);

function normalizeParsedCategory(raw: string): MemoryCategory {
  if (raw === "fact") return "general";
  return VALID_CATEGORIES.has(raw as MemoryCategory) ? (raw as MemoryCategory) : "general";
}

const META_COMMENT_RE =
  /^<!--\s*mem:([^\s|]+)\s*\|\s*cat:([^\s|]+)\s*\|\s*imp:(\d+)\s*\|\s*tags:([^|]*)\|\s*at:([^\s]+)\s*-->$/;

export function hashMemoryContent(category: string, content: string): string {
  return crypto.createHash("sha256").update(`${category}:${content.trim()}`).digest("hex").slice(0, 16);
}

export function formatMemoryEntry(entry: Omit<ParsedMemoryEntry, "contentHash">): string {
  const tagsStr = entry.tags.map((t) => t.trim()).filter(Boolean).join(",");
  const safeContent = entry.content.trim().replace(/\r?\n/g, "\n  ");
  return [
    `<!-- mem:${entry.id} | cat:${entry.category} | imp:${entry.importance} | tags:${tagsStr} | at:${entry.createdAt} -->`,
    `- ${safeContent}`,
    "",
  ].join("\n");
}

/**
 * 解析 MEMORY.md，同时兼容：
 * 1. haoAgent 写入的带元数据注释条目
 * 2. 人类直接手写的普通 Markdown 列表条目（- ... / * ...）
 */
export function parseMemoryMarkdown(markdown: string, fallbackNow = new Date().toISOString()): ParsedMemoryEntry[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const entries: ParsedMemoryEntry[] = [];

  type PendingMeta = {
    id: string;
    category: MemoryCategory;
    importance: number;
    tags: string[];
    createdAt: string;
  };

  let pendingMeta: PendingMeta | null = null;
  let currentBulletLines: string[] | null = null;
  let currentMeta: PendingMeta | null = null;

  const flushCurrent = () => {
    if (!currentBulletLines) return;
    const content = currentBulletLines.join("\n").trim();
    if (!content) {
      currentBulletLines = null;
      currentMeta = null;
      return;
    }
    const category: MemoryCategory = currentMeta?.category ?? "general";
    const contentHash = hashMemoryContent(category, content);
    const id = currentMeta?.id || `mem_manual_${contentHash}`;
    entries.push({
      id,
      category,
      importance: currentMeta?.importance ?? 3,
      tags: currentMeta?.tags ?? [],
      content,
      createdAt: currentMeta?.createdAt ?? fallbackNow,
      contentHash,
    });
    currentBulletLines = null;
    currentMeta = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (trimmed.startsWith("<!--") && trimmed.endsWith("-->")) {
      flushCurrent();
      const match = trimmed.match(META_COMMENT_RE);
      if (match) {
        const [, id, catRaw, impRaw, tagsRaw, at] = match;
        const cat = normalizeParsedCategory(catRaw);
        const imp = Math.max(1, Math.min(5, Number(impRaw) || 3));
        const tags = tagsRaw
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean);
        pendingMeta = { id, category: cat, importance: imp, tags, createdAt: at };
      }
      continue;
    }

    if (/^[-*]\s+/.test(trimmed)) {
      flushCurrent();
      currentMeta = pendingMeta;
      pendingMeta = null;
      currentBulletLines = [trimmed.replace(/^[-*]\s+/, "")];
      continue;
    }

    if (currentBulletLines && (rawLine.startsWith("  ") || rawLine.startsWith("\t"))) {
      currentBulletLines.push(trimmed);
      continue;
    }

    if (trimmed === "" || trimmed.startsWith("#")) {
      flushCurrent();
      pendingMeta = null;
    }
  }

  flushCurrent();
  return entries;
}

/**
 * 从 MEMORY.md 中精确移除指定记忆条目（同时兼容带元数据注释条目与人类手写条目）。
 */
export function removeMemoryEntryFromMarkdown(
  markdown: string,
  targetId: string,
  targetContent?: string
): { markdown: string; removed: boolean } {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let removed = false;
  const normalizedTargetContent = targetContent?.trim() ?? "";

  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();

    // 1. 匹配带元数据注释的条目块
    if (trimmed.startsWith("<!--") && trimmed.endsWith("-->")) {
      const match = trimmed.match(META_COMMENT_RE);
      if (match && match[1] === targetId) {
        removed = true;
        i++;
        // 跳过紧随其后的 bullet 及其缩进续行
        if (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
          i++;
          while (i < lines.length && (lines[i].startsWith("  ") || lines[i].startsWith("\t"))) {
            i++;
          }
        }
        // 跳过紧随的一个多余空行
        if (i < lines.length && lines[i].trim() === "") {
          i++;
        }
        continue;
      }
    }

    // 2. 兼容无元数据注释的手写列表项（通过 contentHash 派生的 id 或内容精确匹配）
    if (/^[-*]\s+/.test(trimmed)) {
      const bulletLines = [trimmed.replace(/^[-*]\s+/, "")];
      let j = i + 1;
      while (j < lines.length && (lines[j].startsWith("  ") || lines[j].startsWith("\t"))) {
        bulletLines.push(lines[j].trim());
        j++;
      }
      const content = bulletLines.join("\n").trim();
      const manualId = `mem_manual_${hashMemoryContent("fact", content)}`;
      if (manualId === targetId || (normalizedTargetContent && content === normalizedTargetContent)) {
        removed = true;
        i = j;
        if (i < lines.length && lines[i].trim() === "") {
          i++;
        }
        continue;
      }
    }

    out.push(lines[i]);
    i++;
  }

  const nextMarkdown = out.join("\n").replace(/\n{3,}/g, "\n\n");
  return { markdown: nextMarkdown, removed };
}
