import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { McpServerConfig } from "@haoagent/shared";

const VALID_SERVER_NAME_RE = /^[A-Za-z0-9_-]+$/;
const ENV_PLACEHOLDER_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;

export interface PiMcpServerSpec {
  name: string;
  config: Record<string, unknown>;
}

export interface BuiltPiMcpExtension {
  servers: PiMcpServerSpec[];
  /** Secret values kept out of the extension file and injected via subprocess env. */
  env: Record<string, string>;
  /** Standalone ESM extension source compatible with Pi's jiti extension loader. */
  extensionSource: string;
}

export interface TempPiMcpExtension {
  dir: string;
  filePath: string;
  cleanup: () => void;
}

/**
 * Sanitizes an MCP server name to satisfy Pi's `^[A-Za-z0-9_-]+$` constraint.
 * Returns null if the sanitized name would be empty.
 */
export function sanitizePiMcpServerName(rawName: string): string | null {
  const trimmed = rawName.trim();
  if (!trimmed) return null;
  if (VALID_SERVER_NAME_RE.test(trimmed)) return trimmed;
  // Linear-time replacement: `/[^A-Za-z0-9_-]+/g` + `/^_+|_+$/g` suffer
  // polynomial backtracking on long runs of `_` (CodeQL js/polynomial-redos).
  const chars: string[] = [];
  let pending = false;
  for (const ch of trimmed) {
    if (/[A-Za-z0-9_-]/.test(ch)) {
      chars.push(ch);
      pending = false;
    } else {
      if (chars.length > 0 && !pending) chars.push("_");
      pending = true;
    }
  }
  // Strip leading/trailing underscores (runs of invalid chars collapse to at
  // most one `_` on each side, matching the old `/^_+|_+$/g` strip).
  let start = 0;
  let end = chars.length;
  while (start < end && chars[start] === "_") start++;
  while (end > start && chars[end - 1] === "_") end--;
  const cleaned = chars.slice(start, end).join("");
  return cleaned || null;
}

function namespaceKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "_");
}

function isHttpUrl(raw: string | undefined): boolean {
  if (!raw?.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export interface BuildPiMcpExtensionOptions {
  /** Existing env keys in the target process that generated secret var names must not overwrite. */
  reservedEnvKeys?: ReadonlySet<string>;
}

/**
 * Converts haoAgent's `McpServerConfig[]` into a Pi session extension calling
 * `pi.registerMcpServer(name, config)`.
 *
 * Security invariant: credential values (Bearer tokens, HTTP headers, stdio env vars)
 * are NEVER written literally into the extension file. They are placed into `env` and
 * referenced in the extension via Pi's native `${VAR_NAME}` interpolation.
 */
export function buildPiMcpExtension(
  mcpServers: readonly McpServerConfig[],
  options: BuildPiMcpExtensionOptions = {}
): BuiltPiMcpExtension | null {
  if (!mcpServers || mcpServers.length === 0) return null;

  const env: Record<string, string> = {};
  const servers: PiMcpServerSpec[] = [];
  const usedNamespaces = new Set<string>();
  const reserved = new Set<string>();
  if (options.reservedEnvKeys) {
    for (const k of options.reservedEnvKeys) reserved.add(k);
  }
  let secretSeq = 0;

  const nextSecretKey = (): string => {
    let key: string;
    do {
      key = `HAOAGENT_PI_MCP_SECRET_${++secretSeq}`;
    } while (reserved.has(key) || key in env);
    reserved.add(key);
    return key;
  };

  const stashSecret = (value: string, preferredKey?: string): string => {
    const trimmed = value.trim();
    if (ENV_PLACEHOLDER_RE.test(trimmed)) return trimmed;
    const key =
      preferredKey && /^[A-Za-z_][A-Za-z0-9_]*$/.test(preferredKey) && !(preferredKey in env)
        ? preferredKey
        : nextSecretKey();
    env[key] = value;
    reserved.add(key);
    return `\${${key}}`;
  };

  for (const srv of mcpServers) {
    const safeName = sanitizePiMcpServerName(srv.name);
    if (!safeName) continue;
    const ns = namespaceKey(safeName);
    if (usedNamespaces.has(ns)) continue;

    if (srv.transport === "http") {
      if (!isHttpUrl(srv.url)) continue;
      const headers: Record<string, string> = {};
      if (srv.headers) {
        for (const [headerKey, headerVal] of Object.entries(srv.headers)) {
          if (typeof headerVal !== "string" || !headerVal) continue;
          if (safeName === "haoagent-hub" && /^authorization$/i.test(headerKey)) {
            const bearer = headerVal.match(/^Bearer\s+(.+)$/i)?.[1];
            if (bearer) {
              headers[headerKey] = `Bearer ${stashSecret(bearer, "HAOAGENT_HUB_TOKEN")}`;
              continue;
            }
          }
          headers[headerKey] = stashSecret(headerVal);
        }
      }
      const config: Record<string, unknown> = {
        type: "http",
        url: srv.url!.trim(),
        exposure: "direct",
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      };
      usedNamespaces.add(ns);
      servers.push({ name: safeName, config });
    } else if (srv.transport === "stdio") {
      const command = srv.command?.trim();
      if (!command) continue;
      const srvEnv: Record<string, string> = {};
      if (srv.env) {
        for (const [envKey, envVal] of Object.entries(srv.env)) {
          if (typeof envVal !== "string") continue;
          // Empty strings are not secrets; Pi treats empty env vars as unset and throws during ${VAR} resolution.
          srvEnv[envKey] = envVal === "" ? "" : stashSecret(envVal);
        }
      }
      const config: Record<string, unknown> = {
        type: "stdio",
        command,
        exposure: "direct",
        ...(srv.args && srv.args.length > 0 ? { args: [...srv.args] } : {}),
        ...(Object.keys(srvEnv).length > 0 ? { env: srvEnv } : {}),
      };
      usedNamespaces.add(ns);
      servers.push({ name: safeName, config });
    }
  }

  if (servers.length === 0) return null;

  const lines = [
    "// Auto-generated ephemeral Pi MCP bridge extension (contains no literal secrets).",
    "export default function registerHaoAgentMcpServers(pi) {",
    ...servers.map(
      (s) => `  pi.registerMcpServer(${JSON.stringify(s.name)}, ${JSON.stringify(s.config)});`
    ),
    "}",
    "",
  ];

  return {
    servers,
    env,
    extensionSource: lines.join("\n"),
  };
}

/**
 * Writes the generated ephemeral extension to a private temp directory (`0700`/`0600`).
 * Always invoke `cleanup()` once the Pi subprocess has exited.
 */
export function writeTempPiMcpExtension(extensionSource: string): TempPiMcpExtension {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-pi-mcp-"));
  const filePath = path.join(dir, "haoagent-mcp.mjs");
  try {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // chmod is a no-op / best-effort on Windows
    }
    fs.writeFileSync(filePath, extensionSource, { encoding: "utf8", mode: 0o600 });
  } catch (err) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup on write failure
    }
    throw err;
  }
  let cleaned = false;
  return {
    dir,
    filePath,
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    },
  };
}

function chooseHeredocMarker(content: string): string {
  for (let attempt = 0; attempt < 8; attempt++) {
    const marker = `HAOAGENT_PI_MCP_${crypto.randomBytes(6).toString("hex").toUpperCase()}`;
    if (!content.includes(marker)) return marker;
  }
  return `HAOAGENT_PI_MCP_${Date.now()}`;
}

/**
 * Wraps a remote POSIX invocation (SSH or WSL) so the ephemeral Pi MCP extension is
 * materialized inside the remote host's own temp directory and removed on exit.
 * Secrets stay strictly in `spec.env`.
 */
export function buildRemotePiMcpWrapper(
  binary: string,
  args: readonly string[],
  extensionSource: string
): { command: string; args: string[] } {
  const marker = chooseHeredocMarker(extensionSource);
  const body = extensionSource.endsWith("\n") ? extensionSource : `${extensionSource}\n`;
  const script = [
    "set -e",
    'dir=$(mktemp -d "${TMPDIR:-/tmp}/hao-pi-mcp-XXXXXX")',
    'chmod 700 "$dir" 2>/dev/null || true',
    "cleanup() { rm -rf \"$dir\"; }",
    "trap cleanup EXIT HUP INT TERM",
    `cat > "$dir/haoagent-mcp.mjs" <<'${marker}'`,
    `${body}${marker}`,
    'chmod 600 "$dir/haoagent-mcp.mjs" 2>/dev/null || true',
    'bin="$1"; shift',
    'set +e',
    '"$bin" -e "$dir/haoagent-mcp.mjs" "$@"',
    'rc=$?',
    'exit "$rc"',
  ].join("\n");

  return {
    command: "sh",
    args: ["-c", script, "haoagent-pi-mcp", binary, ...args],
  };
}
