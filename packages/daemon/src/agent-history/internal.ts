import type { DatabaseSync } from "node:sqlite";

// Match the injected envelopes, including legacy previews clipped at the epoch number.
// A bare bracketed heading can also be the start of an ordinary CLI prompt.
const groupEpochPrompt = /^\s*\[\s*(?:群聊\s*L1\s*状态卡|Group\s+L1\s+Status\s+Card)\s*\(\s*Epoch\s*#\s*\d+(?:\s*\.\.\.\s*$|\s*\)\s*;\s*(?:call\s+|如需查阅更早原话请调用\s*)search_conversations\b)/i;
const groupContextPrompt = /^\s*\[\s*(?:以下为当前群聊最近的对话上下文\s*,\s*请在此基础上继续响应最新消息|Recent\s+conversation\s+context\s+in\s+this\s+group\s+chat\s*;\s*respond\s+to\s+the\s+latest\s+message\s+based\s+on\s+it)\s*\](?=\s*(?:<<<|$))/i;

export function hasGroupPrompt(value: string | null | undefined): boolean {
  if (!value) return false;
  const normalized = value.normalize("NFKC");
  return groupEpochPrompt.test(normalized) || groupContextPrompt.test(normalized);
}

export const internalChannel = `(c.type = 'group' OR c.source_group_id IS NOT NULL OR c.source_dispatch_id IS NOT NULL)`;

export function installInternalHistoryTracking(db: DatabaseSync): void {
  db.function("agent_history_group_prompt", { deterministic: true }, value =>
    Number(typeof value === "string" && hasGroupPrompt(value)));
  db.exec(`CREATE TABLE IF NOT EXISTS internal_agent_runtime_sessions (
    runtime_type TEXT NOT NULL,
    provider_session_id TEXT NOT NULL,
    PRIMARY KEY (runtime_type, provider_session_id)
  );`);
  // The runtime row stores only the latest ID for a bot and channel. Record provenance
  // when that row is written, including sessions whose logs have never been scanned.
  for (const [name, event] of [["insert", "INSERT"], ["update", "UPDATE OF runtime_type, external_session_id, channel_id"]]) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS internal_agent_runtime_sessions_${name} AFTER ${event} ON runtime_sessions
      WHEN EXISTS (SELECT 1 FROM channels c WHERE c.id = NEW.channel_id AND c.host_id IS NULL AND ${internalChannel})
      BEGIN
        INSERT INTO internal_agent_runtime_sessions VALUES (NEW.runtime_type, NEW.external_session_id) ON CONFLICT DO NOTHING;
      END;`);
  }
  db.exec(`INSERT OR IGNORE INTO internal_agent_runtime_sessions
    SELECT r.runtime_type, r.external_session_id FROM runtime_sessions r JOIN channels c ON c.id = r.channel_id
    WHERE c.host_id IS NULL AND ${internalChannel};`);
}

export const sessionFrom = `FROM external_agent_sessions s JOIN external_agent_sources src ON src.path = s.source_path
  LEFT JOIN external_agent_session_links link ON link.external_session_id = s.id`;
export const runtimeTypeForAgent = `CASE src.agent
  WHEN 'codex' THEN 'codex-app'
  WHEN 'claude' THEN 'claude-sdk'
  ELSE src.agent
END`;
export const internalSession = `s.internal = 1
  OR agent_history_group_prompt(s.first_prompt) = 1
  OR agent_history_group_prompt(s.title) = 1
  OR EXISTS (SELECT 1 FROM channels c WHERE c.id = link.channel_id AND ${internalChannel})
  OR EXISTS (SELECT 1 FROM internal_agent_runtime_sessions r
    WHERE r.runtime_type = ${runtimeTypeForAgent} AND r.provider_session_id = s.provider_session_id)`;

export function isInternalHistoryBinding(db: DatabaseSync, id: string, runtimeType: string, providerSessionId: string): boolean {
  return Boolean(db.prepare(`SELECT 1 WHERE EXISTS (SELECT 1 ${sessionFrom} WHERE s.id = ? AND (${internalSession}))
    OR EXISTS (SELECT 1 FROM external_agent_session_links link JOIN channels c ON c.id = link.channel_id
      WHERE link.external_session_id = ? AND ${internalChannel})
    OR EXISTS (SELECT 1 FROM internal_agent_runtime_sessions WHERE runtime_type = ? AND provider_session_id = ?)`)
    .get(id, id, runtimeType, providerSessionId));
}

export function recordTransientInternalRuntime(db: DatabaseSync, channelId: string, runtimeType: string, providerSessionId: string): void {
  db.prepare(`INSERT INTO internal_agent_runtime_sessions
    SELECT ?, ? FROM channels c WHERE c.id = ? AND c.host_id IS NULL AND ${internalChannel}
    ON CONFLICT DO NOTHING`).run(runtimeType, providerSessionId, channelId);
}
