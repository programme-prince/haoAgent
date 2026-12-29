export type TerminalShell = "powershell" | "cmd" | "wsl" | "git-bash" | "shell" | "ssh";
export type TerminalAgentId = "codex" | "claude" | "opencode" | "pi" | "dsh" | "antigravity";
export type TerminalAgentSessionMode = "new" | "resume";

export function validAgentSessionId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 4 &&
    value.length <= 128 &&
    !value.startsWith("-") &&
    /^[A-Za-z0-9._:-]+$/.test(value)
  );
}

/** Pi stores sessions as <timestamp>_<uuid>.jsonl. Never pass an arbitrary
 * file name from a legacy runtime record to an interactive CLI. */
export function piSessionId(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  if (!/[\\/]/.test(value) && !/\.jsonl$/i.test(value)) {
    return validAgentSessionId(value) ? value : undefined;
  }
  const file = value.split(/[\\/]/).pop()!;
  return /(?:^|_)([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.jsonl$/i.exec(file)?.[1];
}

export type TerminalActivityState =
  | "starting"
  | "running"
  | "waiting_input"
  | "completed"
  | "error"
  | "unknown";

export type TerminalStatusSource = "structured" | "heuristic" | "unknown";

export interface TerminalActivitySnapshot {
  state: TerminalActivityState;
  source: TerminalStatusSource;
  reason: string;
  unread: boolean;
  updatedAt: number;
  oscTitle?: string;
}

/**
 * - `ready`: found and `--version` answered.
 * - `broken`: found on disk but not runnable (incomplete install, corrupt shim).
 * - `missing`: not on PATH at all.
 * `available` stays `true` only for `ready`, so existing launch gates hold.
 */
export type TerminalAgentStatus = "ready" | "broken" | "missing";

export interface TerminalAgentInfo {
  id: TerminalAgentId;
  displayName: string;
  runtimeType: "codex-app" | "claude-sdk" | "opencode" | "pi" | "dsh" | "antigravity";
  available: boolean;
  status?: TerminalAgentStatus;
  binaryPath?: string;
  version?: string;
  installCommand: string;
  loginCommand: string;
  hint?: string;
  docsUrl?: string;
}

export interface TerminalAgentLaunch {
  agent: TerminalAgentId;
  mode: TerminalAgentSessionMode;
  /** Validated native CLI thread/session ID; only used when mode === "resume". */
  resumeSessionId?: string;
  /** Optional executable override from Daemon runtimeBinaryOverrides. */
  binaryOverride?: string;
}

export type TerminalStart = {
  channelId?: string;
  hostId?: string;
  wslDistro?: string;
  id: string;
  cwd: string;
  shell: TerminalShell;
  cols: number;
  rows: number;
  projectCommand?: string;
  agentLaunch?: TerminalAgentLaunch;
  persist?: boolean;
  leaseId?: string;
};
export type TerminalAction =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number }
  | { type: "ack" }
  | { type: "stop" };
export type TerminalEvent =
  | { type: "ready"; pid: number }
  | { type: "output"; data: string }
  | { type: "exit"; code: number; error?: string };

export type TerminalPermission = "read" | "write" | "execute";

export interface TerminalPermissionSet {
  read: boolean;
  write: boolean;
  execute: boolean;
}

export type TerminalControlOwner = "user" | "agent" | "human_takeover";

export interface TerminalDescriptor {
  id: string;
  hostId?: string;
  wslDistro?: string;
  channelId: string;
  cwd: string;
  title: string;
  shell: TerminalShell;
  isAgentCli: boolean;
  agentId?: TerminalAgentId;
  pid?: number;
  alive: boolean;
  controlOwner?: TerminalControlOwner;
}

export interface TerminalGrantRecord {
  id: string;
  hostId?: string;
  terminalId: string;
  botId: string;
  channelId: string;
  workspaceRoot: string;
  permissions: TerminalPermissionSet;
  grantedBy: "user" | "approval";
  grantedAt: string;
  updatedAt: string;
}

export type TerminalAccessDecision =
  | "allowed"
  | "denied"
  | "blocked_cross_scope"
  | "blocked_takeover"
  | "approval_denied";

export interface TerminalAccessAuditEntry {
  id: string;
  terminalId: string;
  botId: string;
  channelId: string;
  permission: TerminalPermission;
  decision: TerminalAccessDecision;
  reason: string;
  preview?: string;
  at: string;
}

export interface TerminalBotOperationRequest {
  opId: string;
  hostId?: string;
  terminalId: string;
  botId: string;
  channelId: string;
  permission: TerminalPermission;
  data?: string;
  maxLines?: number;
  requestedAt: string;
}

export interface TerminalBotOperationResult {
  ok: boolean;
  output?: string;
  error?: string;
}

export type TerminalRecoveryKind = "live" | "reattached" | "readonly_history";

export interface TerminalDaemonSessionInfo {
  id: string;
  cwd: string;
  shell: TerminalShell;
  cols: number;
  rows: number;
  pid?: number;
  status: "running" | "exited";
  exitCode?: number;
  error?: string;
  bufferTruncated: boolean;
  updatedAt: number;
  exitedAt?: number;
  agentLaunch?: TerminalAgentLaunch;
}

export interface TerminalAttachResult {
  found: boolean;
  status?: "running" | "exited";
  pid?: number;
  exitCode?: number;
  error?: string;
  snapshot?: string;
  truncated?: boolean;
}

export interface TerminalSessionListResult {
  persistent: boolean;
  sessions: TerminalDaemonSessionInfo[];
}

export interface TerminalSystemInfo {
  platform: string;
  isAdmin?: boolean;
  pwshPath?: string | null;
  ptyMax?: number | null;
  availableUnixShells?: string[];
}

export interface DesktopTerminal {
  windows: boolean;
  /** Restricted to the main desktop document. No SSH key bytes cross this bridge. */
  sshControl?(): Promise<string | null>;
  chooseIdentityFile?(): Promise<string | null>;
  shells(): Promise<TerminalShell[]>;
  agents(overrides?: Partial<Record<TerminalAgentId, string>>): Promise<TerminalAgentInfo[]>;
  listSessions(): Promise<TerminalSessionListResult>;
  attach(id: string, cols: number, rows: number, channelId?: string): Promise<TerminalAttachResult>;
  clearHistory(id?: string): Promise<void>;
  filePath(file: unknown): string;
  /** Persists a pasted clipboard image (as a data URL) and returns its absolute path. */
  saveClipboardImage(dataUrl: string): Promise<string>;
  home(): Promise<string>;
  shortcutFree(key: string): Promise<boolean>;
  resolveWslAutomountRoot?(distro: string): Promise<string | null>;
  getSystemInfo?(): Promise<TerminalSystemInfo>;
  setRuntimeConfig?(config: {
    maxTerminals?: number;
    powershellVersion?: "auto" | "windows-powershell" | "pwsh";
    workspaceShellHistory?: boolean;
  }): Promise<void>;
  stopSession?(id: string): Promise<void>;
  stopAllSessions?(): Promise<void>;
  restartDaemon?(): Promise<{ ok: boolean; pid?: number }>;
  relaunchAsAdmin?(): Promise<{ ok: boolean; error?: string }>;
  start(options: TerminalStart): Promise<void>;
  send(id: string, action: TerminalAction): void;
  listen(callback: (id: string, event: TerminalEvent) => void): () => void;
}
