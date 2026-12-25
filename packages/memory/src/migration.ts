import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveAgentHome,
  type DshMigrationSourceInfo,
  type MemoryBackupPayload,
  type MemoryCategory,
  type MemoryExperience,
  type MemoryFact,
  type MemoryHistoryEvent,
  type MemoryCandidate,
} from "@haoagent/shared";

const VALID_CATEGORIES = new Set<MemoryCategory>([
  "identity",
  "preference",
  "decision",
  "general",
  "lesson",
]);

export function normalizeMemoryCategory(raw: unknown): MemoryCategory {
  const s = String(raw ?? "general").trim().toLowerCase();
  if (s === "fact") return "general";
  if (VALID_CATEGORIES.has(s as MemoryCategory)) return s as MemoryCategory;
  return "general";
}

export function normalizeTimestamp(raw: unknown, fallback: string): string {
  const s = String(raw ?? "").trim();
  if (!s) return fallback;
  // Convert Python "YYYY-MM-DD HH:MM:SS" to ISO or keep valid ISO
  const parsed = Date.parse(s.includes("T") ? s : s.replace(" ", "T"));
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toISOString();
  }
  return fallback;
}

export function formatDshTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso.slice(0, 19).replace("T", " ");
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function resolveDefaultDshMemoryPath(): string {
  const customDir = process.env.DSH_MEMORY_DATA_DIR?.trim();
  const baseDir = customDir || path.join(resolveAgentHome("dsh"), "memory");
  return path.join(baseDir, "memory_custom.json");
}

export function detectDshMemorySource(customPath?: string): DshMigrationSourceInfo | null {
  const targetPath = customPath || resolveDefaultDshMemoryPath();
  if (!fs.existsSync(targetPath)) return null;
  try {
    const rawText = fs.readFileSync(targetPath, "utf-8");
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.facts)) {
      return null;
    }
    const facts = parsed.facts.filter(
      (f) => f && typeof f === "object" && !(f as Record<string, unknown>).superseded_by
    );
    const experiences = Array.isArray(parsed.experiences) ? parsed.experiences : [];
    const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
    const history = Array.isArray(parsed.history) ? parsed.history : [];
    if (facts.length === 0 && experiences.length === 0 && candidates.length === 0) {
      return null;
    }
    return {
      path: targetPath,
      factCount: facts.length,
      experienceCount: experiences.length,
      candidateCount: candidates.length,
      historyCount: history.length,
    };
  } catch {
    return null;
  }
}

export interface NormalizedBackupData {
  facts: Array<{
    id: string;
    text: string;
    category: MemoryCategory;
    importance: number;
    confidence: number;
    source: string;
    tags: string[];
    proactive: boolean;
    alwaysInject: boolean;
    recallCount: number;
    lastConfirmedAt: string;
    supersededBy?: string;
    supersededAt?: string;
    createdAt: string;
    updatedAt: string;
  }>;
  experiences: Array<{
    id: string;
    title: string;
    summary: string;
    details: string[];
    createdAt: string;
    updatedAt: string;
  }>;
  candidates: Array<{
    id: string;
    text: string;
    category: MemoryCategory;
    reason: string;
    sourceTurn: string;
    createdAt: string;
  }>;
  history: Array<{
    id: string;
    action: string;
    at: string;
    fact?: Record<string, unknown>;
    experienceId?: string;
    newText?: string;
    replacedBy?: string;
    restored?: boolean;
    count?: number;
  }>;
}

export function parseDshBackupPayload(raw: unknown): NormalizedBackupData {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("备份格式错误：根节点必须是 JSON 对象");
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.facts)) {
    throw new Error("备份格式错误：缺少 facts 数组");
  }
  const rawExperiences = obj.experiences ?? [];
  const rawCandidates = obj.candidates ?? [];
  const rawHistory = obj.history ?? [];
  if (
    !Array.isArray(rawExperiences) ||
    !Array.isArray(rawCandidates) ||
    !Array.isArray(rawHistory)
  ) {
    throw new Error("备份格式错误：experiences / candidates / history 须为数组");
  }

  const now = new Date().toISOString();

  // Facts
  const facts: NormalizedBackupData["facts"] = [];
  for (const item of obj.facts) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const text = String(rec.text ?? rec.content ?? "").trim();
    if (!text) continue;

    let imp = Number(rec.importance);
    if (!Number.isFinite(imp)) imp = 0.5;
    // Normalize 1-5 scale if accidentally imported from old haoAgent
    if (imp > 1 && imp <= 5) imp = imp / 5;
    imp = Math.max(0, Math.min(1, imp));

    let conf = Number(rec.confidence);
    if (!Number.isFinite(conf)) conf = 1.0;
    conf = Math.max(0, Math.min(1, conf));

    const createdAt = normalizeTimestamp(rec.created_at ?? rec.createdAt, now);
    const updatedAt = normalizeTimestamp(rec.updated_at ?? rec.updatedAt, createdAt);
    const lastConfirmedAt = normalizeTimestamp(
      rec.last_confirmed ?? rec.lastConfirmedAt,
      updatedAt
    );
    const tags = Array.isArray(rec.tags)
      ? rec.tags.map((t) => String(t).trim()).filter(Boolean)
      : [];

    const id =
      typeof rec.id === "string" && rec.id.trim().length > 0 && rec.id.trim().length <= 64
        ? rec.id.trim()
        : `mem_${crypto.randomBytes(6).toString("hex")}`;

    facts.push({
      id,
      text: text.slice(0, 1000),
      category: normalizeMemoryCategory(rec.category),
      importance: Number(imp.toFixed(4)),
      confidence: Number(conf.toFixed(4)),
      source: String(rec.source ?? "import").slice(0, 300),
      tags,
      proactive: rec.proactive !== false,
      alwaysInject: Boolean(rec.always_inject ?? rec.alwaysInject),
      recallCount: Math.max(0, Math.floor(Number(rec.recall_count ?? rec.recallCount) || 0)),
      lastConfirmedAt,
      supersededBy: rec.superseded_by ? String(rec.superseded_by).slice(0, 200) : undefined,
      supersededAt: rec.superseded_at ? normalizeTimestamp(rec.superseded_at, updatedAt) : undefined,
      createdAt,
      updatedAt,
    });
  }

  // Experiences
  const experiences: NormalizedBackupData["experiences"] = [];
  const seenExpTitles = new Set<string>();
  const seenExpIds = new Set<string>();
  for (const item of rawExperiences) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const title = String(rec.title ?? "").trim().slice(0, 100);
    if (!title || seenExpTitles.has(title)) continue;
    const rawDetails = Array.isArray(rec.details) ? rec.details : [];
    const details = Array.from(
      new Set(
        rawDetails
          .map((d) => String(d ?? "").trim().slice(0, 400))
          .filter(Boolean)
      )
    ).slice(0, 40);
    if (details.length === 0) continue;

    let id =
      typeof rec.id === "string" && rec.id.trim().length > 0 && rec.id.trim().length <= 64
        ? rec.id.trim()
        : crypto.randomBytes(16).toString("hex");
    if (seenExpIds.has(id)) {
      id = crypto.randomBytes(16).toString("hex");
    }
    seenExpIds.add(id);
    seenExpTitles.add(title);

    const createdAt = normalizeTimestamp(rec.created_at ?? rec.createdAt, now);
    const updatedAt = normalizeTimestamp(rec.updated_at ?? rec.updatedAt, createdAt);
    experiences.push({
      id,
      title,
      summary: String(rec.summary ?? "").trim().slice(0, 200),
      details,
      createdAt,
      updatedAt,
    });
  }

  // Candidates
  const candidates: NormalizedBackupData["candidates"] = [];
  const seenCandTexts = new Set<string>();
  for (const item of rawCandidates) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const text = String(rec.text ?? "").trim().slice(0, 500);
    if (!text || seenCandTexts.has(text)) continue;
    seenCandTexts.add(text);
    const id =
      typeof rec.id === "string" && rec.id.trim().length > 0 && rec.id.trim().length <= 64
        ? rec.id.trim()
        : crypto.randomBytes(16).toString("hex");
    candidates.push({
      id,
      text,
      category: normalizeMemoryCategory(rec.category),
      reason: String(rec.reason ?? "").trim().slice(0, 300),
      sourceTurn: String(rec.source_turn ?? rec.sourceTurn ?? "").trim().slice(0, 500),
      createdAt: normalizeTimestamp(rec.created_at ?? rec.createdAt, now),
    });
  }

  // History
  const history: NormalizedBackupData["history"] = [];
  for (const item of rawHistory.slice(-300)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const action = String(rec.action ?? "").trim().slice(0, 40);
    if (!action) continue;
    const id =
      typeof rec.id === "string" && rec.id.trim().length > 0 && rec.id.trim().length <= 64
        ? rec.id.trim()
        : crypto.randomBytes(16).toString("hex");
    const factRaw = rec.fact && typeof rec.fact === "object" ? { ...(rec.fact as Record<string, unknown>) } : undefined;
    if (factRaw) delete factRaw.embedding;
    history.push({
      id,
      action,
      at: normalizeTimestamp(rec.at, now),
      fact: factRaw,
      experienceId:
        typeof (rec.experience_id ?? rec.experienceId) === "string"
          ? String(rec.experience_id ?? rec.experienceId).slice(0, 64)
          : undefined,
      newText:
        typeof (rec.new_text ?? rec.newText) === "string"
          ? String(rec.new_text ?? rec.newText).slice(0, 1000)
          : undefined,
      replacedBy:
        typeof (rec.replaced_by ?? rec.replacedBy) === "string"
          ? String(rec.replaced_by ?? rec.replacedBy).slice(0, 1000)
          : undefined,
      restored: Boolean(rec.restored),
      count: typeof rec.count === "number" ? rec.count : undefined,
    });
  }

  return { facts, experiences, candidates, history };
}

export function buildDshBackupPayload(params: {
  facts: MemoryFact[];
  experiences: MemoryExperience[];
  candidates: MemoryCandidate[];
  history: MemoryHistoryEvent[];
}): MemoryBackupPayload {
  return {
    version: 3,
    facts: params.facts.map((f) => ({
      id: f.id,
      text: f.text,
      category: f.category,
      importance: f.importance,
      confidence: f.confidence,
      source: f.source,
      tags: f.tags,
      last_confirmed: formatDshTimestamp(f.lastConfirmedAt),
      proactive: f.proactive,
      always_inject: f.alwaysInject,
      recall_count: f.recallCount,
      ...(f.supersededBy ? { superseded_by: f.supersededBy, superseded_at: formatDshTimestamp(f.supersededAt || f.updatedAt) } : {}),
      created_at: formatDshTimestamp(f.createdAt),
      updated_at: formatDshTimestamp(f.updatedAt),
    })),
    experiences: params.experiences.map((e) => ({
      id: e.id,
      title: e.title,
      summary: e.summary,
      details: e.details,
      created_at: formatDshTimestamp(e.createdAt),
      updated_at: formatDshTimestamp(e.updatedAt),
    })),
    candidates: params.candidates.map((c) => ({
      id: c.id,
      text: c.text,
      category: c.category,
      reason: c.reason,
      source_turn: c.sourceTurn,
      created_at: formatDshTimestamp(c.createdAt),
    })),
    history: params.history.map((h) => ({
      id: h.id,
      action: h.action,
      at: formatDshTimestamp(h.at),
      ...(h.fact ? { fact: h.fact } : {}),
      ...(h.experienceId ? { experience_id: h.experienceId } : {}),
      ...(h.newText ? { new_text: h.newText } : {}),
      ...(h.replacedBy ? { replaced_by: h.replacedBy } : {}),
      ...(h.restored ? { restored: true } : {}),
      ...(typeof h.count === "number" ? { count: h.count } : {}),
    })),
  };
}

const CATEGORY_TITLES: Record<string, string> = {
  identity: "身份",
  preference: "偏好",
  decision: "决策",
  lesson: "教训与经验",
  general: "通用",
};

export function renderReadableMarkdownExport(params: {
  title: string;
  facts: MemoryFact[];
  experiences: MemoryExperience[];
}): string {
  const lines: string[] = [
    `# ${params.title}`,
    "",
    `> 导出时间：${new Date().toISOString()}（由 haoAgent SQLite 记忆引擎单向导出）`,
    "",
  ];

  if (params.experiences.length > 0) {
    lines.push("## 经历", "");
    for (const exp of params.experiences) {
      lines.push(`### ${exp.title}`);
      if (exp.summary) lines.push("", exp.summary);
      if (exp.details.length > 0) {
        lines.push("");
        for (const d of exp.details) {
          lines.push(`- ${d}`);
        }
      }
      lines.push("");
    }
  }

  const order: MemoryCategory[] = ["identity", "preference", "decision", "lesson", "general"];
  for (const cat of order) {
    const items = params.facts.filter((f) => f.category === cat);
    if (items.length === 0) continue;
    lines.push(`## ${CATEGORY_TITLES[cat] || cat}`, "");
    for (const f of items) {
      const badges: string[] = [];
      if (f.alwaysInject) badges.push("核心身份");
      if (!f.proactive) badges.push("不主动注入");
      const suffix = badges.length > 0 ? ` _(${badges.join(" · ")})_` : "";
      lines.push(`- ${f.text}${suffix}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}
