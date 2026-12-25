import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { BoardEngine } from "./board-engine.js";

function createBoardDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE boards (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      project_id TEXT,
      workspace_root TEXT,
      default_bot_id TEXT,
      runtime_type TEXT,
      model TEXT,
      use_worktree INTEGER NOT NULL DEFAULT 1,
      parallel INTEGER NOT NULL DEFAULT 0,
      store_in_project INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE board_cards (
      id TEXT PRIMARY KEY,
      board_id TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      column_name TEXT NOT NULL DEFAULT 'todo',
      sort_order INTEGER NOT NULL DEFAULT 0,
      channel_id TEXT,
      worktree_path TEXT,
      branch TEXT,
      needs_you INTEGER NOT NULL DEFAULT 0,
      last_reply TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT '',
      attachments_json TEXT NOT NULL DEFAULT '[]',
      github_issue_url TEXT,
      source_work_item_id TEXT,
      history_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  return db;
}

describe("BoardEngine", () => {
  it("runs cards up to parallel slot limit and falls back to todo on launch error", async () => {
    const db = createBoardDb();
    let seq = 0;
    const startCardRun = vi.fn(async (_board, card) => {
      seq++;
      if (card.title === "broken") throw new Error("boom");
      return { channelId: `ch_${seq}` };
    });
    const engine = new BoardEngine({ db, startCardRun, settleDelayMs: 20 });

    const board = engine.createBoard({ name: "Sprint", parallel: 2 });
    const c1 = engine.createCard(board.id, { title: "task 1" })!;
    const c2 = engine.createCard(board.id, { title: "task 2" })!;
    engine.createCard(board.id, { title: "task 3" });

    const launched = await engine.tickAutoRun(board.id);
    expect(launched).toHaveLength(2);
    expect(engine.getCard(c1.id)?.column).toBe("doing");
    expect(engine.getCard(c2.id)?.column).toBe("doing");
    expect(startCardRun).toHaveBeenCalledTimes(2);

    // Falling back to todo on error
    const broken = engine.createCard(board.id, { title: "broken" })!;
    const movedBroken = await engine.moveCard(broken.id, "doing");
    expect(movedBroken?.column).toBe("todo");
    expect(movedBroken?.error).toBe("boom");
    engine.close();
  });

  it("moves doing card to review after settle delay and respects needsYou", async () => {
    const db = createBoardDb();
    const engine = new BoardEngine({
      db,
      settleDelayMs: 25,
      startCardRun: async () => ({ channelId: "ch_run" }),
    });
    const board = engine.createBoard({ name: "Demo" });
    const card = engine.createCard(board.id, { title: "implement X" })!;
    await engine.moveCard(card.id, "doing");

    engine.setNeedsYou("ch_run", true);
    engine.onChannelTurnFinished("ch_run", "paused");
    await new Promise((r) => setTimeout(r, 45));
    expect(engine.getCard(card.id)?.column).toBe("doing");

    engine.setNeedsYou("ch_run", false);
    engine.onChannelTurnFinished("ch_run", "all done");
    await new Promise((r) => setTimeout(r, 45));
    expect(engine.getCard(card.id)?.column).toBe("review");
    expect(engine.getCard(card.id)?.lastReply).toBe("all done");
    engine.close();
  });

  it("writes safe shared boards.json and refuses to overwrite corrupted JSON", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-board-"));
    try {
      const db = createBoardDb();
      const engine = new BoardEngine({ db });
      const board = engine.createBoard({
        name: "Team",
        workspaceRoot: tmp,
        parallel: 4,
        storeInProject: true,
      });
      engine.createCard(board.id, { title: "Ship feature" });

      const jsonPath = path.join(tmp, ".haoagent", "boards.json");
      const raw = fs.readFileSync(jsonPath, "utf8");
      const parsed = JSON.parse(raw);
      expect(parsed.boards[0].name).toBe("Team");
      expect(parsed.boards[0].parallel).toBeUndefined();
      expect(parsed.boards[0].workspaceRoot).toBeUndefined();

      fs.writeFileSync(jsonPath, "<<<<<<< HEAD\nbroken", "utf8");
      expect(engine.syncProjectFile(tmp)).toBe(false);
      expect(fs.readFileSync(jsonPath, "utf8")).toContain("<<<<<<< HEAD");
      engine.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
