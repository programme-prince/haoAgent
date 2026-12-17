import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getBotDir, getGroupDir, getGroupWorkspaceDir } from "@haoagent/shared";

/** 未被任何消息引用的上传文件，超过这个保留期才会被清理。 */
export const UPLOAD_ORPHAN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface UploadGcResult {
  /** 实际扫描过的 uploads 目录数。 */
  scannedDirs: number;
  /** 扫描到的文件总数。 */
  scannedFiles: number;
  /** 被删除的孤儿文件绝对路径。 */
  removed: string[];
}

interface ChannelRow {
  id: string;
  type: string;
  workspace_root: string | null;
}

interface MemberRow {
  channel_id: string;
  bot_id: string;
}

/**
 * 清理 uploads 目录中没有被任何记录引用、且已超过保留期的孤儿文件。
 * 只处理 daemon 自己写入的默认上传目录（Bot 目录 / 群目录下的 workspace/uploads），
 * 群绑定到自定义工作区目录时不扫描，避免误删用户自己的文件。
 */
export function pruneOrphanUploads(
  db: DatabaseSync,
  dataDir: string,
  options: { ttlMs?: number; now?: number } = {}
): UploadGcResult {
  const ttlMs = options.ttlMs ?? UPLOAD_ORPHAN_TTL_MS;
  const now = options.now ?? Date.now();
  const result: UploadGcResult = { scannedDirs: 0, scannedFiles: 0, removed: [] };

  const channels = db
    .prepare("SELECT id, type, workspace_root FROM channels")
    .all() as unknown as ChannelRow[];
  const members = db
    .prepare("SELECT channel_id, bot_id FROM channel_members ORDER BY joined_at ASC")
    .all() as unknown as MemberRow[];
  const membersByChannel = new Map<string, string[]>();
  for (const member of members) {
    const list = membersByChannel.get(member.channel_id);
    if (list) list.push(member.bot_id);
    else membersByChannel.set(member.channel_id, [member.bot_id]);
  }

  // 同一个 uploads 目录可能被多个会话共用（一个 Bot 的所有私聊）。
  const dirs = new Set<string>();
  for (const channel of channels) {
    if (channel.type === "group") {
      const defaultWs = getGroupWorkspaceDir(channel.id, dataDir);
      const useCustomDir =
        Boolean(channel.workspace_root) &&
        path.resolve(channel.workspace_root!) !== path.resolve(defaultWs);
      if (useCustomDir) continue;
      dirs.add(path.resolve(path.join(getGroupDir(channel.id, dataDir), "workspace", "uploads")));
    } else if (channel.type === "dm") {
      const botId = membersByChannel.get(channel.id)?.[0];
      if (!botId) continue;
      dirs.add(path.resolve(path.join(getBotDir(botId, dataDir), "workspace", "uploads")));
    }
  }

  // 引用索引按需构建：只有真的发现候选孤儿文件时才会扫描历史记录。
  let isReferenced: ((name: string) => boolean) | null = null;

  for (const dir of dirs) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    result.scannedDirs += 1;

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      result.scannedFiles += 1;
      const fullPath = path.join(dir, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (now - stat.mtimeMs < ttlMs) continue;
      isReferenced ??= createReferenceChecker(db);
      if (isReferenced(entry.name)) continue;
      try {
        fs.unlinkSync(fullPath);
        result.removed.push(fullPath);
      } catch {
        // 文件被占用或已被删除：下次启动再试。
      }
    }
  }

  return result;
}

/**
 * 构建「这个文件名是否被别处引用过」的判定函数。
 *
 * 除了消息附件，还要覆盖这几类引用：
 * - Bot 用 Read 之类的工具读过的截图（只出现在工具调用记录里）；
 * - 消息正文里提到的文件名；
 * - 工作项评论、Offer 数据里带的文件路径；
 * - 别的会话（例如工作区绑定到本目录的群）引用的同名文件。
 *
 * 做法是把这些文本拼成一个小写索引后做子串匹配。宁可多留，不可误删。
 * 索引只在真的存在候选文件时才构建，没有孤儿时零开销。
 */
function createReferenceChecker(db: DatabaseSync): (name: string) => boolean {
  const chunks: string[] = [];
  // 每张表给出从全到简的候选查询：老版本库缺少某个新列时自动降级，
  // 而不是整条查询失败、让保护逻辑静默失效。
  const queries = [
    [
      "SELECT content, tool_calls_json, blocks_json, attachments_json FROM messages",
      "SELECT content, tool_calls_json, attachments_json FROM messages",
      "SELECT content, attachments_json FROM messages",
    ],
    [
      "SELECT content, attachments_json FROM work_item_comments",
      "SELECT content FROM work_item_comments",
    ],
    [
      "SELECT payload_json, result_json FROM offers",
      "SELECT payload_json FROM offers",
    ],
  ];
  for (const candidates of queries) {
    for (const sql of candidates) {
      let rows: Record<string, unknown>[];
      try {
        rows = db.prepare(sql).all() as unknown as Record<string, unknown>[];
      } catch {
        continue;
      }
      for (const row of rows) {
        for (const value of Object.values(row)) {
          if (typeof value === "string" && value) chunks.push(value);
        }
      }
      break;
    }
  }
  const haystack = chunks.join("\n").toLowerCase();
  return (name: string) => haystack.includes(name.toLowerCase());
}
