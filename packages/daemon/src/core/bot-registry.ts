import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  expandHomePath,
  getBotDir,
  getBotWorkspaceDir,
  getDefaultTeamTemplates,
  slugifyBotId,
  type BotConfig,
  type CreateBotInput,
  type McpServerConfig,
  type ResolvedUiLocale,
  type RuntimeConfig,
  type UpdateBotInput,
  CodedError,
} from "@haoagent/shared";
import type { BotMemoryStore } from "@haoagent/memory";
import { syncBotSkills } from "./skills-sync.js";

interface BotRow {
  id: string;
  name: string;
  avatar: string;
  role: string;
  persona_path: string;
  memory_path: string;
  is_master: number;
  allow_cross_bot_search?: number;
  runtime_type: BotConfig["runtimeType"];
  runtime_config_json: string;
  workspace_root: string;
  approval_policy: BotConfig["approvalPolicy"];
  session_approval_policy: BotConfig["approvalPolicy"] | null;
  extra_mcp_json: string;
  enabled: number;
  sort_order?: number;
  builtin_key?: string | null;
  builtin_hash?: string | null;
  created_at: string;
  updated_at: string;
}

type BuiltinBotKey = "master" | "frontend" | "backend";
type BuiltinChannelKey = "default_group" | "home_dm:master" | "home_dm:frontend" | "home_dm:backend";

const SUPPORTED_SEED_LOCALES: readonly ResolvedUiLocale[] = ["zh-CN", "en-US"];

const BUILTIN_BOT_ID_TO_KEY: Record<string, BuiltinBotKey> = {
  bot_master: "master",
  bot_frontend: "frontend",
  bot_backend: "backend",
};

const BUILTIN_KEY_TO_BOT_ID: Record<BuiltinBotKey, string> = {
  master: "bot_master",
  frontend: "bot_frontend",
  backend: "bot_backend",
};

const BUILTIN_CHANNEL_ID_TO_KEY: Record<string, BuiltinChannelKey> = {
  ch_grp_default: "default_group",
  ch_dm_bot_master: "home_dm:master",
  ch_dm_bot_frontend: "home_dm:frontend",
  ch_dm_bot_backend: "home_dm:backend",
};

export function computeBuiltinBotHash(name: string, role: string, persona: string): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([name.trim(), role.trim(), persona.trim()]))
    .digest("hex")
    .slice(0, 16);
}

export function computeBuiltinChannelHash(name: string): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([name.trim()]))
    .digest("hex")
    .slice(0, 16);
}

function getBuiltinBotTemplate(key: BuiltinBotKey, locale: ResolvedUiLocale) {
  return getDefaultTeamTemplates(locale)[key];
}

function getBuiltinChannelTemplateName(key: BuiltinChannelKey, locale: ResolvedUiLocale): string {
  const templates = getDefaultTeamTemplates(locale);
  if (key === "default_group") return templates.defaultGroup.name;
  const botKey = key.slice("home_dm:".length) as BuiltinBotKey;
  return templates[botKey].name;
}

function isKnownBuiltinBotHash(key: BuiltinBotKey, hash: string): boolean {
  return SUPPORTED_SEED_LOCALES.some((loc) => {
    const tpl = getBuiltinBotTemplate(key, loc);
    return computeBuiltinBotHash(tpl.name, tpl.role, tpl.persona) === hash;
  });
}

function isKnownBuiltinChannelHash(key: BuiltinChannelKey, hash: string): boolean {
  return SUPPORTED_SEED_LOCALES.some((loc) => {
    const name = getBuiltinChannelTemplateName(key, loc);
    return computeBuiltinChannelHash(name) === hash;
  });
}

const MIGRATION_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".pnpm-store",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
  "build",
  ".next",
]);

export interface WorkspaceMigrationResult {
  copied: number;
  skipped: number;
  skippedDirs: string[];
}

function isSameOrSubPath(parentPath: string, candidatePath: string): boolean {
  const rel = path.relative(parentPath, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * 安全复制旧工作区文件到新目录：
 * - 仅复制，不删除源目录文件
 * - 遇到目标目录同名文件时跳过，不覆盖
 * - 自动跳过 .git / node_modules 等大型或版本控制目录，并拒绝父子嵌套路径
 */
export function copyWorkspaceFiles(
  sourceDir: string,
  targetDir: string
): WorkspaceMigrationResult {
  const srcRoot = path.resolve(sourceDir);
  const dstRoot = path.resolve(targetDir);
  if (srcRoot.toLowerCase() === dstRoot.toLowerCase()) {
    return { copied: 0, skipped: 0, skippedDirs: [] };
  }
  if (isSameOrSubPath(srcRoot, dstRoot) || isSameOrSubPath(dstRoot, srcRoot)) {
    throw new Error(
      "新工作区与旧工作区存在包含关系，为避免循环复制已取消迁移；请取消勾选「复制旧工作区文件」后保存"
    );
  }
  if (!fs.existsSync(srcRoot)) {
    return { copied: 0, skipped: 0, skippedDirs: [] };
  }
  const stat = fs.statSync(srcRoot);
  if (!stat.isDirectory()) {
    return { copied: 0, skipped: 0, skippedDirs: [] };
  }

  fs.mkdirSync(dstRoot, { recursive: true });
  let copied = 0;
  let skipped = 0;
  const skippedDirsSet = new Set<string>();

  const walk = (curSrc: string, curDst: string) => {
    const entries = fs.readdirSync(curSrc, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const srcPath = path.join(curSrc, entry.name);
      const dstPath = path.join(curDst, entry.name);
      if (entry.isDirectory()) {
        if (MIGRATION_SKIP_DIRS.has(entry.name)) {
          skippedDirsSet.add(entry.name);
          continue;
        }
        fs.mkdirSync(dstPath, { recursive: true });
        walk(srcPath, dstPath);
      } else if (entry.isFile()) {
        if (fs.existsSync(dstPath)) {
          skipped++;
        } else {
          fs.copyFileSync(srcPath, dstPath, fs.constants.COPYFILE_EXCL);
          copied++;
        }
      }
    }
  };

  walk(srcRoot, dstRoot);
  return { copied, skipped, skippedDirs: Array.from(skippedDirsSet) };
}

const MAX_PERSONA_CACHE = 256;

export class BotRegistry {
  private readonly busyBots = new Set<string>();
  private readonly personaCache = new Map<string, { mtimeMs: number; size: number; ino: number; content: string }>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly dataDir: string,
    private readonly memoryStore: BotMemoryStore
  ) {}

  setBusy(botId: string, busy: boolean): void {
    if (busy) this.busyBots.add(botId);
    else this.busyBots.delete(botId);
  }

  isBusy(botId: string): boolean {
    return this.busyBots.has(botId);
  }

  listBots(): BotConfig[] {
    const rows = this.db
      .prepare("SELECT * FROM bots ORDER BY is_master DESC, sort_order ASC, created_at ASC")
      .all() as unknown as BotRow[];
    return rows.map((r) => this.rowToBot(r));
  }

  reorderBot(botId: string, direction: "up" | "down"): BotConfig[] {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const target = this.db
        .prepare("SELECT id, is_master FROM bots WHERE id = ?")
        .get(botId) as { id: string; is_master: number } | undefined;
      if (!target) {
        throw new CodedError("bot.notFound", undefined, 404);
      }
      if (target.is_master === 1) {
        this.db.exec("COMMIT");
        return this.listBots();
      }
      const siblings = this.db
        .prepare("SELECT id FROM bots WHERE is_master = 0 ORDER BY sort_order ASC, created_at ASC")
        .all() as Array<{ id: string }>;
      const ids = siblings.map((row) => row.id);
      const idx = ids.indexOf(botId);
      const swapIdx = direction === "up" ? idx - 1 : idx + 1;
      if (idx >= 0 && swapIdx >= 0 && swapIdx < ids.length) {
        const tmp = ids[idx];
        ids[idx] = ids[swapIdx];
        ids[swapIdx] = tmp;
      }
      const updateStmt = this.db.prepare("UPDATE bots SET sort_order = ? WHERE id = ?");
      ids.forEach((id, index) => updateStmt.run(index, id));
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.listBots();
  }

  setBotsOrder(orderedIds: string[]): BotConfig[] {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const siblings = this.db
        .prepare("SELECT id FROM bots WHERE is_master = 0 ORDER BY sort_order ASC, created_at ASC")
        .all() as Array<{ id: string }>;
      const known = new Set(siblings.map((row) => row.id));
      const seen = new Set<string>();
      const nextIds: string[] = [];
      for (const id of orderedIds) {
        if (known.has(id) && !seen.has(id)) {
          seen.add(id);
          nextIds.push(id);
        }
      }
      for (const row of siblings) {
        if (!seen.has(row.id)) nextIds.push(row.id);
      }
      const updateStmt = this.db.prepare("UPDATE bots SET sort_order = ? WHERE id = ?");
      nextIds.forEach((id, index) => updateStmt.run(index, id));
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.listBots();
  }

  getBot(botId: string): BotConfig | null {
    const row = this.db.prepare("SELECT * FROM bots WHERE id = ?").get(botId) as BotRow | undefined;
    return row ? this.rowToBot(row) : null;
  }

  getMasterBot(): BotConfig | null {
    const row = this.db
      .prepare("SELECT * FROM bots WHERE is_master = 1 AND enabled = 1 LIMIT 1")
      .get() as BotRow | undefined;
    if (row) return this.rowToBot(row);
    const first = this.db
      .prepare("SELECT * FROM bots WHERE enabled = 1 ORDER BY created_at ASC LIMIT 1")
      .get() as BotRow | undefined;
    return first ? this.rowToBot(first) : null;
  }

  private resolveNewBotId(input: CreateBotInput): string {
    if (input.id?.trim()) {
      const explicit = input.id.trim().toLowerCase();
      if (this.getBot(explicit)) {
        throw new CodedError("core.botIdAlreadyExists", { id: explicit }, 409);
      }
      return explicit;
    }
    const base = slugifyBotId(input.name);
    if (base) {
      if (!this.getBot(base)) return base;
      for (let i = 2; i < 100; i++) {
        const candidate = `${base.slice(0, 28)}-${i}`;
        if (!this.getBot(candidate)) return candidate;
      }
    }
    return `bot_${crypto.randomBytes(4).toString("hex")}`;
  }

  private writeBotJson(bot: BotConfig): void {
    const botDir = getBotDir(bot.id, this.dataDir);
    fs.mkdirSync(botDir, { recursive: true });
    const botJsonPath = path.join(botDir, "bot.json");
    const temporaryPath = path.join(botDir, `.bot-${crypto.randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temporaryPath, this.getBotJsonContent(bot), "utf-8");
      fs.renameSync(temporaryPath, botJsonPath);
    } finally {
      fs.rmSync(temporaryPath, { force: true });
    }
  }

  getBotJsonContent(bot: BotConfig): string {
    const payload = {
      id: bot.id,
      name: bot.name,
      role: bot.role,
      runtimeType: bot.runtimeType,
      runtimeConfig: bot.runtimeConfig,
      workspaceRoot: bot.workspaceRoot || getBotWorkspaceDir(bot.id, this.dataDir),
      approvalPolicy: bot.approvalPolicy,
      sessionApprovalPolicy: bot.sessionApprovalPolicy ?? null,
      isMaster: bot.isMaster,
      allowCrossBotSearch: Boolean(bot.allowCrossBotSearch),
      enabled: bot.enabled,
      personaPath: bot.personaPath,
      memoryPath: bot.memoryPath,
      updatedAt: bot.updatedAt,
    };
    return JSON.stringify(payload, null, 2) + "\n";
  }

  updateBotFromJson(botId: string, patch: UpdateBotInput): BotConfig | null {
    // Roll back the settings if replacing the generated file fails.
    this.db.exec("SAVEPOINT update_bot_json");
    try {
      const updated = this.updateBot(botId, patch);
      this.db.exec("RELEASE update_bot_json");
      return updated;
    } catch (error) {
      this.db.exec("ROLLBACK TO update_bot_json; RELEASE update_bot_json");
      throw error;
    }
  }

  ensureBotScaffold(botId: string): void {
    const bot = this.getBot(botId);
    if (!bot) return;
    const botDir = getBotDir(botId, this.dataDir);
    for (const sub of [
      "",
      ".agents",
      ".agents/skills",
      ".claude",
      ".claude/skills",
      "memory",
      "skills",
      "workspace",
    ]) {
      fs.mkdirSync(path.join(botDir, sub), { recursive: true });
    }

    const soulPath = path.join(botDir, "SOUL.md");
    if (!fs.existsSync(soulPath)) {
      const personaText = bot.persona || `你是「${bot.name}」，职责是：${bot.role}。`;
      fs.writeFileSync(soulPath, `# ${bot.name} (@${bot.id})\n\n${personaText.trim()}\n`, "utf-8");
    }

    const agentsPath = path.join(botDir, "AGENTS.md");
    if (!fs.existsSync(agentsPath)) {
      fs.writeFileSync(
        agentsPath,
        `# AGENTS.md — ${bot.name} (@${bot.id})\n\n` +
          `> 本文件由 haoAgent 自动生成，供 Codex / 通用智能体原生读取。\n\n` +
          `## 身份与定位\n` +
          `- 显示名称：${bot.name}\n` +
          `- 唯一标识：\`@${bot.id}\`\n` +
          `- 职责定位：${bot.role}\n\n` +
          `## 核心参考文件\n` +
          `- 人设与原则：\`SOUL.md\`\n` +
          `- 长期记忆索引：\`MEMORY.md\`（细分归档在 \`memory/\`）\n` +
          `- 专属技能目录：\`skills/\`（唯一真相源，会话启动时自动同步到 \`.agents/skills/\` 与 \`.claude/skills/\`）\n` +
          `- 默认工作区：\`workspace/\`\n`,
        "utf-8"
      );
    }

    const claudePath = path.join(botDir, "CLAUDE.md");
    if (!fs.existsSync(claudePath)) {
      fs.writeFileSync(
        claudePath,
        `# CLAUDE.md — ${bot.name} (@${bot.id})\n\n` +
          `> 本文件由 haoAgent 自动生成，供 Claude Code 原生读取。\n\n` +
          `请先遵循 \`SOUL.md\` 中的人设与沟通风格，并结合 \`MEMORY.md\` 中记录的长期偏好开展工作。\n` +
          `所有协作与记忆工具均通过内置 \`haoagent-hub\` MCP 提供。\n`,
        "utf-8"
      );
    }

    this.memoryStore.ensureMemoryFile(botId, bot.name);
    syncBotSkills(botDir);
    this.writeBotJson(bot);
  }

  createBot(input: CreateBotInput): BotConfig {
    const id = this.resolveNewBotId(input);
    const botDir = getBotDir(id, this.dataDir);
    const defaultWorkspace = getBotWorkspaceDir(id, this.dataDir);
    fs.mkdirSync(botDir, { recursive: true });
    fs.mkdirSync(defaultWorkspace, { recursive: true });

    const personaPath = path.join(botDir, "SOUL.md");
    const memoryPath = path.join(botDir, "MEMORY.md");
    fs.writeFileSync(personaPath, input.persona.trim() + "\n", "utf-8");
    this.personaCache.delete(personaPath);
    this.memoryStore.ensureMemoryFile(id, input.name);

    const now = new Date().toISOString();
    if (input.isMaster) {
      this.db.prepare("UPDATE bots SET is_master = 0 WHERE is_master = 1").run();
    }
    const maxOrderRow = this.db
      .prepare("SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM bots WHERE is_master = 0")
      .get() as { max_order: number } | undefined;
    const nextSortOrder = input.isMaster ? 0 : (maxOrderRow?.max_order ?? -1) + 1;

    this.db
      .prepare(
        `INSERT INTO bots
         (id, name, avatar, role, persona_path, memory_path, is_master, allow_cross_bot_search, runtime_type, runtime_config_json, workspace_root, approval_policy, session_approval_policy, extra_mcp_json, enabled, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
      )
      .run(
        id,
        input.name,
        input.avatar ?? "",
        input.role,
        personaPath,
        memoryPath,
        input.isMaster ? 1 : 0,
        input.allowCrossBotSearch ? 1 : 0,
        input.runtimeType ?? "claude-sdk",
        JSON.stringify(input.runtimeConfig ?? {}),
        input.workspaceRoot ?? "",
        input.approvalPolicy ?? "auto-safe",
        input.sessionApprovalPolicy ?? null,
        JSON.stringify(input.extraMcpServers ?? []),
        nextSortOrder,
        now,
        now
      );

    this.ensureHomeChannel(id);
    this.ensureBotScaffold(id);
    return this.getBot(id)!;
  }

  ensureHomeChannel(id: string): string | null {
    const bot = this.getBot(id);
    if (!bot) return null;
    const now = new Date().toISOString();
    const dmId = `ch_dm_${id}`;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO channels (id, type, name, master_bot_id, workspace_root, max_hops, archived, created_at, updated_at)
         VALUES (?, 'dm', ?, ?, ?, 4, 0, ?, ?)`
      )
      .run(dmId, bot.name, id, bot.workspaceRoot ?? "", now, now);
    this.db
      .prepare("INSERT OR IGNORE INTO channel_members (channel_id, bot_id, joined_at) VALUES (?, ?, ?)")
      .run(dmId, id, now);

    return dmId;
  }

  updateBot(botId: string, patch: UpdateBotInput): BotConfig | null {
    const existing = this.getBot(botId);
    if (!existing) return null;

    if (patch.persona !== undefined) {
      fs.mkdirSync(path.dirname(existing.personaPath), { recursive: true });
      fs.writeFileSync(existing.personaPath, patch.persona.trim() + "\n", "utf-8");
      this.personaCache.delete(existing.personaPath);
    }

    if (patch.isMaster) {
      this.db.prepare("UPDATE bots SET is_master = 0 WHERE is_master = 1").run();
    }

    const nextRuntimeType = patch.runtimeType ?? existing.runtimeType;
    const runtimeChanged = nextRuntimeType !== existing.runtimeType;
    let nextRuntimeConfig = patch.runtimeConfig ?? existing.runtimeConfig;
    // Model IDs and reasoning effort levels are runtime-specific; carrying them
    // across a runtime switch sends a foreign model to the new agent CLI.
    if (runtimeChanged && !patch.runtimeConfig) {
      const { model: _model, reasoningEffort: _reasoningEffort, ...rest } = existing.runtimeConfig;
      nextRuntimeConfig = rest;
    }

    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE bots SET
          name = ?,
          avatar = ?,
          role = ?,
          is_master = ?,
          allow_cross_bot_search = ?,
          runtime_type = ?,
          runtime_config_json = ?,
          workspace_root = ?,
          approval_policy = ?,
          session_approval_policy = ?,
          extra_mcp_json = ?,
          enabled = ?,
          updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.name ?? existing.name,
        patch.avatar ?? existing.avatar,
        patch.role ?? existing.role,
        (patch.isMaster ?? existing.isMaster) ? 1 : 0,
        (patch.allowCrossBotSearch ?? Boolean(existing.allowCrossBotSearch)) ? 1 : 0,
        nextRuntimeType,
        JSON.stringify(nextRuntimeConfig),
        patch.workspaceRoot ?? existing.workspaceRoot,
        patch.approvalPolicy ?? existing.approvalPolicy,
        patch.sessionApprovalPolicy !== undefined
          ? patch.sessionApprovalPolicy
          : (existing.sessionApprovalPolicy ?? null),
        JSON.stringify(patch.extraMcpServers ?? existing.extraMcpServers),
        (patch.enabled ?? existing.enabled) ? 1 : 0,
        now,
        botId
      );

    // 同步单聊频道名称；若用户修改了默认种子名称/角色/人设，则清除 builtin 标记避免后续语言切换覆盖
    const seedContentEdited =
      (patch.name !== undefined && patch.name !== existing.name) ||
      (patch.role !== undefined && patch.role !== existing.role) ||
      (patch.persona !== undefined && patch.persona.trim() !== existing.persona.trim());
    if (seedContentEdited) {
      this.db
        .prepare("UPDATE bots SET builtin_key = NULL, builtin_hash = NULL WHERE id = ?")
        .run(botId);
      if (!patch.name) {
        this.db
          .prepare("UPDATE channels SET builtin_key = NULL, builtin_hash = NULL WHERE id = ?")
          .run(`ch_dm_${botId}`);
      }
    }
    if (patch.name) {
      this.db
        .prepare(
          seedContentEdited
            ? "UPDATE channels SET name = ?, builtin_key = NULL, builtin_hash = NULL, updated_at = ? WHERE id = ?"
            : "UPDATE channels SET name = ?, updated_at = ? WHERE id = ?"
        )
        .run(patch.name, now, `ch_dm_${botId}`);
    }

    const updated = this.getBot(botId);
    if (updated) {
      this.writeBotJson(updated);
    }
    return updated;
  }

  deleteBot(botId: string): boolean {
    const row = this.db.prepare("SELECT persona_path FROM bots WHERE id = ?").get(botId) as
      | { persona_path: string }
      | undefined;
    const res = this.db.prepare("DELETE FROM bots WHERE id = ?").run(botId) as { changes?: number };
    const deleted = Boolean(res.changes && res.changes > 0);
    if (deleted && row?.persona_path) {
      this.personaCache.delete(row.persona_path);
    }
    return deleted;
  }

  /**
   * 首次启动时初始化默认 Bot 团队与一个默认「多 Bot 协作群」，开箱即可体验。
   * 仅在数据库为空时按 locale 写入；已有数据库记录永远不会被覆盖或改写。
   */
  seedDefaultsIfEmpty(locale?: ResolvedUiLocale): void {
    const countRow = this.db.prepare("SELECT COUNT(*) as cnt FROM bots").get() as { cnt: number };
    if (countRow.cnt > 0) return;

    const resolvedLocale: ResolvedUiLocale = locale ?? "zh-CN";
    const templates = getDefaultTeamTemplates(resolvedLocale);

    const master = this.createBot({
      id: templates.master.id,
      name: templates.master.name,
      avatar: "🧭",
      role: templates.master.role,
      persona: templates.master.persona,
      isMaster: true,
      runtimeType: "claude-sdk",
      runtimeConfig: {},
      workspaceRoot: "",
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });

    const fe = this.createBot({
      id: templates.frontend.id,
      name: templates.frontend.name,
      avatar: "🎨",
      role: templates.frontend.role,
      persona: templates.frontend.persona,
      isMaster: false,
      runtimeType: "claude-sdk",
      runtimeConfig: {},
      workspaceRoot: "",
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });

    const be = this.createBot({
      id: templates.backend.id,
      name: templates.backend.name,
      avatar: "⚙️",
      role: templates.backend.role,
      persona: templates.backend.persona,
      isMaster: false,
      runtimeType: "codex-app",
      runtimeConfig: {},
      workspaceRoot: "",
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });

    const tagBotSeed = this.db.prepare(
      "UPDATE bots SET builtin_key = ?, builtin_hash = ? WHERE id = ?"
    );
    const tagChannelSeed = this.db.prepare(
      "UPDATE channels SET builtin_key = ?, builtin_hash = ? WHERE id = ?"
    );
    for (const [key, tpl] of [
      ["master", templates.master],
      ["frontend", templates.frontend],
      ["backend", templates.backend],
    ] as const) {
      tagBotSeed.run(key, computeBuiltinBotHash(tpl.name, tpl.role, tpl.persona), tpl.id);
      tagChannelSeed.run(`home_dm:${key}`, computeBuiltinChannelHash(tpl.name), `ch_dm_${tpl.id}`);
    }

    const now = new Date().toISOString();
    const groupId = templates.defaultGroup.id;
    const groupHash = computeBuiltinChannelHash(templates.defaultGroup.name);
    this.db
      .prepare(
        `INSERT OR IGNORE INTO channels (id, type, name, master_bot_id, workspace_root, max_hops, archived, builtin_key, builtin_hash, created_at, updated_at)
         VALUES (?, 'group', ?, ?, '', 4, 0, ?, ?, ?, ?)`
      )
      .run(groupId, templates.defaultGroup.name, master.id, "default_group", groupHash, now, now);

    for (const bot of [master, fe, be]) {
      this.db
        .prepare("INSERT OR IGNORE INTO channel_members (channel_id, bot_id, joined_at) VALUES (?, ?, ?)")
        .run(groupId, bot.id, now);
    }
  }

  /**
   * 仅对「仍等于默认种子、用户未修改」的默认 Bot 与默认群按当前 UI 语言迁移；
   * 老库升级时先按已知种子哈希回填 builtin_key / builtin_hash，任何已被用户修改的记录绝不覆盖。
   */
  syncBuiltinSeedsForLocale(locale: ResolvedUiLocale): {
    updatedBots: string[];
    updatedChannels: string[];
  } {
    const updatedBots: string[] = [];
    const updatedChannels: string[] = [];
    const now = new Date().toISOString();

    // 1. Backfill legacy DB rows whose content still matches a known default template hash.
    const untaggedBots = this.db
      .prepare(
        "SELECT id, name, role, persona_path FROM bots WHERE builtin_key IS NULL AND id IN ('bot_master', 'bot_frontend', 'bot_backend')"
      )
      .all() as Array<{ id: string; name: string; role: string; persona_path: string }>;
    for (const row of untaggedBots) {
      const key = BUILTIN_BOT_ID_TO_KEY[row.id];
      if (!key) continue;
      const persona = fs.existsSync(row.persona_path)
        ? fs.readFileSync(row.persona_path, "utf-8").trim()
        : "";
      const hash = computeBuiltinBotHash(row.name, row.role, persona);
      if (isKnownBuiltinBotHash(key, hash)) {
        this.db
          .prepare("UPDATE bots SET builtin_key = ?, builtin_hash = ? WHERE id = ?")
          .run(key, hash, row.id);
      }
    }

    const isHomeDmOwnerCustomized = (key: BuiltinChannelKey): boolean => {
      if (!key.startsWith("home_dm:")) return false;
      const botKey = key.slice("home_dm:".length) as BuiltinBotKey;
      const ownerId = BUILTIN_KEY_TO_BOT_ID[botKey];
      const owner = this.db
        .prepare("SELECT builtin_key FROM bots WHERE id = ?")
        .get(ownerId) as { builtin_key: string | null } | undefined;
      return Boolean(owner && owner.builtin_key === null);
    };

    const untaggedChannels = this.db
      .prepare(
        "SELECT id, name FROM channels WHERE builtin_key IS NULL AND id IN ('ch_grp_default', 'ch_dm_bot_master', 'ch_dm_bot_frontend', 'ch_dm_bot_backend')"
      )
      .all() as Array<{ id: string; name: string }>;
    for (const row of untaggedChannels) {
      const key = BUILTIN_CHANNEL_ID_TO_KEY[row.id];
      if (!key) continue;
      if (isHomeDmOwnerCustomized(key)) continue;
      const hash = computeBuiltinChannelHash(row.name);
      if (isKnownBuiltinChannelHash(key, hash)) {
        this.db
          .prepare("UPDATE channels SET builtin_key = ?, builtin_hash = ? WHERE id = ?")
          .run(key, hash, row.id);
      }
    }

    // 2. Migrate untouched tagged bots to the requested locale.
    const taggedBots = this.db
      .prepare(
        "SELECT id, name, role, persona_path, builtin_key, builtin_hash FROM bots WHERE builtin_key IS NOT NULL"
      )
      .all() as Array<{
        id: string;
        name: string;
        role: string;
        persona_path: string;
        builtin_key: string;
        builtin_hash: string | null;
      }>;
    for (const row of taggedBots) {
      if (row.builtin_key !== "master" && row.builtin_key !== "frontend" && row.builtin_key !== "backend") {
        continue;
      }
      const key: BuiltinBotKey = row.builtin_key;
      const persona = fs.existsSync(row.persona_path)
        ? fs.readFileSync(row.persona_path, "utf-8").trim()
        : "";
      const currentHash = computeBuiltinBotHash(row.name, row.role, persona);
      if (!row.builtin_hash || currentHash !== row.builtin_hash || !isKnownBuiltinBotHash(key, currentHash)) {
        this.db
          .prepare("UPDATE bots SET builtin_key = NULL, builtin_hash = NULL WHERE id = ?")
          .run(row.id);
        continue;
      }
      const target = getBuiltinBotTemplate(key, locale);
      const targetHash = computeBuiltinBotHash(target.name, target.role, target.persona);
      if (targetHash === currentHash) continue;

      fs.mkdirSync(path.dirname(row.persona_path), { recursive: true });
      fs.writeFileSync(row.persona_path, target.persona.trim() + "\n", "utf-8");
      this.personaCache.delete(row.persona_path);
      this.db
        .prepare("UPDATE bots SET name = ?, role = ?, builtin_hash = ?, updated_at = ? WHERE id = ?")
        .run(target.name, target.role, targetHash, now, row.id);
      const updated = this.getBot(row.id);
      if (updated) this.writeBotJson(updated);
      updatedBots.push(row.id);
    }

    // 3. Migrate untouched tagged channels (default group & default bot home DMs) to the requested locale.
    const taggedChannels = this.db
      .prepare("SELECT id, name, builtin_key, builtin_hash FROM channels WHERE builtin_key IS NOT NULL")
      .all() as Array<{
        id: string;
        name: string;
        builtin_key: string;
        builtin_hash: string | null;
      }>;
    for (const row of taggedChannels) {
      if (
        row.builtin_key !== "default_group" &&
        row.builtin_key !== "home_dm:master" &&
        row.builtin_key !== "home_dm:frontend" &&
        row.builtin_key !== "home_dm:backend"
      ) {
        continue;
      }
      const key: BuiltinChannelKey = row.builtin_key;
      if (isHomeDmOwnerCustomized(key)) {
        this.db
          .prepare("UPDATE channels SET builtin_key = NULL, builtin_hash = NULL WHERE id = ?")
          .run(row.id);
        continue;
      }
      const currentHash = computeBuiltinChannelHash(row.name);
      if (!row.builtin_hash || currentHash !== row.builtin_hash || !isKnownBuiltinChannelHash(key, currentHash)) {
        this.db
          .prepare("UPDATE channels SET builtin_key = NULL, builtin_hash = NULL WHERE id = ?")
          .run(row.id);
        continue;
      }
      const targetName = getBuiltinChannelTemplateName(key, locale);
      const targetHash = computeBuiltinChannelHash(targetName);
      if (targetHash === currentHash) continue;

      this.db
        .prepare("UPDATE channels SET name = ?, builtin_hash = ?, updated_at = ? WHERE id = ?")
        .run(targetName, targetHash, now, row.id);
      updatedChannels.push(row.id);
    }

    return { updatedBots, updatedChannels };
  }

  private readPersonaCached(personaPath: string): string {
    if (!personaPath) return "";
    let stat: fs.Stats;
    try {
      stat = fs.statSync(personaPath);
    } catch {
      this.personaCache.delete(personaPath);
      return "";
    }
    const cached = this.personaCache.get(personaPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.ino === stat.ino) {
      this.personaCache.delete(personaPath);
      this.personaCache.set(personaPath, cached);
      return cached.content;
    }
    let content = "";
    try {
      content = fs.readFileSync(personaPath, "utf-8").trim();
    } catch {
      this.personaCache.delete(personaPath);
      return "";
    }
    this.personaCache.delete(personaPath);
    this.personaCache.set(personaPath, { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, content });
    while (this.personaCache.size > MAX_PERSONA_CACHE) {
      const oldest = this.personaCache.keys().next().value;
      if (oldest === undefined) break;
      this.personaCache.delete(oldest);
    }
    return content;
  }

  private rowToBot(row: BotRow): BotConfig {
    const persona = this.readPersonaCached(row.persona_path);
    let runtimeConfig: RuntimeConfig = {};
    let extraMcpServers: McpServerConfig[] = [];
    try {
      runtimeConfig = JSON.parse(row.runtime_config_json) as RuntimeConfig;
    } catch {
      runtimeConfig = {};
    }
    try {
      extraMcpServers = JSON.parse(row.extra_mcp_json) as McpServerConfig[];
    } catch {
      extraMcpServers = [];
    }

    return {
      id: row.id,
      name: row.name,
      avatar: row.avatar,
      role: row.role,
      persona,
      personaPath: row.persona_path,
      memoryPath: row.memory_path,
      isMaster: row.is_master === 1,
      allowCrossBotSearch: row.allow_cross_bot_search === 1,
      runtimeType: row.runtime_type,
      runtimeConfig,
      // `~/` entries resolve against the daemon host's home directory (remote execution
      // re-resolves against the SSH host via remote shell env probing).
      workspaceRoot: expandHomePath(row.workspace_root),
      approvalPolicy: row.approval_policy,
      sessionApprovalPolicy: row.session_approval_policy ?? null,
      extraMcpServers,
      enabled: row.enabled === 1,
      sortOrder: typeof row.sort_order === "number" ? row.sort_order : 0,
      status: this.busyBots.has(row.id) ? "busy" : "idle",
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
