export const LOCAL_HISTORY_AGENTS = ["codex", "claude", "opencode", "pi", "dsh", "antigravity"] as const;
export type ExternalAgentName = typeof LOCAL_HISTORY_AGENTS[number];
export type AgentHistoryScope = "project" | "worktree" | "all";
export type AgentHistoryRemoteStatus = "available" | "host_offline" | "remote_offline" | "reader_unavailable" | "error";

export interface AgentHistoryLocation {
  projectId: string;
  scope?: AgentHistoryScope;
  worktreePath?: string;
}

export interface ExternalAgentSessionRecord {
  id: string;
  agent: ExternalAgentName;
  providerSessionId: string;
  title: string;
  firstPrompt?: string;
  lastMessagePreview?: string;
  cwd?: string;
  projectId?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  createdAt?: string;
  updatedAt: string;
  /** Omitted when discovery does not count the transcript messages. */
  messageCount?: number;
  totalTokens?: number;
  sourceState: "indexed" | "missing" | "unreadable";
  supportsNativeResume: boolean;
  /** False when the adapter only exposes session metadata. */
  transcriptAvailable?: boolean;
  /** Local desktop-only path to the backing session file/log. Omitted for remote sessions. */
  sourcePath?: string;
  sourceKind?: "local" | "acp" | "remote";
  remote?: boolean;
  linkedChannelId?: string;
  linkedChannelArchived?: boolean;
}

export interface AgentHistoryScan {
  status: "idle" | "scanning" | "finished" | "partial";
  filesSeen: number;
  sessionsSeen: number;
  errors: number;
  agentErrors?: Array<{ agent: ExternalAgentName; errors: number }>;
  finishedAt?: string;
  remoteOffline?: boolean;
  remoteStatus?: AgentHistoryRemoteStatus;
}

export interface AgentHistoryList {
  sessions: ExternalAgentSessionRecord[];
  nextCursor?: string;
  scan: AgentHistoryScan;
  remote: boolean;
  remoteStatus?: AgentHistoryRemoteStatus;
  hostId?: string;
  hostState?: string;
  hostError?: string;
  cachedAt?: string;
}

export interface AcpHistorySessionSummary {
  providerSessionId: string;
  title?: string;
  firstPrompt?: string;
  cwd?: string;
  createdAt?: string;
  updatedAt: string;
  messageCount?: number;
  totalTokens?: number;
  transcriptAvailable: boolean;
}

export interface AgentHistoryTranscript {
  messages: Array<{ role: "user" | "assistant" | "tool"; content: string; createdAt?: string }>;
  nextBefore?: number;
  totalCount: number;
}
