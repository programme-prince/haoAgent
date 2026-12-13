import { CreateGlobalMcpInputSchema, type CreateGlobalMcpInput } from "./types/settings.js";

export interface ParsedMcpResult {
  ok: boolean;
  kind?: "url" | "command" | "json";
  servers: CreateGlobalMcpInput[];
  error?: string;
}

function sanitizeServerName(raw: string): string {
  let s = raw
    .trim()
    .toLowerCase()
    .replace(/^@[^/]+\//, "");
  const lastSlash = s.lastIndexOf("/");
  const atIdx = s.indexOf("@", lastSlash + 1);
  if (atIdx >= 0 && atIdx < s.length - 1) {
    s = s.slice(0, atIdx);
  }
  const replaced = s
    .replace(/^(?:mcp-server-|server-|mcp-)/, "")
    .replace(/(?:-mcp|-server)$/, "")
    .replace(/[^a-z0-9_-]+/g, "-");
  let start = 0;
  let end = replaced.length;
  while (start < end && (replaced[start] === "-" || replaced[start] === "_")) start++;
  while (end > start && (replaced[end - 1] === "-" || replaced[end - 1] === "_")) end--;
  const cleaned = replaced.slice(start, end);
  return cleaned || "custom-mcp";
}

function inferNameFromUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const hostParts = u.hostname.split(".").filter(Boolean);
    const filtered = hostParts.filter(
      (p) => !["www", "mcp", "api", "app", "com", "org", "io", "ai", "dev", "net", "co"].includes(p.toLowerCase())
    );
    const base = filtered[0] || hostParts[0] || "http-mcp";
    if (u.hostname === "localhost" || u.hostname === "127.0.0.1") {
      const seg = u.pathname.split("/").filter(Boolean).find((s) => s.toLowerCase() !== "mcp" && s.toLowerCase() !== "sse");
      if (seg) return sanitizeServerName(seg);
      return u.port ? `local-${u.port}` : "local-mcp";
    }
    return sanitizeServerName(base);
  } catch {
    return "custom-mcp";
  }
}

function inferNameFromCommand(command: string, args: string[]): string {
  const runnerSet = new Set(["npx", "uvx", "pnpx", "bunx", "node", "python", "python3", "deno", "uv", "docker", "cmd", "powershell"]);
  const baseCmd = command.replace(/^.*[\\/]/, "").replace(/\.(exe|cmd|bat|ps1)$/i, "").toLowerCase();
  if (!runnerSet.has(baseCmd) && baseCmd) {
    return sanitizeServerName(baseCmd);
  }
  for (const arg of args) {
    if (!arg || arg.startsWith("-")) continue;
    if (arg === "run" || arg === "exec" || arg === "dlx") continue;
    const cleaned = arg.replace(/^.*[\\/]/, "").replace(/\.(js|mjs|cjs|ts|py)$/i, "");
    if (cleaned) return sanitizeServerName(cleaned);
  }
  return sanitizeServerName(baseCmd || "custom-mcp");
}

export function splitShellArgs(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === "\\")) {
        current += input[i + 1];
        i++;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function normalizeStringRecord(val: unknown): Record<string, string> | undefined {
  if (!val || typeof val !== "object" || Array.isArray(val)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (k.trim() && v !== undefined && v !== null) {
      out[k.trim()] = String(v);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function isDirectExecutablePath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  // Windows or POSIX path pointing directly to an executable binary (e.g. C:\Users\...\kimi-cu.exe)
  if (/\.(?:exe|cmd|bat|ps1|com|appimage|bin|sh)$/i.test(trimmed) && !/\s-+[a-z0-9]/i.test(trimmed)) {
    return true;
  }
  return false;
}

function parseServerObject(obj: Record<string, unknown>, fallbackName?: string): CreateGlobalMcpInput | null {
  const rawUrl =
    typeof obj.url === "string"
      ? obj.url.trim()
      : typeof obj.serverUrl === "string"
        ? obj.serverUrl.trim()
        : typeof obj.httpUrl === "string"
          ? obj.httpUrl.trim()
          : "";

  const rawCommand = typeof obj.command === "string" ? obj.command.trim() : "";
  const rawArgs = Array.isArray(obj.args) ? obj.args.map((a) => String(a)) : [];
  const env = normalizeStringRecord(obj.env);
  const headers = normalizeStringRecord(obj.headers ?? obj.httpHeaders ?? obj.http_headers);
  const description = typeof obj.description === "string" ? obj.description.trim() : "";
  const explicitName = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : fallbackName?.trim();

  if (rawUrl) {
    return {
      name: explicitName || inferNameFromUrl(rawUrl),
      transport: "http",
      url: rawUrl,
      ...(headers ? { headers } : {}),
      description,
      enabled: obj.enabled === false ? false : true,
    };
  }

  if (rawCommand) {
    let command = rawCommand;
    let args = rawArgs;
    if (args.length === 0 && /\s/.test(rawCommand) && !isDirectExecutablePath(rawCommand)) {
      const parts = splitShellArgs(rawCommand);
      if (parts.length > 0) {
        command = parts[0];
        args = parts.slice(1);
      }
    }
    return {
      name: explicitName || inferNameFromCommand(command, args),
      transport: "stdio",
      command,
      ...(args.length > 0 ? { args } : {}),
      ...(env ? { env } : {}),
      description,
      enabled: obj.enabled === false ? false : true,
    };
  }

  return null;
}

function extractServersFromObject(parsed: unknown): CreateGlobalMcpInput[] {
  if (!parsed || typeof parsed !== "object") return [];

  if (Array.isArray(parsed)) {
    const out: CreateGlobalMcpInput[] = [];
    for (const item of parsed) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const srv = parseServerObject(item as Record<string, unknown>);
        if (srv) out.push(srv);
      }
    }
    return out;
  }

  const record = parsed as Record<string, unknown>;

  // String shorthand inside object payload, e.g. { config: "{ \"mcpServers\": ... }" } or { raw: "npx ..." }
  for (const key of ["config", "raw", "json"] as const) {
    if (typeof record[key] === "string" && record[key].trim()) {
      const res = parseMcpServerInput(record[key]);
      if (res.ok && res.servers.length > 0) return res.servers;
    }
  }

  // { servers: [...] } array form
  if (Array.isArray(record.servers)) {
    const arr = extractServersFromObject(record.servers);
    if (arr.length > 0) return arr;
  }

  // Direct single server object
  const direct = parseServerObject(record);
  if (direct) return [direct];

  // { mcpServers: { ... } } or { servers: { ... } } or unwrapped { "kimi-cu": { ... } }
  const container =
    (record.mcpServers && typeof record.mcpServers === "object" && !Array.isArray(record.mcpServers)
      ? (record.mcpServers as Record<string, unknown>)
      : null) ??
    (record.servers && typeof record.servers === "object" && !Array.isArray(record.servers)
      ? (record.servers as Record<string, unknown>)
      : null) ??
    record;

  const out: CreateGlobalMcpInput[] = [];
  for (const [key, value] of Object.entries(container)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const srv = parseServerObject(value as Record<string, unknown>, key);
    if (srv) out.push(srv);
  }
  return out;
}

/**
 * 将 Offer Card / 工具调用 / JSON 对象中的任意 MCP 配置格式标准化为 CreateGlobalMcpInput[]。
 * 兼容：单条对象（含 type/transport）、{ mcpServers: { ... } }、{ servers: [...] }、以及原始字符串配置。
 */
export function normalizeMcpServerPayload(payload: unknown): CreateGlobalMcpInput[] {
  let rawServers: CreateGlobalMcpInput[] = [];
  if (typeof payload === "string") {
    const parsed = parseMcpServerInput(payload);
    if (!parsed.ok) {
      throw new Error(parsed.error || "无法解析 MCP 服务器配置");
    }
    rawServers = parsed.servers;
  } else {
    rawServers = extractServersFromObject(payload);
  }

  if (rawServers.length === 0) {
    throw new Error("未识别到有效的 MCP 服务器配置（需包含 command 或 url，支持 mcpServers 包装结构）");
  }

  const deduped = new Map<string, CreateGlobalMcpInput>();
  for (const srv of rawServers) {
    const validated = CreateGlobalMcpInputSchema.parse(srv);
    const trimmedName = validated.name.trim();
    if (trimmedName === "haoagent-hub") {
      throw new Error("名称 haoagent-hub 为内置协作服务保留，请更换其他名称");
    }
    if (validated.transport === "http" && !validated.url?.trim()) {
      throw new Error(`MCP 服务器「${trimmedName}」缺少 url`);
    }
    if (validated.transport === "stdio" && !validated.command?.trim()) {
      throw new Error(`MCP 服务器「${trimmedName}」缺少启动命令 command`);
    }
    deduped.set(trimmedName.toLowerCase(), {
      ...validated,
      name: trimmedName,
    });
  }

  return Array.from(deduped.values());
}

function tryParseJsonConfig(raw: string): CreateGlobalMcpInput[] | null {
  let cleaned = raw.trim();
  if (cleaned.startsWith("```") && cleaned.endsWith("```") && cleaned.length >= 6) {
    let inner = cleaned.slice(3, -3);
    const lower = inner.toLowerCase();
    if (lower.startsWith("jsonc")) {
      inner = inner.slice(5);
    } else if (lower.startsWith("json")) {
      inner = inner.slice(4);
    }
    cleaned = inner.trim();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    // Support pasting a single JSON entry snippet like `"github": { "command": "npx", ... }`
    if (/^["'][^"']+["']\s*:\s*\{/.test(cleaned)) {
      try {
        parsed = JSON.parse(`{${cleaned.replace(/,\s*$/, "")}}`);
      } catch {
        return null;
      }
    } else {
      return null;
    }
  }

  if (!parsed || typeof parsed !== "object") return null;

  if (Array.isArray(parsed)) {
    const out: CreateGlobalMcpInput[] = [];
    for (const item of parsed) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const srv = parseServerObject(item as Record<string, unknown>);
        if (srv) out.push(srv);
      }
    }
    return out.length > 0 ? out : null;
  }

  const record = parsed as Record<string, unknown>;

  // Direct single server object
  const direct = parseServerObject(record);
  if (direct) return [direct];

  // { mcpServers: { ... } } or { servers: { ... } }
  const container =
    (record.mcpServers && typeof record.mcpServers === "object" && !Array.isArray(record.mcpServers)
      ? (record.mcpServers as Record<string, unknown>)
      : null) ??
    (record.servers && typeof record.servers === "object" && !Array.isArray(record.servers)
      ? (record.servers as Record<string, unknown>)
      : null) ??
    record;

  const out: CreateGlobalMcpInput[] = [];
  for (const [key, value] of Object.entries(container)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const srv = parseServerObject(value as Record<string, unknown>, key);
    if (srv) out.push(srv);
  }
  return out.length > 0 ? out : null;
}

/**
 * 智能解析用户粘贴的自定义 MCP 服务器配置：
 * 1) HTTP/HTTPS URL（如 https://mcp.context7.com/mcp）
 * 2) 启动命令（如 npx -y @modelcontextprotocol/server-filesystem D:\Desktop 或 claude mcp add ...）
 * 3) JSON 配置（mcpServers / 单条服务器对象 / 键值对片段）
 */
export function parseMcpServerInput(raw: string): ParsedMcpResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, servers: [] };
  }

  // 1. JSON configuration
  if (
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    trimmed.startsWith("```") ||
    /^["'][^"']+["']\s*:\s*\{/.test(trimmed)
  ) {
    const jsonServers = tryParseJsonConfig(trimmed);
    if (jsonServers && jsonServers.length > 0) {
      return { ok: true, kind: "json", servers: jsonServers };
    }
    return {
      ok: false,
      servers: [],
      error: "JSON 配置格式无法识别，请检查是否包含 url 或 command 字段",
    };
  }

  // 2. Direct HTTP/HTTPS URL
  if (/^https?:\/\/\S+$/i.test(trimmed)) {
    try {
      new URL(trimmed);
      return {
        ok: true,
        kind: "url",
        servers: [
          {
            name: inferNameFromUrl(trimmed),
            transport: "http",
            url: trimmed,
            description: "",
            enabled: true,
          },
        ],
      };
    } catch {
      return { ok: false, servers: [], error: "URL 格式不正确" };
    }
  }

  // 3. Command line (including optional `claude mcp add` / `codex mcp add` / `ENV=VAL` prefix)
  const tokens = splitShellArgs(trimmed);
  if (tokens.length === 0) {
    return { ok: false, servers: [] };
  }

  // Handle `claude mcp add <name> ...` or `codex mcp add <name> ...`
  if (
    tokens.length >= 4 &&
    (tokens[0].toLowerCase() === "claude" || tokens[0].toLowerCase() === "codex") &&
    tokens[1].toLowerCase() === "mcp" &&
    tokens[2].toLowerCase() === "add"
  ) {
    const env: Record<string, string> = {};
    const headers: Record<string, string> = {};
    let idx = 3;
    let explicitTransport: "http" | "stdio" | null = null;
    const positional: string[] = [];

    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (tok === "--") {
        idx++;
        break;
      }
      if ((tok === "-t" || tok === "--transport") && idx + 1 < tokens.length) {
        const val = tokens[idx + 1].toLowerCase();
        explicitTransport = val === "stdio" ? "stdio" : "http";
        idx += 2;
        continue;
      }
      if ((tok === "-e" || tok === "--env") && idx + 1 < tokens.length) {
        const pair = tokens[idx + 1];
        const eq = pair.indexOf("=");
        if (eq > 0) env[pair.slice(0, eq)] = pair.slice(eq + 1);
        idx += 2;
        continue;
      }
      if ((tok === "-H" || tok === "--header") && idx + 1 < tokens.length) {
        const pair = tokens[idx + 1];
        const col = pair.indexOf(":");
        if (col > 0) headers[pair.slice(0, col).trim()] = pair.slice(col + 1).trim();
        idx += 2;
        continue;
      }
      if ((tok === "-s" || tok === "--scope") && idx + 1 < tokens.length) {
        idx += 2;
        continue;
      }
      positional.push(tok);
      idx++;
    }

    const afterDashDash = tokens.slice(idx);
    const name = positional[0] || "custom-mcp";
    const rest = [...positional.slice(1), ...afterDashDash];

    if (rest.length > 0 && (/^https?:\/\//i.test(rest[0]) || explicitTransport === "http")) {
      return {
        ok: true,
        kind: "command",
        servers: [
          {
            name: sanitizeServerName(name),
            transport: "http",
            url: rest[0],
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
            description: "",
            enabled: true,
          },
        ],
      };
    }
    if (rest.length > 0) {
      return {
        ok: true,
        kind: "command",
        servers: [
          {
            name: sanitizeServerName(name),
            transport: "stdio",
            command: rest[0],
            ...(rest.length > 1 ? { args: rest.slice(1) } : {}),
            ...(Object.keys(env).length > 0 ? { env } : {}),
            description: "",
            enabled: true,
          },
        ],
      };
    }
  }

  // Handle leading KEY=VALUE env vars
  const env: Record<string, string> = {};
  let cmdIndex = 0;
  while (cmdIndex < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[cmdIndex])) {
    const eq = tokens[cmdIndex].indexOf("=");
    env[tokens[cmdIndex].slice(0, eq)] = tokens[cmdIndex].slice(eq + 1);
    cmdIndex++;
  }

  if (cmdIndex >= tokens.length) {
    return { ok: false, servers: [], error: "请输入有效的启动命令或服务器 URL" };
  }

  const command = tokens[cmdIndex];
  const args = tokens.slice(cmdIndex + 1);
  return {
    ok: true,
    kind: "command",
    servers: [
      {
        name: inferNameFromCommand(command, args),
        transport: "stdio",
        command,
        ...(args.length > 0 ? { args } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
        description: "",
        enabled: true,
      },
    ],
  };
}
