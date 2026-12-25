import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveAgentHome,
  resolveClaudeJsonPath,
  type DiscoveredMcpServer,
  type DiscoveredMcpServersResponse,
} from "@haoagent/shared";

interface RawMcpEntry {
  name: string;
  source: string;
  transport: "http" | "stdio";
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

function toStringRecord(val: unknown): Record<string, string> | undefined {
  if (!val || typeof val !== "object" || Array.isArray(val)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (k.trim() && v !== undefined && v !== null) {
      out[k.trim()] = String(v);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function readJsonMcpFile(filePath: string, source: string): RawMcpEntry[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const serversMap =
      (parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)
        ? (parsed.mcpServers as Record<string, unknown>)
        : null) ??
      (parsed.servers && typeof parsed.servers === "object" && !Array.isArray(parsed.servers)
        ? (parsed.servers as Record<string, unknown>)
        : null);
    if (!serversMap) return [];

    const entries: RawMcpEntry[] = [];
    for (const [name, value] of Object.entries(serversMap)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const obj = value as Record<string, unknown>;
      const url =
        typeof obj.url === "string"
          ? obj.url.trim()
          : typeof obj.serverUrl === "string"
            ? obj.serverUrl.trim()
            : typeof obj.httpUrl === "string"
              ? obj.httpUrl.trim()
              : "";
      const command = typeof obj.command === "string" ? obj.command.trim() : "";
      const args = Array.isArray(obj.args) ? obj.args.map((a) => String(a)) : undefined;
      const env = toStringRecord(obj.env);
      const headers = toStringRecord(obj.headers ?? obj.httpHeaders ?? obj.http_headers);

      if (url) {
        entries.push({ name, source, transport: "http", url, ...(headers ? { headers } : {}) });
      } else if (command) {
        entries.push({
          name,
          source,
          transport: "stdio",
          command,
          ...(args && args.length > 0 ? { args } : {}),
          ...(env ? { env } : {}),
        });
      }
    }
    return entries;
  } catch {
    return [];
  }
}

function parseTomlString(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    try {
      if (s.startsWith('"')) return JSON.parse(s) as string;
    } catch {
      // fall through
    }
    return s.slice(1, -1);
  }
  return s;
}

function parseTomlStringArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];
  const inner = trimmed.slice(1, -1);
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < inner.length) {
        cur += ch + inner[i + 1];
        i++;
      } else if (ch === quote) {
        cur += ch;
        quote = null;
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      if (cur.trim()) out.push(parseTomlString(cur));
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(parseTomlString(cur));
  return out;
}

function parseTomlInlineTable(raw: string): Record<string, string> {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return {};
  const inner = trimmed.slice(1, -1);
  const out: Record<string, string> = {};
  const parts: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < inner.length) {
        cur += ch + inner[i + 1];
        i++;
      } else if (ch === quote) {
        cur += ch;
        quote = null;
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  for (const p of parts) {
    const eq = p.indexOf("=");
    if (eq <= 0) continue;
    const k = parseTomlString(p.slice(0, eq));
    const v = parseTomlString(p.slice(eq + 1));
    if (k) out[k] = v;
  }
  return out;
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function readCodexTomlMcps(filePath: string): RawMcpEntry[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    const map = new Map<
      string,
      {
        command?: string;
        args?: string[];
        url?: string;
        env: Record<string, string>;
        headers: Record<string, string>;
      }
    >();

    let currentName: string | null = null;
    let currentSub: "root" | "env" | "headers" = "root";

    for (const rawLine of raw.split(/\r?\n/)) {
      const line = stripTomlComment(rawLine).trim();
      if (!line) continue;

      const secMatch = line.match(/^\[(.+)\]$/);
      if (secMatch) {
        const sec = secMatch[1].trim();
        const mcpMatch = sec.match(/^mcp_servers\.("[^"]+"|'[^']+'|[^.\s]+)(?:\.(env|http_headers|headers))?$/);
        if (mcpMatch) {
          currentName = parseTomlString(mcpMatch[1]);
          const sub = mcpMatch[2];
          currentSub = sub === "env" ? "env" : sub === "http_headers" || sub === "headers" ? "headers" : "root";
          if (!map.has(currentName)) {
            map.set(currentName, { env: {}, headers: {} });
          }
        } else {
          currentName = null;
          currentSub = "root";
        }
        continue;
      }

      if (!currentName) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = parseTomlString(line.slice(0, eq));
      const val = line.slice(eq + 1).trim();
      const rec = map.get(currentName)!;

      if (currentSub === "env") {
        rec.env[key] = parseTomlString(val);
      } else if (currentSub === "headers") {
        rec.headers[key] = parseTomlString(val);
      } else {
        if (key === "command") rec.command = parseTomlString(val);
        else if (key === "args") rec.args = parseTomlStringArray(val);
        else if (key === "url") rec.url = parseTomlString(val);
        else if (key === "env") Object.assign(rec.env, parseTomlInlineTable(val));
        else if (key === "http_headers" || key === "headers") {
          Object.assign(rec.headers, parseTomlInlineTable(val));
        }
      }
    }

    const entries: RawMcpEntry[] = [];
    for (const [name, rec] of map.entries()) {
      if (rec.url) {
        entries.push({
          name,
          source: "Codex",
          transport: "http",
          url: rec.url,
          ...(Object.keys(rec.headers).length > 0 ? { headers: rec.headers } : {}),
        });
      } else if (rec.command) {
        entries.push({
          name,
          source: "Codex",
          transport: "stdio",
          command: rec.command,
          ...(rec.args && rec.args.length > 0 ? { args: rec.args } : {}),
          ...(Object.keys(rec.env).length > 0 ? { env: rec.env } : {}),
        });
      }
    }
    return entries;
  } catch {
    return [];
  }
}

export function discoverLocalMcpServers(
  existingNames: Set<string>,
  homeDir = os.homedir()
): DiscoveredMcpServersResponse {
  const scannedSources: string[] = [];
  const allEntries: RawMcpEntry[] = [];

  const claudeHome = resolveAgentHome("claude", { home: homeDir });
  const agyCliHome = resolveAgentHome("antigravity", { home: homeDir });
  const cursorHome = resolveAgentHome("cursor", { home: homeDir });
  const jsonTargets: Array<{ source: string; filePath: string }> = [
    { source: "Claude", filePath: resolveClaudeJsonPath({ home: homeDir }) },
    { source: "Claude", filePath: path.join(claudeHome, "settings.json") },
    { source: "Antigravity", filePath: path.join(agyCliHome, "mcp_config.json") },
    { source: "Antigravity", filePath: path.join(homeDir, ".gemini", "antigravity", "mcp_config.json") },
    { source: "Cursor", filePath: path.join(cursorHome, "mcp.json") },
  ];

  for (const target of jsonTargets) {
    if (fs.existsSync(target.filePath)) {
      if (!scannedSources.includes(target.source)) scannedSources.push(target.source);
      allEntries.push(...readJsonMcpFile(target.filePath, target.source));
    }
  }

  const codexToml = path.join(resolveAgentHome("codex", { home: homeDir }), "config.toml");
  if (fs.existsSync(codexToml)) {
    if (!scannedSources.includes("Codex")) scannedSources.push("Codex");
    allEntries.push(...readCodexTomlMcps(codexToml));
  }

  const merged = new Map<string, DiscoveredMcpServer>();
  for (const entry of allEntries) {
    const norm = entry.name.trim().toLowerCase();
    if (!norm || norm === "haoagent-hub") continue;
    const existing = merged.get(norm);
    if (existing) {
      if (!existing.sources.includes(entry.source)) {
        existing.sources.push(entry.source);
      }
    } else {
      merged.set(norm, {
        key: norm,
        name: entry.name.trim(),
        sources: [entry.source],
        transport: entry.transport,
        url: entry.url,
        headers: entry.headers,
        command: entry.command,
        args: entry.args,
        env: entry.env,
        imported: existingNames.has(norm),
      });
    }
  }

  return {
    servers: Array.from(merged.values()),
    scannedSources,
  };
}
