import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  BoardAttachment,
  BoardCardEvent,
  BoardCardRecord,
  BoardColumn,
  BoardRecord,
  CreateBoardCardInput,
  CreateBoardInput,
  SharedBoardSnapshot,
  UpdateBoardCardInput,
  UpdateBoardInput,
} from "@haoagent/shared";

interface BoardRow {
  id: string;
  name: string;
  project_id: string | null;
  workspace_root: string | null;
  default_bot_id: string | null;
  runtime_type: string | null;
  model: string | null;
  use_worktree: number;
  parallel: number;
  store_in_project: number;
  created_at: string;
  updated_at: string;
}

interface BoardCardRow {
  id: string;
  board_id: string;
  title: string;
  body: string;
  column_name: BoardColumn;
  sort_order: number;
  channel_id: string | null;
  worktree_path: string | null;
  branch: string | null;
  needs_you: number;
  last_reply: string;
  error: string;
  attachments_json: string;
  github_issue_url: string | null;
  source_work_item_id: string | null;
  history_json: string;
  created_at: string;
  updated_at: string;
}

export interface BoardEngineDeps {
  db: DatabaseSync;
  startCardRun?: (board: BoardRecord, card: BoardCardRecord, contextText: string) => Promise<{
    channelId: string;
    worktreePath?: string;
    branch?: string;
  }>;
  onCardMoved?: (
    board: BoardRecord,
    card: BoardCardRecord,
    fromColumn: BoardColumn,
    toColumn: BoardColumn
  ) => void;
  settleDelayMs?: number;
}

const MAX_HISTORY = 40;
const DEFAULT_SETTLE_DELAY_MS = 4000;

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToBoard(row: BoardRow): BoardRecord {
  return {
    id: row.id,
    name: row.name,
    ...(row.project_id ? { projectId: row.project_id } : {}),
    ...(row.workspace_root ? { workspaceRoot: row.workspace_root } : {}),
    ...(row.default_bot_id ? { defaultBotId: row.default_bot_id } : {}),
    ...(row.runtime_type ? { runtimeType: row.runtime_type } : {}),
    ...(row.model ? { model: row.model } : {}),
    useWorktree: Boolean(row.use_worktree),
    parallel: row.parallel,
    storeInProject: Boolean(row.store_in_project),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToCard(row: BoardCardRow): BoardCardRecord {
  return {
    id: row.id,
    boardId: row.board_id,
    title: row.title,
    body: row.body,
    column: row.column_name,
    order: row.sort_order,
    ...(row.channel_id ? { channelId: row.channel_id } : {}),
    ...(row.worktree_path ? { worktreePath: row.worktree_path } : {}),
    ...(row.branch ? { branch: row.branch } : {}),
    needsYou: Boolean(row.needs_you),
    lastReply: row.last_reply,
    error: row.error,
    attachments: safeJsonParse<BoardAttachment[]>(row.attachments_json, []),
    ...(row.github_issue_url ? { githubIssueUrl: row.github_issue_url } : {}),
    ...(row.source_work_item_id ? { sourceWorkItemId: row.source_work_item_id } : {}),
    history: safeJsonParse<BoardCardEvent[]>(row.history_json, []),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Kanban board engine supporting 4 deterministic columns (`todo|doing|review|done`),
 * concurrent Auto-Run slots, 4s-settled automatic `doing -> review` transitions,
 * and safe project-level `.haoagent/boards.json` sharing without leaking machine-local fields.
 */
export class BoardEngine {
  private readonly settleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly settleDelayMs: number;
  private readonly inFlightStarts = new Set<string>();

  constructor(private readonly deps: BoardEngineDeps) {
    this.settleDelayMs = deps.settleDelayMs ?? DEFAULT_SETTLE_DELAY_MS;
  }

  close(): void {
    for (const timer of this.settleTimers.values()) {
      clearTimeout(timer);
    }
    this.settleTimers.clear();
  }

  listBoards(): BoardRecord[] {
    const rows = this.deps.db
      .prepare("SELECT * FROM boards ORDER BY updated_at DESC")
      .all() as unknown as BoardRow[];
    return rows.map(rowToBoard);
  }

  getBoard(id: string): BoardRecord | null {
    const row = this.deps.db
      .prepare("SELECT * FROM boards WHERE id = ?")
      .get(id) as unknown as BoardRow | undefined;
    return row ? rowToBoard(row) : null;
  }

  createBoard(input: CreateBoardInput): BoardRecord {
    const id = `brd_${crypto.randomBytes(6).toString("hex")}`;
    const now = new Date().toISOString();
    const parallel = Math.min(10, Math.max(0, Math.round(input.parallel ?? 0)));
    this.deps.db
      .prepare(
        `INSERT INTO boards
         (id, name, project_id, workspace_root, default_bot_id, runtime_type, model, use_worktree, parallel, store_in_project, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.name.trim(),
        input.projectId ?? null,
        input.workspaceRoot ?? null,
        input.defaultBotId ?? null,
        input.runtimeType ?? null,
        input.model ?? null,
        input.useWorktree === false ? 0 : 1,
        parallel,
        input.storeInProject ? 1 : 0,
        now,
        now
      );
    const board = this.getBoard(id)!;
    if (board.storeInProject) this.syncProjectFile(board.workspaceRoot);
    return board;
  }

  updateBoard(id: string, input: UpdateBoardInput): BoardRecord | null {
    const existing = this.getBoard(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const nextParallel =
      input.parallel !== undefined
        ? Math.min(10, Math.max(0, Math.round(input.parallel)))
        : existing.parallel;
    this.deps.db
      .prepare(
        `UPDATE boards
         SET name = ?, default_bot_id = ?, runtime_type = ?, model = ?, use_worktree = ?, parallel = ?, store_in_project = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        input.name !== undefined ? input.name.trim() : existing.name,
        input.defaultBotId !== undefined ? input.defaultBotId || null : existing.defaultBotId ?? null,
        input.runtimeType !== undefined ? input.runtimeType || null : existing.runtimeType ?? null,
        input.model !== undefined ? input.model || null : existing.model ?? null,
        input.useWorktree !== undefined ? (input.useWorktree ? 1 : 0) : existing.useWorktree ? 1 : 0,
        nextParallel,
        input.storeInProject !== undefined ? (input.storeInProject ? 1 : 0) : existing.storeInProject ? 1 : 0,
        now,
        id
      );
    const updated = this.getBoard(id)!;
    if (updated.storeInProject) this.syncProjectFile(updated.workspaceRoot);
    return updated;
  }

  deleteBoard(id: string): boolean {
    const existing = this.getBoard(id);
    if (!existing) return false;
    const cardIds = this.listCards(id).map((c) => c.id);
    for (const cid of cardIds) {
      const timer = this.settleTimers.get(cid);
      if (timer) {
        clearTimeout(timer);
        this.settleTimers.delete(cid);
      }
    }
    this.deps.db.prepare("DELETE FROM boards WHERE id = ?").run(id);
    if (existing.storeInProject) this.syncProjectFile(existing.workspaceRoot);
    return true;
  }

  listCards(boardId: string): BoardCardRecord[] {
    const rows = this.deps.db
      .prepare("SELECT * FROM board_cards WHERE board_id = ? ORDER BY sort_order ASC, created_at ASC")
      .all(boardId) as unknown as BoardCardRow[];
    return rows.map(rowToCard);
  }

  getCard(cardId: string): BoardCardRecord | null {
    const row = this.deps.db
      .prepare("SELECT * FROM board_cards WHERE id = ?")
      .get(cardId) as unknown as BoardCardRow | undefined;
    return row ? rowToCard(row) : null;
  }

  createCard(boardId: string, input: CreateBoardCardInput): BoardCardRecord | null {
    const board = this.getBoard(boardId);
    if (!board) return null;
    const id = `crd_${crypto.randomBytes(6).toString("hex")}`;
    const now = new Date().toISOString();
    const column: BoardColumn = input.column ?? "todo";
    const orderRow = this.deps.db
      .prepare("SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM board_cards WHERE board_id = ? AND column_name = ?")
      .get(boardId, column) as { next_order: number };
    const order = input.order ?? orderRow.next_order;
    const history: BoardCardEvent[] = [{ at: now, type: "created", detail: column }];
    this.deps.db
      .prepare(
        `INSERT INTO board_cards
         (id, board_id, title, body, column_name, sort_order, attachments_json, github_issue_url, source_work_item_id, history_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        boardId,
        input.title.trim(),
        input.body ?? "",
        column,
        order,
        JSON.stringify(input.attachments ?? []),
        input.githubIssueUrl ?? null,
        input.sourceWorkItemId ?? null,
        JSON.stringify(history),
        now,
        now
      );
    const card = this.getCard(id)!;
    if (board.storeInProject) this.syncProjectFile(board.workspaceRoot);
    return card;
  }

  updateCard(cardId: string, input: UpdateBoardCardInput): BoardCardRecord | null {
    const existing = this.getCard(cardId);
    if (!existing) return null;
    const board = this.getBoard(existing.boardId);
    const now = new Date().toISOString();
    const nextCol = input.column ?? existing.column;
    const history = [...existing.history];
    if (nextCol !== existing.column) {
      history.push({ at: now, type: "moved", detail: `${existing.column} -> ${nextCol}` });
    } else {
      history.push({ at: now, type: "updated" });
    }
    this.deps.db
      .prepare(
        `UPDATE board_cards
         SET title = ?, body = ?, column_name = ?, sort_order = ?, github_issue_url = ?, history_json = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        input.title !== undefined ? input.title.trim() : existing.title,
        input.body !== undefined ? input.body : existing.body,
        nextCol,
        input.order ?? existing.order,
        input.githubIssueUrl !== undefined ? input.githubIssueUrl || null : existing.githubIssueUrl ?? null,
        JSON.stringify(history.slice(-MAX_HISTORY)),
        now,
        cardId
      );
    const updated = this.getCard(cardId)!;
    if (board?.storeInProject) this.syncProjectFile(board.workspaceRoot);
    if (board && nextCol !== existing.column && this.deps.onCardMoved) {
      try {
        this.deps.onCardMoved(board, updated, existing.column, nextCol);
      } catch {
        // Non-fatal hook error.
      }
    }
    return updated;
  }

  deleteCard(cardId: string): boolean {
    const existing = this.getCard(cardId);
    if (!existing) return false;
    const board = this.getBoard(existing.boardId);
    this.deps.db.prepare("DELETE FROM board_cards WHERE id = ?").run(cardId);
    const timer = this.settleTimers.get(cardId);
    if (timer) {
      clearTimeout(timer);
      this.settleTimers.delete(cardId);
    }
    if (board?.storeInProject) this.syncProjectFile(board.workspaceRoot);
    return true;
  }

  private buildBoardContext(board: BoardRecord, card: BoardCardRecord): string {
    const siblings = this.listCards(board.id)
      .filter((c) => c.id !== card.id)
      .slice(0, 12)
      .map((c) => `- [${c.column}] ${c.title}`);
    const parts = [
      `[Board Context: ${board.name}]`,
      `Task: ${card.title}`,
      ...(card.body.trim() ? ["", card.body.trim()] : []),
      ...(card.attachments.length > 0
        ? ["", "Attachments:", ...card.attachments.map((a) => `- ${a.name}: ${a.path}`)]
        : []),
      ...(siblings.length > 0 ? ["", "Other cards on board:", ...siblings] : []),
    ];
    return parts.join("\n");
  }

  /**
   * Moves a card to `doing` and starts its isolated run when no session is bound yet.
   * Falls back to `todo` with an error message if starting fails.
   */
  async moveCard(cardId: string, targetColumn: BoardColumn, order?: number): Promise<BoardCardRecord | null> {
    const card = this.updateCard(cardId, { column: targetColumn, order });
    if (!card) return null;
    if (targetColumn !== "doing") {
      const timer = this.settleTimers.get(cardId);
      if (timer) {
        clearTimeout(timer);
        this.settleTimers.delete(cardId);
      }
      return card;
    }
    const board = this.getBoard(card.boardId);
    if (!board || card.channelId || !this.deps.startCardRun || this.inFlightStarts.has(card.id)) {
      return card;
    }
    return this.launchCardRun(board, card);
  }

  private async launchCardRun(board: BoardRecord, card: BoardCardRecord): Promise<BoardCardRecord> {
    this.inFlightStarts.add(card.id);
    try {
      const started = await this.deps.startCardRun!(board, card, this.buildBoardContext(board, card));
      const latest = this.getCard(card.id);
      if (!latest) return card;
      const now = new Date().toISOString();
      const history: BoardCardEvent[] = [
        ...latest.history,
        { at: now, type: "started" as const, detail: started.channelId },
      ].slice(-MAX_HISTORY);
      this.deps.db
        .prepare(
          `UPDATE board_cards
           SET channel_id = ?, worktree_path = ?, branch = ?, error = '', needs_you = 0, history_json = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          started.channelId,
          started.worktreePath ?? null,
          started.branch ?? null,
          JSON.stringify(history),
          now,
          card.id
        );
      return this.getCard(card.id)!;
    } catch (err) {
      const latest = this.getCard(card.id);
      if (!latest) return card;
      const message = err instanceof Error ? err.message : String(err);
      const now = new Date().toISOString();
      const history: BoardCardEvent[] = [
        ...latest.history,
        { at: now, type: "error" as const, detail: message },
      ].slice(-MAX_HISTORY);
      const nextColumn = latest.column === "doing" ? "todo" : latest.column;
      this.deps.db
        .prepare(
          `UPDATE board_cards
           SET column_name = ?, error = ?, history_json = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(nextColumn, message, JSON.stringify(history), now, card.id);
      return this.getCard(card.id)!;
    } finally {
      this.inFlightStarts.delete(card.id);
    }
  }

  /**
   * Auto-Run scheduler tick: launches top `todo` cards until `doing.length === board.parallel`.
   */
  async tickAutoRun(boardId: string): Promise<BoardCardRecord[]> {
    const board = this.getBoard(boardId);
    if (!board || board.parallel <= 0 || !this.deps.startCardRun) return [];
    const cards = this.listCards(boardId);
    const doingCount = cards.filter((c) => c.column === "doing").length;
    const slots = board.parallel - doingCount;
    if (slots <= 0) return [];
    const todos = cards.filter((c) => c.column === "todo" && !this.inFlightStarts.has(c.id)).slice(0, slots);
    const launched: BoardCardRecord[] = [];
    for (const card of todos) {
      const moved = await this.moveCard(card.id, "doing");
      if (moved) launched.push(moved);
    }
    return launched;
  }

  setNeedsYou(channelId: string, needsYou: boolean): void {
    const now = new Date().toISOString();
    const rows = this.deps.db
      .prepare("SELECT * FROM board_cards WHERE channel_id = ? AND column_name = 'doing'")
      .all(channelId) as unknown as BoardCardRow[];
    for (const row of rows) {
      if (needsYou) {
        const timer = this.settleTimers.get(row.id);
        if (timer) {
          clearTimeout(timer);
          this.settleTimers.delete(row.id);
        }
      }
      const history = safeJsonParse<BoardCardEvent[]>(row.history_json, []);
      if (needsYou && !row.needs_you) {
        history.push({ at: now, type: "needs_you" });
      }
      this.deps.db
        .prepare("UPDATE board_cards SET needs_you = ?, history_json = ?, updated_at = ? WHERE id = ?")
        .run(needsYou ? 1 : 0, JSON.stringify(history.slice(-MAX_HISTORY)), now, row.id);
    }
  }

  /**
   * Notifies the board engine that a linked channel finished a turn.
   * Waits `settleDelayMs` (default 4s) before transitioning `doing -> review`.
   */
  onChannelTurnFinished(channelId: string, lastReply: string): void {
    const rows = this.deps.db
      .prepare("SELECT * FROM board_cards WHERE channel_id = ? AND column_name = 'doing'")
      .all(channelId) as unknown as BoardCardRow[];
    for (const row of rows) {
      if (row.needs_you) continue;
      const existingTimer = this.settleTimers.get(row.id);
      if (existingTimer) clearTimeout(existingTimer);
      const timer = setTimeout(() => {
        this.settleTimers.delete(row.id);
        const latest = this.getCard(row.id);
        if (!latest || latest.column !== "doing" || latest.needsYou) return;
        const now = new Date().toISOString();
        const history: BoardCardEvent[] = [
          ...latest.history,
          { at: now, type: "review" as const },
        ].slice(-MAX_HISTORY);
        this.deps.db
          .prepare(
            `UPDATE board_cards
             SET column_name = 'review', last_reply = ?, history_json = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(lastReply.slice(0, 1000), JSON.stringify(history), now, row.id);
        const board = this.getBoard(latest.boardId);
        if (board?.storeInProject) this.syncProjectFile(board.workspaceRoot);
        if (board && board.parallel > 0) {
          void this.tickAutoRun(board.id).catch(() => {});
        }
      }, this.settleDelayMs);
      timer.unref?.();
      this.settleTimers.set(row.id, timer);
    }
  }

  /**
   * Writes shareable deterministic board metadata to `<workspaceRoot>/.haoagent/boards.json`.
   * Never overwrites an existing file that contains invalid JSON (e.g. Git merge conflict markers).
   */
  syncProjectFile(workspaceRoot?: string): boolean {
    if (!workspaceRoot?.trim()) return false;
    const filePath = path.join(workspaceRoot, ".haoagent", "boards.json");
    if (fs.existsSync(filePath)) {
      try {
        JSON.parse(fs.readFileSync(filePath, "utf8"));
      } catch {
        // Protect conflicted/corrupted JSON from being silently clobbered.
        return false;
      }
    }
    const normalizeRoot = (p?: string) => {
      if (!p?.trim()) return "";
      const resolved = path.resolve(p);
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    };
    const targetRoot = normalizeRoot(workspaceRoot);
    const boards = this.listBoards()
      .filter((b) => b.storeInProject && normalizeRoot(b.workspaceRoot) === targetRoot)
      .sort((a, b) => a.id.localeCompare(b.id));
    const snapshot: SharedBoardSnapshot = {
      version: 1,
      boards: boards.map((board) => ({
        id: board.id,
        name: board.name,
        ...(board.defaultBotId ? { defaultBotId: board.defaultBotId } : {}),
        useWorktree: board.useWorktree,
        cards: this.listCards(board.id)
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((card) => ({
            id: card.id,
            title: card.title,
            body: card.body,
            column: card.column,
            order: card.order,
            ...(card.githubIssueUrl ? { githubIssueUrl: card.githubIssueUrl } : {}),
          })),
      })),
    };
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, filePath);
    return true;
  }
}
