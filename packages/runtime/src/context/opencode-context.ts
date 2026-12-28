import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { reconcileContextWindow, type RuntimeContextUsage } from "@haoagent/shared";
import { getOpenCodeDbPath, readOpenCodeLocalMetadata } from "../adapters/opencode.js";
import { tokenUsage } from "../usage.js";

function formatModel(providerId: unknown, modelId: unknown): string {
  const id = typeof modelId === "string" ? modelId.trim() : "";
  if (!id) return "";
  const provider = typeof providerId === "string" ? providerId.trim() : "";
  return provider && !id.includes("/") ? `${provider}/${id}` : id;
}

/**
 * Reads the latest live context window usage & compaction state for an OpenCode session
 * directly from OpenCode's local SQLite DB (supports both v2 `session_message` and v1 `message`).
 */
export function readOpenCodeContext(
  sessionId: string,
  dbPath = getOpenCodeDbPath()
): RuntimeContextUsage | null {
  if (!sessionId || !fs.existsSync(dbPath)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    let tokens: number | null = null;
    let model = "";
    let lastCompaction: RuntimeContextUsage["lastCompaction"] = null;

    // 1. OpenCode v2 (`session_message`)
    try {
      const assistant = db
        .prepare(
          `SELECT json_extract(data,'$.model.providerID') AS providerID,
                  json_extract(data,'$.model.id') AS modelID,
                  json_extract(data,'$.tokens') AS tokens
           FROM session_message
           WHERE session_id = ? AND type = 'assistant'
             AND json_extract(data,'$.tokens') IS NOT NULL
           ORDER BY seq DESC, time_created DESC LIMIT 1`
        )
        .get(sessionId) as { providerID?: unknown; modelID?: unknown; tokens?: unknown } | undefined;

      if (assistant && typeof assistant.tokens === "string") {
        model = formatModel(assistant.providerID, assistant.modelID);
        const parsed = tokenUsage("opencode", JSON.parse(assistant.tokens), model || undefined);
        if (parsed) {
          tokens = parsed.input + parsed.output;
        }
      }

      const compact = db
        .prepare(
          `SELECT json_extract(data,'$.reason') AS reason,
                  json_extract(data,'$.tokens') AS tokens
           FROM session_message
           WHERE session_id = ? AND type = 'compaction'
           ORDER BY seq DESC, time_created DESC LIMIT 1`
        )
        .get(sessionId) as { reason?: unknown; tokens?: unknown } | undefined;

      if (compact) {
        let compactTokens: number | null = null;
        if (typeof compact.tokens === "string") {
          const parsed = tokenUsage("opencode", JSON.parse(compact.tokens));
          if (parsed) compactTokens = parsed.input + parsed.output;
        }
        lastCompaction = {
          automatic: compact.reason !== "manual",
          tokens: compactTokens,
        };
      }
    } catch {
      // ignore if session_message table does not exist
    }

    // 2. Fallback to OpenCode v1 (`message`)
    if (tokens === null) {
      try {
        const legacy = db
          .prepare(
            `SELECT json_extract(data,'$.providerID') AS providerID,
                    json_extract(data,'$.modelID') AS modelID,
                    json_extract(data,'$.tokens') AS tokens
             FROM message
             WHERE session_id = ? AND json_extract(data,'$.role') = 'assistant'
               AND json_extract(data,'$.tokens') IS NOT NULL
             ORDER BY time_created DESC LIMIT 1`
          )
          .get(sessionId) as { providerID?: unknown; modelID?: unknown; tokens?: unknown } | undefined;

        if (legacy && typeof legacy.tokens === "string") {
          model = formatModel(legacy.providerID, legacy.modelID);
          const parsed = tokenUsage("opencode", JSON.parse(legacy.tokens), model || undefined);
          if (parsed) {
            tokens = parsed.input + parsed.output;
          }
        }
      } catch {
        // ignore missing legacy table
      }
    }

    if (tokens === null && !lastCompaction) return null;

    let windowLimit: number | null = null;
    if (model) {
      const meta = readOpenCodeLocalMetadata();
      const entry = meta.catalogModels[model];
      windowLimit = reconcileContextWindow(entry?.contextLimit, model, entry?.name);
    }

    return {
      tokens,
      window: windowLimit,
      lastCompaction,
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}
