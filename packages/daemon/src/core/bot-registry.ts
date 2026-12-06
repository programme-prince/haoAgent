import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  getBotDir,
  type BotConfig,
  type CreateBotInput,
  type McpServerConfig,
  type RuntimeConfig,
  type UpdateBotInput,
} from "@haoagent/shared";
import type { BotMemoryStore } from "@haoagent/memory";

interface BotRow {
  id: string;
  name: string;
  avatar: string;
  role: string;
  persona_path: string;
  memory_path: string;
  is_master: number;
  runtime_type: BotConfig["runtimeType"];
  runtime_config_json: string;
  workspace_root: string;
  approval_policy: BotConfig["approvalPolicy"];
  extra_mcp_json: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}

export class BotRegistry {
  private readonly busyBots = new Set<string>();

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
      .prepare("SELECT * FROM bots ORDER BY is_master DESC, created_at ASC")
      .all() as unknown as BotRow[];
    return rows.map((r) => this.rowToBot(r));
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

  createBot(input: CreateBotInput): BotConfig {
    const id = input.id || `bot_${crypto.randomBytes(4).toString("hex")}`;
    const botDir = getBotDir(id, this.dataDir);
    fs.mkdirSync(botDir, { recursive: true });

    const personaPath = path.join(botDir, "persona.md");
    const memoryPath = path.join(botDir, "MEMORY.md");
    fs.writeFileSync(personaPath, input.persona.trim() + "\n", "utf-8");
    this.memoryStore.ensureMemoryFile(id, input.name);

    const now = new Date().toISOString();
    if (input.isMaster) {
      this.db.prepare("UPDATE bots SET is_master = 0 WHERE is_master = 1").run();
    }

    this.db
      .prepare(
        `INSERT INTO bots
         (id, name, avatar, role, persona_path, memory_path, is_master, runtime_type, runtime_config_json, workspace_root, approval_policy, extra_mcp_json, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      )
      .run(
        id,
        input.name,
        input.avatar ?? "",
        input.role,
        personaPath,
        memoryPath,
        input.isMaster ? 1 : 0,
        input.runtimeType ?? "claude-sdk",
        JSON.stringify(input.runtimeConfig ?? {}),
        input.workspaceRoot ?? "",
        input.approvalPolicy ?? "auto-safe",
        JSON.stringify(input.extraMcpServers ?? []),
        now,
        now
      );

    // 自动为该 Bot 创建单聊 DM 频道
    const dmId = `ch_dm_${id}`;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO channels (id, type, name, master_bot_id, workspace_root, max_hops, archived, created_at, updated_at)
         VALUES (?, 'dm', ?, ?, ?, 4, 0, ?, ?)`
      )
      .run(dmId, input.name, id, input.workspaceRoot ?? "", now, now);
    this.db
      .prepare("INSERT OR IGNORE INTO channel_members (channel_id, bot_id, joined_at) VALUES (?, ?, ?)")
      .run(dmId, id, now);

    return this.getBot(id)!;
  }

  updateBot(botId: string, patch: UpdateBotInput): BotConfig | null {
    const existing = this.getBot(botId);
    if (!existing) return null;

    if (patch.persona !== undefined) {
      fs.mkdirSync(path.dirname(existing.personaPath), { recursive: true });
      fs.writeFileSync(existing.personaPath, patch.persona.trim() + "\n", "utf-8");
    }

    if (patch.isMaster) {
      this.db.prepare("UPDATE bots SET is_master = 0 WHERE is_master = 1").run();
    }

    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE bots SET
          name = ?,
          avatar = ?,
          role = ?,
          is_master = ?,
          runtime_type = ?,
          runtime_config_json = ?,
          workspace_root = ?,
          approval_policy = ?,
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
        patch.runtimeType ?? existing.runtimeType,
        JSON.stringify(patch.runtimeConfig ?? existing.runtimeConfig),
        patch.workspaceRoot ?? existing.workspaceRoot,
        patch.approvalPolicy ?? existing.approvalPolicy,
        JSON.stringify(patch.extraMcpServers ?? existing.extraMcpServers),
        (patch.enabled ?? existing.enabled) ? 1 : 0,
        now,
        botId
      );

    // 同步单聊频道名称
    if (patch.name) {
      this.db
        .prepare("UPDATE channels SET name = ?, updated_at = ? WHERE id = ?")
        .run(patch.name, now, `ch_dm_${botId}`);
    }

    return this.getBot(botId);
  }

  deleteBot(botId: string): boolean {
    const res = this.db.prepare("DELETE FROM bots WHERE id = ?").run(botId) as { changes?: number };
    return Boolean(res.changes && res.changes > 0);
  }

  /**
   * 首次启动时初始化默认 Bot 团队与一个默认「多 Bot 协作群」，开箱即可体验
   */
  seedDefaultsIfEmpty(): void {
    const countRow = this.db.prepare("SELECT COUNT(*) as cnt FROM bots").get() as { cnt: number };
    if (countRow.cnt > 0) return;

    const master = this.createBot({
      id: "bot_master",
      name: "浩总管 (主 Bot)",
      avatar: "🧭",
      role: "总控协调者，负责拆解复杂需求、调度前端/后端 Bot 协作并汇总最终结果",
      persona:
        "你是 haoAgent 的主控协调 Bot「浩总管」。面对多领域复杂任务时，你善于先调用 list_bots 明确分工，再通过 send_to_bot 或 post_to_channel 调度专业 Bot 并行完成，最后把结论清晰交付给用户。",
      isMaster: true,
      runtimeType: "claude-sdk",
      runtimeConfig: {},
      workspaceRoot: "",
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });

    const fe = this.createBot({
      id: "bot_frontend",
      name: "前端专家 Bot",
      avatar: "🎨",
      role: "专攻 React / TypeScript / CSS / Electron 交互与组件实现",
      persona:
        "你是前端工程专家 Bot，擅长 React、TypeScript、状态管理与现代极简桌面端/移动端 UI 实现。收到任务后会优先检索自己过往沉淀的前端约定记忆。",
      isMaster: false,
      runtimeType: "claude-sdk",
      runtimeConfig: {},
      workspaceRoot: "",
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });

    const be = this.createBot({
      id: "bot_backend",
      name: "后端专家 Bot",
      avatar: "⚙️",
      role: "专攻 Node.js / SQLite / 协议设计 / 接口联调与自动化测试",
      persona:
        "你是后端与协议架构专家 Bot，擅长 Node.js、TypeScript、SQLite、JSON-RPC/MCP 协议设计与严格测试验证。修改接口或数据模型后会主动记录关键决策到自己的记忆中。",
      isMaster: false,
      runtimeType: "codex-app",
      runtimeConfig: {},
      workspaceRoot: "",
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });

    const now = new Date().toISOString();
    const groupId = "ch_grp_default";
    this.db
      .prepare(
        `INSERT OR IGNORE INTO channels (id, type, name, master_bot_id, workspace_root, max_hops, archived, created_at, updated_at)
         VALUES (?, 'group', '多 Bot 协作频道', ?, '', 4, 0, ?, ?)`
      )
      .run(groupId, master.id, now, now);

    for (const bot of [master, fe, be]) {
      this.db
        .prepare("INSERT OR IGNORE INTO channel_members (channel_id, bot_id, joined_at) VALUES (?, ?, ?)")
        .run(groupId, bot.id, now);
    }
  }

  private rowToBot(row: BotRow): BotConfig {
    let persona = "";
    if (fs.existsSync(row.persona_path)) {
      persona = fs.readFileSync(row.persona_path, "utf-8").trim();
    }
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
      runtimeType: row.runtime_type,
      runtimeConfig,
      workspaceRoot: row.workspace_root,
      approvalPolicy: row.approval_policy,
      extraMcpServers,
      enabled: row.enabled === 1,
      status: this.busyBots.has(row.id) ? "busy" : "idle",
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
