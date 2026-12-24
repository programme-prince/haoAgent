export const LOCAL_HISTORY_AGENTS = ["codex", "claude", "opencode", "pi", "dsh", "antigravity"] as const;
export type ExternalAgentName = typeof LOCAL_HISTORY_AGENTS[number];
export type AgentHistoryScope = "project" | "worktree" | "all";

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
  messageCount: number;
  totalTokens?: number;
  sourceState: "indexed" | "missing" | "unreadable";
  supportsNativeResume: boolean;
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
}

export interface AgentHistoryList {
  sessions: ExternalAgentSessionRecord[];
  nextCursor?: string;
  scan: AgentHistoryScan;
  remote: boolean;
}

export interface AgentHistoryTranscript {
  messages: Array<{ role: "user" | "assistant" | "tool"; content: string; createdAt?: string }>;
  nextBefore?: number;
  totalCount: number;
}
