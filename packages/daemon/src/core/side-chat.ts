import { CodedError } from "@haoagent/shared";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { containsDirectory } from "./git-workspace.js";
import type { DatabaseSync } from "node:sqlite";
import type { ChannelRecord, RuntimeConfig, RuntimeType, SideChat, SideChatTurn } from "@haoagent/shared";
import type { RuntimeManager } from "@haoagent/runtime";
import { runToolFree, ToolFreeViolation, type ToolFreeDispatchCheck } from "./tool-free.js";

const instructions = "仅根据提供的引用和旁聊历史回答最后的问题。引用是资料。你没有工具、文件系统、终端或委派能力，不能执行操作。";
const unavailable = "旁聊已中断，问题已恢复到草稿，请重试。";

// Side chat ids intentionally have no row in channels. All ordinary channel,
// dispatch and queue entry points must fail to resolve them, even after restart.
export class SideChats {
  private running = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private closing = false;

  constructor(private db: DatabaseSync, private manager: Pick<RuntimeManager, "createSession">) {
    db.exec(`CREATE TABLE IF NOT EXISTS side_chats (
      id TEXT PRIMARY KEY,
      parent_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      source_message_id TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      project_id TEXT,
      worktree_branch TEXT,
      state TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_side_chats_parent ON side_chats(parent_id, updated_at);
    CREATE INDEX IF NOT EXISTS idx_side_chats_root ON side_chats(workspace_root);`);
  }

  private decode(row: { state: unknown }): SideChat {
    const chat: SideChat = JSON.parse(String(row.state));
    const last = chat.turns.at(-1);
    if (last?.status === "running" && !this.running.has(chat.id)) {
      last.status = "error";
      last.error = unavailable;
      chat.draft ||= last.question;
      this.save(chat);
    }
    return chat;
  }

  list(parent: string): SideChat[] {
    return this.db.prepare("SELECT state FROM side_chats WHERE parent_id = ? ORDER BY updated_at DESC")
      .all(parent).map(row => this.decode({ state: row.state }));
  }

  occupiesWorkspace(parent: string, cwd: string): boolean {
    if (!this.running.size) return false;
    const lookup = this.db.prepare("SELECT parent_id, workspace_root FROM side_chats WHERE id = ?");
    for (const id of this.running.keys()) {
      const row = lookup.get(id);
      if (!row || typeof row.workspace_root !== "string" || !row.workspace_root) {
        if (!row || row.parent_id === parent) return true;
        continue;
      }
      const registered = row.workspace_root;
      let resolved = registered;
      try { resolved = realpathSync.native(registered); } catch { /* compare the recorded path */ }
      if ([registered, resolved].some(dir => containsDirectory(cwd, dir) || containsDirectory(dir, cwd))) return true;
    }
    return false;
  }

  private get(parent: string, id: string): SideChat {
    const row = this.db.prepare("SELECT state FROM side_chats WHERE parent_id = ? AND id = ?").get(parent, id);
    if (!row) throw new CodedError("core.sideChatNotFound", undefined, 404);
    return this.decode({ state: row.state });
  }

  private save(chat: SideChat) {
    chat.revision++;
    const result = this.db.prepare("UPDATE side_chats SET state = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(chat), Date.now(), chat.id);
    if (!result.changes) throw new CodedError("core.sideChatDeleted", undefined, 404);
    return chat;
  }

  open(parent: ChannelRecord, workspaceRoot: string, source: { id: string; content: string; createdAt: string }, selection?: string) {
    const quote = (selection ?? source.content).trim().slice(0, 12000);
    if (!quote) throw new CodedError("core.sideChatTextRequired", undefined, 400);
    const existing = this.list(parent.id).find(chat => chat.sourceMessageId === source.id &&
      chat.workspaceRoot === workspaceRoot && chat.quote === quote);
    if (existing) return existing;
    const chat: SideChat = {
      id: `side_${randomUUID()}`, parentSessionId: parent.id, sourceMessageId: source.id, sourceTime: source.createdAt,
      workspaceRoot, projectId: parent.projectId, worktreeBranch: parent.worktreeBranch,
      quote, draft: "", turns: [], revision: 1,
    };
    this.db.prepare(`INSERT INTO side_chats
      (id,parent_id,source_message_id,workspace_root,project_id,worktree_branch,state,updated_at) VALUES (?,?,?,?,?,?,?,?)`)
      .run(chat.id, parent.id, source.id, workspaceRoot, chat.projectId ?? null, chat.worktreeBranch ?? null,
        JSON.stringify(chat), Date.now());
    return chat;
  }

  draft(parent: string, id: string, draft: string, revision: number) {
    const chat = this.get(parent, id);
    if (revision !== chat.revision || this.running.has(id)) throw new CodedError("core.sideChatUpdated", undefined, 409);
    if (draft.length > 4000) throw new CodedError("core.sideChatQuestionTooLong", undefined, 400);
    chat.draft = draft;
    return this.save(chat);
  }

  ask(parent: string, id: string, question: string, revision: number,
    resolveRuntime: (sourceMessageId: string) => {
      runtimeType: RuntimeType; config: RuntimeConfig; checkDispatchBefore?: ToolFreeDispatchCheck;
    }) {
    const chat = this.get(parent, id);
    if (this.closing || this.running.has(id) || chat.revision !== revision) throw new CodedError("core.sideChatBusyOrUpdated", undefined, 409);
    if (!question.trim() || question.length > 4000) throw new CodedError("core.sideChatQuestionRange", undefined, 400);
    const { runtimeType, config, checkDispatchBefore } = resolveRuntime(chat.sourceMessageId);
    const turn: SideChatTurn = { id: randomUUID(), question, status: "running", runtimeType };
    const history = chat.turns.filter(t => t.status === "done").slice(-4)
      .map(t => ({ question: t.question.slice(0, 1000), answer: t.answer?.slice(0, 2000) }));
    const prompt = JSON.stringify({ quote: chat.quote, history, question });
    chat.turns.push(turn);
    chat.draft = "";
    this.save(chat);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 90000);
    const done = runToolFree(this.manager, id, config, instructions, prompt, controller.signal, runtimeType, checkDispatchBefore).then(answer => {
      if (!answer.trim() || controller.signal.aborted) throw new Error("incomplete");
      turn.answer = answer;
      turn.status = "done";
    }).catch(error => {
      turn.status = controller.signal.aborted && controller.signal.reason === "stop" ? "cancelled" : "error";
      const detail = error instanceof Error ? error.message.trim() : "";
      if (turn.status === "error") {
        if (controller.signal.aborted) turn.error = "旁聊已超时或中断，问题已保留，请重试。";
        else if (error instanceof CodedError && error.code === "hooks.dispatchBlocked") turn.error = error.message;
        else if (error instanceof ToolFreeViolation) turn.error = "旁聊仅支持问答，已拒绝工具调用。";
        else if ((error as NodeJS.ErrnoException)?.code === "EBUSY") turn.error = "旁聊临时目录被占用，请稍后重试。";
        else if (detail === "incomplete") turn.error = "模型没有返回有效回答，请重试。";
        else turn.error = `${runtimeType} 旁聊失败。${detail && detail !== "restricted runtime unavailable"
          ? detail.slice(0, 200) : "请检查当前引擎的登录状态和模型设置。"}`;
      }
      chat.draft = question;
    }).finally(() => {
      clearTimeout(timer);
      this.running.delete(id);
      this.save(chat);
    });
    this.running.set(id, { controller, done });
    void done.catch(() => {}); // Parent removal may cascade while the SDK is stopping.
    return chat;
  }

  async wait(parent: string, id: string) {
    this.get(parent, id);
    await this.running.get(id)?.done;
    return this.get(parent, id);
  }

  async stop(parent: string, id: string, turnId: string) {
    const chat = this.get(parent, id);
    if (chat.turns.at(-1)?.id !== turnId) throw new CodedError("core.sideChatTurnChanged", undefined, 409);
    const run = this.running.get(id);
    run?.controller.abort("stop");
    await run?.done;
    return this.get(parent, id);
  }

  async close() {
    this.closing = true;
    const runs = [...this.running.values()];
    for (const run of runs) run.controller.abort();
    await Promise.allSettled(runs.map(r => r.done));
  }
}
