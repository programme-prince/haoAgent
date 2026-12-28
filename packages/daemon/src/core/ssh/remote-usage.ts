import { parseClaudeContext, parseCodexContext } from "@haoagent/runtime";
import type { RuntimeType } from "@haoagent/shared";
import { MagpieUsageResolver } from "../magpie-usage.js";
import type { SshGateway } from "./ssh-gateway.js";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
type LogKind = "claude" | "codex" | "baseline" | "magpie";

// Only fixed, read-only commands. Never interpolate an unvalidated session ID
// or raw workspace path. Limit both remote I/O and what crosses the SSH link.
export async function readRemoteLog(
  ssh: Pick<SshGateway, "execCommand">, hostId: string, kind: LogKind, sessionId: string, cwd: string
): Promise<string | undefined> {
  if (kind === "magpie" ? !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId) : !uuid.test(sessionId)) return;
  const slug = cwd.replace(/[^a-z0-9]/gi, "-");
  let select: string;
  let filter: string;
  if (kind === "magpie") {
    select = 'file="${MAGPIE_CONFIG_DIR:-$HOME/.config/magpie}/usage.jsonl"';
    filter = `grep -F -e '"${sessionId}"'`;
  } else if (kind === "codex") {
    select = 'for file in "${CODEX_HOME:-$HOME/.codex}"/sessions/*/*/*/*-' +
      sessionId.toLowerCase() + '.jsonl; do [ ! -f "$file" ] || break; done';
    filter = `grep -E '"(session_meta|turn_context|compacted|context_compacted|token_count)"'`;
  } else {
    select = 'file="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/' + slug + '/' + sessionId + '.jsonl"';
    filter = kind === "baseline" ? `grep -F '"cost-state"' | tail -n 1`
      : `grep -E '"(compact_boundary|usage)"'`;
  }
  const script = [
    select, '[ -f "$file" ] && [ -r "$file" ] || exit 1',
    `LC_ALL=C tail -c 4194304 < "$file" | ${filter} | tail -c 786432`,
  ].join("\n");
  try {
    const result = await ssh.execCommand(hostId, "/", script, { timeoutMs: 3500, maxBuffer: 1024 * 1024 });
    if (!result.exitCode && !result.truncated && result.stdout) return result.stdout;
  } catch { /* Optional remote logs must never fail the turn or trigger a local read. */ }
}

export async function remoteContext(
  ssh: Pick<SshGateway, "execCommand">, hostId: string, runtime: RuntimeType, sessionId: string, cwd: string
) {
  if (runtime !== "claude-sdk" && runtime !== "codex-app") return null;
  const data = await readRemoteLog(ssh, hostId, runtime === "claude-sdk" ? "claude" : "codex", sessionId, cwd);
  if (!data) return null;
  const entries: unknown[] = [];
  for (const line of data.split("\n")) {
    if (!line) continue;
    try { entries.push(JSON.parse(line)); } catch { /* Partial record at a tail boundary. */ }
  }
  return runtime === "claude-sdk" ? parseClaudeContext(entries, sessionId) : parseCodexContext(entries, sessionId);
}

export async function remoteMagpie(
  ssh: Pick<SshGateway, "execCommand">, hostId: string, sessionId: string
) {
  const data = await readRemoteLog(ssh, hostId, "magpie", sessionId, "/");
  return data ? MagpieUsageResolver.fromSnapshot(data) : null;
}
