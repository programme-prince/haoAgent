import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  buildReferenceUri,
  type ProjectRecord,
  type ReferenceKind,
  type ResolvedReferenceCard,
} from "@haoagent/shared";
import type { BotRegistry } from "./bot-registry.js";
import type { CollabEngine } from "./collab-engine.js";
import type { ReferenceResolver } from "./reference-service.js";
import type { SettingsStore } from "./settings-store.js";
import { discoverLocalSkills } from "./skills-sync.js";

const MAX_FILE_READ_BYTES = 200 * 1024;
const MAX_MESSAGE_FULL_CHARS = 20_000;

export interface DaemonReferenceResolverDeps {
  db: DatabaseSync;
  dataDir: string;
  botRegistry: BotRegistry;
  collabEngine: CollabEngine;
  settingsStore: SettingsStore;
  listProjects: () => ProjectRecord[];
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p).replace(/\\/g, "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isWithinDirectory(filePath: string, rootDir: string): boolean {
  const normFile = normalizePathForCompare(filePath);
  const normRoot = normalizePathForCompare(rootDir).replace(/\/+$/, "");
  return normFile === normRoot || normFile.startsWith(`${normRoot}/`);
}

function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1)}…`;
}

/**
 * Resolves canonical `hao://<kind>/<id>` URIs into compact cards (or controlled
 * full content when `full=true`). Never throws and never exposes secrets/headers.
 */
export function createDaemonReferenceResolver(deps: DaemonReferenceResolverDeps): ReferenceResolver {
  const knownRoots = (): string[] => {
    const roots = new Set<string>();
    for (const p of deps.listProjects()) {
      if (p.root?.trim()) roots.add(path.resolve(p.root));
    }
    for (const ch of deps.collabEngine.listChannels()) {
      if (ch.workspaceRoot?.trim()) roots.add(path.resolve(ch.workspaceRoot));
    }
    return [...roots];
  };

  const resolveFile = (id: string, full: boolean): ResolvedReferenceCard | null => {
    if (!id || id.includes("\0")) return null;
    const roots = knownRoots();
    let targetPath: string | null = null;
    if (path.isAbsolute(id)) {
      const candidate = path.resolve(id);
      if (roots.some((root) => isWithinDirectory(candidate, root))) {
        targetPath = candidate;
      }
    } else {
      for (const root of roots) {
        const candidate = path.resolve(root, id);
        if (isWithinDirectory(candidate, root) && fs.existsSync(candidate)) {
          targetPath = candidate;
          break;
        }
      }
    }
    if (!targetPath || !fs.existsSync(targetPath)) return null;
    let stat: fs.Stats;
    try {
      const real = fs.realpathSync(targetPath);
      if (!roots.some((root) => {
        try {
          return isWithinDirectory(real, fs.realpathSync(root));
        } catch {
          return isWithinDirectory(real, root);
        }
      })) {
        return null;
      }
      stat = fs.statSync(real);
      targetPath = real;
    } catch {
      return null;
    }
    if (!stat.isFile()) {
      return {
        uri: buildReferenceUri("file", id),
        kind: "file",
        id,
        title: path.basename(targetPath),
        summary: stat.isDirectory() ? "Directory" : "Special file",
        meta: { isDirectory: stat.isDirectory() },
        missing: false,
      };
    }
    const readLen = Math.min(stat.size, MAX_FILE_READ_BYTES);
    let summary = `${stat.size} bytes`;
    let content: string | undefined;
    try {
      const fd = fs.openSync(targetPath, "r");
      try {
        const buf = Buffer.alloc(readLen);
        const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
        const slice = buf.subarray(0, bytesRead);
        if (isBinaryBuffer(slice)) {
          summary = `Binary file (${stat.size} bytes)`;
        } else {
          const text = slice.toString("utf8");
          const lines = text.split(/\r?\n/);
          summary = `${lines.length} lines · ${stat.size} bytes`;
          if (full) {
            content = stat.size > MAX_FILE_READ_BYTES ? `${text}\n…[truncated]` : text;
          }
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return null;
    }
    return {
      uri: buildReferenceUri("file", id),
      kind: "file",
      id,
      title: path.basename(targetPath),
      summary,
      meta: { size: stat.size, path: targetPath.replace(/\\/g, "/") },
      missing: false,
      ...(content !== undefined ? { content } : {}),
    };
  };

  const resolveProject = (id: string): ResolvedReferenceCard | null => {
    const project = deps.listProjects().find((p) => p.id === id || p.name === id);
    if (!project) return null;
    return {
      uri: buildReferenceUri("project", project.id),
      kind: "project",
      id: project.id,
      title: project.name,
      summary: project.root || "",
      meta: { root: project.root, ...(project.hostId ? { hostId: project.hostId } : {}) },
      missing: false,
    };
  };

  const resolveHost = (id: string): ResolvedReferenceCard | null => {
    const row = deps.db
      .prepare(
        "SELECT id, kind, wsl_distro, label, host, port, username, remote_platform FROM remote_hosts WHERE id = ? OR label = ? LIMIT 1"
      )
      .get(id, id) as
      | { id: string; kind?: string; wsl_distro?: string | null; label: string; host: string; port: number; username: string; remote_platform: string | null }
      | undefined;
    if (!row) return null;
    const isWsl = row.kind === "wsl";
    return {
      uri: buildReferenceUri("host", row.id),
      kind: "host",
      id: row.id,
      title: row.label || row.host,
      summary: isWsl ? `WSL · ${row.wsl_distro || row.host}` : `${row.username}@${row.host}:${row.port}`,
      meta: {
        kind: isWsl ? "wsl" : "ssh",
        ...(isWsl && row.wsl_distro ? { wslDistro: row.wsl_distro } : {}),
        host: row.host,
        port: row.port,
        ...(row.remote_platform ? { platform: row.remote_platform } : {}),
      },
      missing: false,
    };
  };

  const resolveBot = (id: string): ResolvedReferenceCard | null => {
    const bot = deps.botRegistry.getBot(id);
    if (!bot) return null;
    return {
      uri: buildReferenceUri("bot", bot.id),
      kind: "bot",
      id: bot.id,
      title: bot.name,
      summary: truncateText(bot.role, 180),
      meta: { runtimeType: bot.runtimeType, status: bot.status ?? "idle", enabled: bot.enabled },
      missing: false,
    };
  };

  const resolveSkill = (id: string, full: boolean): ResolvedReferenceCard | null => {
    const botsDir = path.join(deps.dataDir, "bots");
    const discovered = discoverLocalSkills(botsDir);
    const target = id.trim().toLowerCase();
    const skill = discovered.skills.find(
      (s) => s.name.toLowerCase() === target || s.id.toLowerCase() === target
    );
    if (!skill) return null;
    let content: string | undefined;
    if (full && skill.skillFilePath && fs.existsSync(skill.skillFilePath)) {
      let fd: number | null = null;
      try {
        const stat = fs.statSync(skill.skillFilePath);
        if (stat.isFile()) {
          fd = fs.openSync(skill.skillFilePath, "r");
          const readLen = Math.min(stat.size, MAX_MESSAGE_FULL_CHARS * 4);
          const buf = Buffer.alloc(readLen);
          const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
          content = buf.subarray(0, bytesRead).toString("utf8").slice(0, MAX_MESSAGE_FULL_CHARS);
        }
      } catch {
        content = undefined;
      } finally {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch { /* ignore */ }
        }
      }
    }
    return {
      uri: buildReferenceUri("skill", skill.name),
      kind: "skill",
      id: skill.name,
      title: skill.name,
      summary: truncateText(skill.description || skill.source, 200),
      meta: { sourceType: skill.sourceType, source: skill.source },
      missing: false,
      ...(content !== undefined ? { content } : {}),
    };
  };

  const resolveChannel = (id: string): ResolvedReferenceCard | null => {
    const ch = deps.collabEngine.getChannel(id);
    if (!ch) return null;
    return {
      uri: buildReferenceUri("channel", ch.id),
      kind: "channel",
      id: ch.id,
      title: ch.name,
      summary: `${ch.type} · ${ch.memberBotIds.length} bots${ch.archived ? " (archived)" : ""}`,
      meta: { type: ch.type, archived: Boolean(ch.archived), memberCount: ch.memberBotIds.length },
      missing: false,
    };
  };

  const resolveMessage = (id: string, full: boolean): ResolvedReferenceCard | null => {
    const row = deps.db
      .prepare(
        "SELECT id, channel_id, sender_type, sender_bot_id, content, created_at FROM messages WHERE id = ? LIMIT 1"
      )
      .get(id) as
      | {
          id: string;
          channel_id: string;
          sender_type: string;
          sender_bot_id: string | null;
          content: string;
          created_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      uri: buildReferenceUri("message", row.id),
      kind: "message",
      id: row.id,
      title: row.sender_bot_id || row.sender_type,
      summary: truncateText(row.content, 200),
      meta: { channelId: row.channel_id, senderType: row.sender_type, createdAt: row.created_at },
      missing: false,
      ...(full ? { content: row.content.slice(0, MAX_MESSAGE_FULL_CHARS) } : {}),
    };
  };

  const resolveItem = (id: string, full: boolean): ResolvedReferenceCard | null => {
    const row = deps.db
      .prepare(
        "SELECT id, channel_id, title, description, status, owner_bot_id FROM work_items WHERE id = ? LIMIT 1"
      )
      .get(id) as
      | {
          id: string;
          channel_id: string;
          title: string;
          description: string;
          status: string;
          owner_bot_id: string | null;
        }
      | undefined;
    if (!row) return null;
    return {
      uri: buildReferenceUri("item", row.id),
      kind: "item",
      id: row.id,
      title: row.title,
      summary: `[${row.status}] ${truncateText(row.description, 160)}`.trim(),
      meta: { channelId: row.channel_id, status: row.status, ...(row.owner_bot_id ? { ownerBotId: row.owner_bot_id } : {}) },
      missing: false,
      ...(full ? { content: row.description.slice(0, MAX_MESSAGE_FULL_CHARS) } : {}),
    };
  };

  const resolveMemory = (id: string): ResolvedReferenceCard | null => {
    try {
      const fact = deps.db
        .prepare(
          "SELECT id, scope, category, text, is_private FROM memory_facts WHERE id = ? AND is_private = 0 LIMIT 1"
        )
        .get(id) as { id: string; scope: string; category: string; text: string; is_private: number } | undefined;
      if (fact) {
        return {
          uri: buildReferenceUri("memory", fact.id),
          kind: "memory",
          id: fact.id,
          title: `${fact.scope}/${fact.category}`,
          summary: truncateText(fact.text, 200),
          meta: { scope: fact.scope, category: fact.category },
          missing: false,
        };
      }
      const exp = deps.db
        .prepare("SELECT id, scope, title, summary FROM memory_experiences WHERE id = ? LIMIT 1")
        .get(id) as { id: string; scope: string; title: string; summary: string } | undefined;
      if (exp) {
        return {
          uri: buildReferenceUri("memory", exp.id),
          kind: "memory",
          id: exp.id,
          title: exp.title,
          summary: truncateText(exp.summary, 200),
          meta: { scope: exp.scope, type: "experience" },
          missing: false,
        };
      }
    } catch {
      return null;
    }
    return null;
  };

  const resolveMcp = (id: string): ResolvedReferenceCard | null => {
    const server = deps.settingsStore
      .listMcpServers()
      .find((s) => s.name === id || s.id === id);
    if (!server) return null;
    let safeUrlSummary = "";
    if (server.url) {
      try {
        const parsed = new URL(server.url);
        safeUrlSummary = ` · ${parsed.origin}${parsed.pathname}`;
      } catch {
        safeUrlSummary = "";
      }
    }
    // Never include headers, env, URL credentials/query, or oauth secrets in reference cards.
    return {
      uri: buildReferenceUri("mcp", server.name),
      kind: "mcp",
      id: server.name,
      title: server.name,
      summary: `${server.transport}${safeUrlSummary} · ${server.enabled ? "enabled" : "disabled"}`,
      meta: { transport: server.transport, enabled: server.enabled, oauthEnabled: Boolean(server.oauth?.enabled) },
      missing: false,
    };
  };

  const canAccessChannel = (
    channelId: string,
    access?: { allowedChannelIds?: string[] | null }
  ): boolean => {
    if (!access || access.allowedChannelIds === undefined || access.allowedChannelIds === null) {
      return true;
    }
    return access.allowedChannelIds.includes(channelId);
  };

  return {
    resolve(
      kind: ReferenceKind,
      id: string,
      full: boolean,
      access?: { allowedChannelIds?: string[] | null; allowAllMemoryScopes?: boolean; botId?: string }
    ): ResolvedReferenceCard | null {
      try {
        switch (kind) {
          case "file":
            return resolveFile(id, full);
          case "project":
            return resolveProject(id);
          case "host":
            return resolveHost(id);
          case "bot":
            return resolveBot(id);
          case "skill":
            return resolveSkill(id, full);
          case "channel":
            if (!canAccessChannel(id, access)) return null;
            return resolveChannel(id);
          case "message": {
            const card = resolveMessage(id, full);
            if (!card) return null;
            const chId = typeof card.meta?.channelId === "string" ? card.meta.channelId : "";
            return canAccessChannel(chId, access) ? card : null;
          }
          case "item": {
            const card = resolveItem(id, full);
            if (!card) return null;
            const chId = typeof card.meta?.channelId === "string" ? card.meta.channelId : "";
            return canAccessChannel(chId, access) ? card : null;
          }
          case "memory": {
            const card = resolveMemory(id);
            if (!card) return null;
            if (access && access.allowAllMemoryScopes === false && card.meta?.scope === "bot") {
              return null;
            }
            return card;
          }
          case "mcp":
            return resolveMcp(id);
          default:
            return null;
        }
      } catch {
        return null;
      }
    },
  };
}
