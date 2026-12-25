export type BoardColumn = "todo" | "doing" | "review" | "done";

export interface BoardAttachment {
  id: string;
  name: string;
  path: string;
  mimeType?: string;
  size?: number;
  createdAt: string;
}

export interface BoardCardEvent {
  at: string;
  type: "created" | "moved" | "started" | "needs_you" | "review" | "error" | "updated";
  detail?: string;
}

export interface BoardRecord {
  id: string;
  name: string;
  projectId?: string;
  workspaceRoot?: string;
  defaultBotId?: string;
  runtimeType?: string;
  model?: string;
  useWorktree: boolean;
  /** Maximum concurrent cards in `doing` driven by Auto-Run (0 disables auto-run). */
  parallel: number;
  /** When true, syncs deterministic shareable metadata to `<workspaceRoot>/.haoagent/boards.json`. */
  storeInProject: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface BoardCardRecord {
  id: string;
  boardId: string;
  title: string;
  body: string;
  column: BoardColumn;
  order: number;
  channelId?: string;
  worktreePath?: string;
  branch?: string;
  needsYou: boolean;
  lastReply: string;
  error: string;
  attachments: BoardAttachment[];
  githubIssueUrl?: string;
  sourceWorkItemId?: string;
  history: BoardCardEvent[];
  createdAt: string;
  updatedAt: string;
}

/**
 * Safe subset persisted inside `<project>/.haoagent/boards.json` for Git sharing.
 * Excludes machine-local fields (`workspaceRoot`, `parallel`, `channelId`, `worktreePath`, `attachments`).
 */
export interface SharedBoardSnapshot {
  version: 1;
  boards: Array<{
    id: string;
    name: string;
    defaultBotId?: string;
    useWorktree: boolean;
    cards: Array<{
      id: string;
      title: string;
      body: string;
      column: BoardColumn;
      order: number;
      githubIssueUrl?: string;
    }>;
  }>;
}

export interface CreateBoardInput {
  name: string;
  projectId?: string;
  workspaceRoot?: string;
  defaultBotId?: string;
  runtimeType?: string;
  model?: string;
  useWorktree?: boolean;
  parallel?: number;
  storeInProject?: boolean;
}

export interface UpdateBoardInput {
  name?: string;
  defaultBotId?: string;
  runtimeType?: string;
  model?: string;
  useWorktree?: boolean;
  parallel?: number;
  storeInProject?: boolean;
}

export interface CreateBoardCardInput {
  title: string;
  body?: string;
  column?: BoardColumn;
  order?: number;
  attachments?: BoardAttachment[];
  githubIssueUrl?: string;
  sourceWorkItemId?: string;
}

export interface UpdateBoardCardInput {
  title?: string;
  body?: string;
  column?: BoardColumn;
  order?: number;
  githubIssueUrl?: string;
}
