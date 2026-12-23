import type {
  TerminalDaemonSessionInfo,
  TerminalRecoveryKind,
  TerminalShell,
} from "@haoagent/shared";
import type { Layout } from "./terminal-layout.js";
import type { TerminalPaneAgent } from "./use-terminals.js";
import { tr } from "./i18n/tr.js";

export const RECOVERY_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_LOCAL_HISTORY_CHARS = 32 * 1024;

const SENSITIVE_PATTERNS: Array<{ regex: RegExp; replacement: string }> = [
  { regex: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, replacement: "[REDACTED_API_KEY]" },
  { regex: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}\b/g, replacement: "[REDACTED_GH_TOKEN]" },
  { regex: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "[REDACTED_AWS_KEY]" },
  { regex: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, replacement: "$1[REDACTED_TOKEN]" },
  {
    regex: /\b([A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|API_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY)[A-Z0-9_]*\s*[:=]\s*)(?:"[^"\r\n]{4,}"|'[^'\r\n]{4,}'|[^\s"'`;&|]{4,})/gi,
    replacement: "$1[REDACTED]",
  },
  {
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY_BLOCK]",
  },
];

export function redactTerminalSnapshot(raw: string): string {
  if (!raw) return "";
  let out = raw;
  for (const { regex, replacement } of SENSITIVE_PATTERNS) {
    out = out.replace(regex, replacement);
  }
  return out;
}

export function boundTerminalSnapshot(raw: string, maxChars = MAX_LOCAL_HISTORY_CHARS): {
  text: string;
  truncated: boolean;
} {
  const redacted = redactTerminalSnapshot(raw);
  if (redacted.length <= maxChars) return { text: redacted, truncated: false };
  return { text: redacted.slice(-maxChars), truncated: true };
}

export interface PersistedPaneRecord {
  id: string;
  channelId: string;
  cwd: string;
  shell: TerminalShell;
  title: string;
  agent?: TerminalPaneAgent;
  code?: number;
  error?: string;
  historySnapshot?: string;
  historyTruncated?: boolean;
  savedAt: number;
}

export interface PersistedGroupRecord {
  id: string;
  root: string;
  channelId: string;
  cwd: string;
  layout: Layout;
  focus: string;
  panes: PersistedPaneRecord[];
}

export interface PersistedTerminalState {
  version: 1;
  savedAt: number;
  groups: PersistedGroupRecord[];
  selected: Record<string, string>;
  expanded: string;
  dockHeight?: number;
}

function storageKey(floating: boolean): string {
  return `haoagent:terminal:recovery:v1:${floating ? "floating" : "workspace"}`;
}

export function loadPersistedTerminalState(
  floating: boolean,
  now = Date.now(),
  ttlMs = RECOVERY_TTL_MS
): PersistedTerminalState | null {
  try {
    const raw = localStorage.getItem(storageKey(floating));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedTerminalState;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.groups)) return null;
    if (!Number.isFinite(parsed.savedAt) || now - parsed.savedAt > ttlMs) {
      localStorage.removeItem(storageKey(floating));
      return null;
    }
    const seen = new Set<string>();
    const freshGroups = parsed.groups.flatMap(g => {
      const panes = (g.panes ?? []).filter(p => {
        if (!p.id || seen.has(p.id) || !Number.isFinite(p.savedAt) || now - p.savedAt > ttlMs) return false;
        seen.add(p.id);
        return true;
      });
      if (!panes.length) return [];
      const remaining = new Set(panes.map(p => p.id));
      const prune = (node: Layout): Layout | null => {
        if (typeof node === "string") return remaining.delete(node) ? node : null;
        const first = prune(node.first), second = prune(node.second);
        return first && second ? { ...node, first, second } : first ?? second;
      };
      const layout = prune(g.layout) ?? panes[0].id;
      return [{ ...g, panes, layout }];
    });
    if (freshGroups.length === 0) return null;
    return {
      ...parsed,
      groups: freshGroups,
    };
  } catch {
    return null;
  }
}

export function savePersistedTerminalState(floating: boolean, state: PersistedTerminalState): void {
  try {
    if (state.groups.length === 0) {
      localStorage.removeItem(storageKey(floating));
      return;
    }
    localStorage.setItem(storageKey(floating), JSON.stringify(state));
  } catch {
    // ignore storage quota errors
  }
}

export function clearPersistedTerminalState(floating?: boolean): void {
  try {
    if (floating === undefined) {
      localStorage.removeItem(storageKey(false));
      localStorage.removeItem(storageKey(true));
    } else {
      localStorage.removeItem(storageKey(floating));
    }
  } catch {
    // ignore
  }
}

export interface ReconciledPaneRecovery {
  pane: PersistedPaneRecord;
  recoveryKind: TerminalRecoveryKind;
  daemonSession?: TerminalDaemonSessionInfo;
}

/**
 * Classifies each persisted pane honestly against live/exited PTY daemon sessions:
 * - Running in daemon -> "reattached" (will reattach to same live OS process!)
 * - Exited in daemon or missing from daemon -> "readonly_history" (NEVER auto-replays or fakes live!)
 */
export function reconcilePaneRecovery(
  pane: PersistedPaneRecord,
  daemonById: Map<string, TerminalDaemonSessionInfo>
): ReconciledPaneRecovery {
  const daemonSession = daemonById.get(pane.id);
  if (daemonSession && daemonSession.status === "running") {
    return { pane, recoveryKind: "reattached", daemonSession };
  }
  return {
    pane: {
      ...pane,
      code: daemonSession?.exitCode ?? pane.code,
      error:
        daemonSession?.error ??
        pane.error ??
        tr("terminal:terminalLib.exitReadonlyHistory"),
      historyTruncated: daemonSession?.bufferTruncated || pane.historyTruncated,
    },
    recoveryKind: "readonly_history",
    daemonSession,
  };
}
