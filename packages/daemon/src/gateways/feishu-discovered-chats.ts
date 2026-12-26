import type { DatabaseSync } from "node:sqlite";
import type { FeishuAppConfig, FeishuChatSummary } from "@haoagent/shared";

export const MAX_DISCOVERED_CHATS = 500;

export interface FeishuDiscoveredChat extends FeishuChatSummary {
  lastSeenAt: string;
}

interface DiscoveredChatRow {
  chat_id: string;
  kind: FeishuDiscoveredChat["kind"];
  name: string | null;
  description: string | null;
  last_seen_at: string;
}

export class FeishuDiscoveredChatStore {
  constructor(private readonly db: DatabaseSync) {}

  list(accountId: string, appId: string): FeishuDiscoveredChat[] {
    const rows = this.db.prepare(
      `SELECT chat_id, kind, name, description, last_seen_at FROM im_feishu_discovered_chats
       WHERE account_id = ? AND app_id = ? ORDER BY last_seen_at DESC, rowid DESC LIMIT ?`
    ).all(accountId, appId, MAX_DISCOVERED_CHATS) as unknown as DiscoveredChatRow[];
    return rows.map((row) => ({
      chatId: row.chat_id,
      kind: row.kind,
      ...(row.name ? { name: row.name } : {}),
      ...(row.description ? { description: row.description } : {}),
      lastSeenAt: row.last_seen_at,
      discovered: true,
    }));
  }

  save(accountId: string, appId: string, chat: FeishuDiscoveredChat): void {
    this.db.prepare(
      `INSERT INTO im_feishu_discovered_chats
         (account_id, app_id, chat_id, kind, name, description, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (account_id, app_id, chat_id) DO UPDATE SET
         kind = excluded.kind, name = excluded.name, description = excluded.description,
         last_seen_at = excluded.last_seen_at`
    ).run(accountId, appId, chat.chatId, chat.kind, chat.name ?? null, chat.description ?? null, chat.lastSeenAt);
    this.db.prepare(
      `DELETE FROM im_feishu_discovered_chats WHERE rowid IN (
         SELECT rowid FROM im_feishu_discovered_chats
         WHERE account_id = ? AND app_id = ?
         ORDER BY last_seen_at DESC, rowid DESC LIMIT -1 OFFSET ?
       )`
    ).run(accountId, appId, MAX_DISCOVERED_CHATS);
  }

  retainApps(apps: ReadonlyArray<Pick<FeishuAppConfig, "id" | "appId">>): void {
    const configured = new Map(apps.map((app) => [app.id, app.appId]));
    const rows = this.db.prepare(
      "SELECT DISTINCT account_id, app_id FROM im_feishu_discovered_chats"
    ).all() as Array<{ account_id: string; app_id: string }>;
    const remove = this.db.prepare("DELETE FROM im_feishu_discovered_chats WHERE account_id = ? AND app_id = ?");
    for (const row of rows) {
      if (configured.get(row.account_id) !== row.app_id) remove.run(row.account_id, row.app_id);
    }
  }
}
