import fs from "node:fs";
import path from "node:path";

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
