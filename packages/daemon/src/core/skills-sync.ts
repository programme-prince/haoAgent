import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LocalSkillInfo, LocalSkillsResponse } from "@haoagent/shared";

export interface SkillsSyncReport {
  sourceCount: number;
  linked: number;
  cleaned: number;
}

/**
 * 将 Bot 目录下的 `skills/<skillName>` 作为唯一真相源，
 * 自动同步链接到 `.claude/skills/<skillName>` 与 `.agents/skills/<skillName>`，
 * 让 Claude Code / Codex / ACP 运行时无缝复用同一套 Bot 专属技能。
 */
export function syncBotSkills(botDir: string): SkillsSyncReport {
  const sourceRoot = path.join(botDir, "skills");
  const targets = [
    path.join(botDir, ".claude", "skills"),
    path.join(botDir, ".agents", "skills"),
  ];

  fs.mkdirSync(sourceRoot, { recursive: true });
  for (const targetRoot of targets) {
    fs.mkdirSync(targetRoot, { recursive: true });
  }

  const skillDirs = new Map<string, string>();
  const entries = fs.readdirSync(sourceRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const absPath = path.join(sourceRoot, entry.name);
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      skillDirs.set(entry.name, absPath);
    }
  }

  let linked = 0;
  let cleaned = 0;

  for (const targetRoot of targets) {
    // 1. 清理指向已删除技能的悬空符号链接/联接（绝不误删用户手工放入的普通目录）
    const existing = fs.readdirSync(targetRoot, { withFileTypes: true });
    for (const item of existing) {
      const targetPath = path.join(targetRoot, item.name);
      if (skillDirs.has(item.name)) continue;
      try {
        const stat = fs.lstatSync(targetPath);
        if (stat.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(targetPath);
          const resolvedLink = path.resolve(targetRoot, linkTarget);
          const resolvedSource = path.resolve(sourceRoot);
          if (
            resolvedLink === resolvedSource ||
            resolvedLink.startsWith(resolvedSource + path.sep) ||
            !fs.existsSync(resolvedLink)
          ) {
            fs.unlinkSync(targetPath);
            cleaned++;
          }
        }
      } catch {
        // ignore broken entry inspection errors
      }
    }

    // 2. 为每个源技能建立联接/符号链接（已存在且指向相同目标则跳过）
    for (const [skillName, sourcePath] of skillDirs.entries()) {
      const targetPath = path.join(targetRoot, skillName);
      let needsCreate = true;

      try {
        const stat = fs.lstatSync(targetPath);
        if (stat.isSymbolicLink()) {
          const currentTarget = path.resolve(targetRoot, fs.readlinkSync(targetPath));
          if (currentTarget === path.resolve(sourcePath)) {
            needsCreate = false;
          } else {
            fs.unlinkSync(targetPath);
          }
        } else {
          // 已有非链接同名目录，尊重人工覆盖不强行删改
          needsCreate = false;
        }
      } catch {
        needsCreate = true;
      }

      if (!needsCreate) continue;

      try {
        const linkType = process.platform === "win32" ? "junction" : "dir";
        fs.symlinkSync(sourcePath, targetPath, linkType);
        linked++;
      } catch {
        // 极端受限环境下退化为目录拷贝
        try {
          fs.cpSync(sourcePath, targetPath, { recursive: true, force: true });
          linked++;
        } catch {
          // ignore best-effort sync failure
        }
      }
    }
  }

  return { sourceCount: skillDirs.size, linked, cleaned };
}

function stripYamlQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\n/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  return trimmed;
}

function extractFrontmatterField(body: string, fieldName: string): string {
  const lines = body.split(/\r?\n/);
  const keyRe = new RegExp(`^${fieldName}\\s*:(.*)$`);

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(keyRe);
    if (!match) continue;

    const rest = (match[1] ?? "").trim();
    const isBlockScalar = /^[>|][+-]?\d*$/.test(rest);

    if (isBlockScalar || rest === "") {
      const collected: string[] = [];
      let baseIndent: number | null = null;
      for (let j = i + 1; j < lines.length; j++) {
        const nextLine = lines[j];
        if (!nextLine.trim()) {
          if (collected.length > 0) collected.push("");
          continue;
        }
        const indent = nextLine.match(/^(\s*)/)?.[1].length ?? 0;
        if (indent === 0) break;
        if (baseIndent === null) baseIndent = indent;
        if (indent < baseIndent) break;
        collected.push(nextLine.slice(Math.min(indent, baseIndent)).trim());
      }
      const joined = collected
        .filter(Boolean)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      if (joined) return stripYamlQuotes(joined);
      return "";
    }

    // Single-line scalar, potentially followed by indented continuation lines
    const parts = [rest];
    for (let j = i + 1; j < lines.length; j++) {
      const nextLine = lines[j];
      if (!nextLine.trim()) break;
      if (!/^\s+/.test(nextLine)) break;
      parts.push(nextLine.trim());
    }
    return stripYamlQuotes(parts.join(" "));
  }
  return "";
}

export function parseSkillFrontmatter(raw: string, fallbackName: string): { name: string; description: string } {
  let name = fallbackName;
  let description = "";
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fmMatch) {
    const body = fmMatch[1];
    const parsedName = extractFrontmatterField(body, "name");
    const parsedDesc = extractFrontmatterField(body, "description");
    if (parsedName) name = parsedName;
    if (parsedDesc && !/^[>|][+-]?\d*$/.test(parsedDesc)) {
      description = parsedDesc;
    }
  }
  if (!description) {
    const stripped = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
    const lines = stripped
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#") && !/^[-*_]{3,}$/.test(l) && !l.startsWith("```"));
    if (lines[0]) {
      description = lines[0]
        .replace(/^>\s*/, "")
        .replace(/[*_`]/g, "")
        .trim()
        .slice(0, 200);
    }
  }
  return { name, description };
}

interface SkillRootSpec {
  dir: string;
  source: string;
  sourceType: "global" | "bot" | "builtin";
  botId?: string;
}

function getSkillRootSpecs(botsDir?: string): SkillRootSpec[] {
  const home = os.homedir();
  const roots: SkillRootSpec[] = [
    { dir: path.join(home, ".agents", "skills"), source: "~/.agents/skills", sourceType: "global" },
    { dir: path.join(home, ".claude", "skills"), source: "~/.claude/skills", sourceType: "global" },
    { dir: path.join(home, ".codex", "skills"), source: "~/.codex/skills", sourceType: "global" },
    { dir: path.join(home, ".cursor", "skills"), source: "~/.cursor/skills", sourceType: "global" },
    { dir: path.join(home, ".gemini", "antigravity", "skills"), source: "~/.gemini/antigravity/skills", sourceType: "global" },
    { dir: path.join(home, ".gemini", "antigravity", "builtin", "skills"), source: "Antigravity 内置技能", sourceType: "builtin" },
  ];

  if (botsDir && fs.existsSync(botsDir)) {
    try {
      const botEntries = fs.readdirSync(botsDir, { withFileTypes: true });
      for (const entry of botEntries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        roots.push({
          dir: path.join(botsDir, entry.name, "skills"),
          source: `Bot @${entry.name}`,
          sourceType: "bot",
          botId: entry.name,
        });
      }
    } catch {
      // ignore bot scan failures
    }
  }
  return roots;
}

export function discoverLocalSkills(botsDir?: string): LocalSkillsResponse {
  const roots = getSkillRootSpecs(botsDir);
  const skills: LocalSkillInfo[] = [];
  const scannedSources: string[] = [];
  const seenSkillFiles = new Set<string>();

  for (const spec of roots) {
    if (!fs.existsSync(spec.dir)) continue;
    scannedSources.push(spec.source);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(spec.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const skillDir = path.join(spec.dir, entry.name);
      let isDir = entry.isDirectory();
      if (!isDir && entry.isSymbolicLink()) {
        try {
          isDir = fs.statSync(skillDir).isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (!isDir) continue;

      const skillFile = path.join(skillDir, "SKILL.md");
      if (!fs.existsSync(skillFile)) continue;

      let realSkillFile = skillFile;
      try {
        realSkillFile = fs.realpathSync(skillFile);
      } catch {
        // fallback to logical path
      }
      const dedupeKey = `${spec.sourceType}:${spec.botId ?? ""}:${realSkillFile.toLowerCase()}`;
      if (seenSkillFiles.has(dedupeKey)) continue;
      seenSkillFiles.add(dedupeKey);

      try {
        const raw = fs.readFileSync(skillFile, "utf-8");
        const stat = fs.statSync(skillFile);
        const { name, description } = parseSkillFrontmatter(raw, entry.name);
        skills.push({
          id: `${spec.sourceType}:${spec.botId ?? "global"}:${entry.name}`,
          name,
          description,
          source: spec.source,
          sourceType: spec.sourceType,
          botId: spec.botId,
          dirPath: skillDir,
          skillFilePath: skillFile,
          updatedAt: stat.mtime.toISOString(),
        });
      } catch {
        // skip unreadable skill file
      }
    }
  }

  skills.sort((a, b) => {
    const order = { bot: 0, global: 1, builtin: 2 };
    if (order[a.sourceType] !== order[b.sourceType]) return order[a.sourceType] - order[b.sourceType];
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });

  return { skills, scannedSources };
}

export function readLocalSkillContent(skillFilePath: string, botsDir?: string): { path: string; content: string } | null {
  if (!skillFilePath) return null;
  const resolved = path.resolve(skillFilePath);
  const roots = getSkillRootSpecs(botsDir);
  const allowed = roots.some((spec) => {
    const rootAbs = path.resolve(spec.dir);
    return resolved.startsWith(rootAbs + path.sep) && path.basename(resolved).toLowerCase() === "skill.md";
  });
  if (!allowed || !fs.existsSync(resolved)) return null;
  return { path: resolved, content: fs.readFileSync(resolved, "utf-8") };
}
