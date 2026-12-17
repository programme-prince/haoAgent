import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getBotDir, getGroupDir } from "@haoagent/shared";
import { pruneOrphanUploads, UPLOAD_ORPHAN_TTL_MS } from "./upload-gc.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (location: string) => DatabaseSyncType;
};

function writeFileWithAge(file: string, ageMs: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "x");
  const mtime = new Date(Date.now() - ageMs);
  fs.utimesSync(file, mtime, mtime);
}

describe("pruneOrphanUploads", () => {
  let tmpDir: string;
  let db: DatabaseSyncType;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-upload-gc-"));
    db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    db.exec(`
      CREATE TABLE channels (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        workspace_root TEXT
      );
      CREATE TABLE channel_members (
        channel_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        joined_at TEXT NOT NULL
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        tool_calls_json TEXT NOT NULL DEFAULT '[]',
        blocks_json TEXT NOT NULL DEFAULT '[]',
        attachments_json TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE work_item_comments (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL DEFAULT '',
        attachments_json TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE offers (
        id TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL DEFAULT '{}',
        result_json TEXT NOT NULL DEFAULT '{}'
      );
    `);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("removes only old, unreferenced files from default upload dirs", () => {
    db.prepare("INSERT INTO channels (id, type, workspace_root) VALUES (?, 'dm', '')").run("ch_dm_1");
    db.prepare("INSERT INTO channel_members (channel_id, bot_id, joined_at) VALUES ('ch_dm_1', 'b1', '2026-01-01')").run();
    db.prepare("INSERT INTO messages (id, channel_id, attachments_json) VALUES (?, ?, ?)").run(
      "m1",
      "ch_dm_1",
      JSON.stringify([{ type: "file", path: "workspace/uploads/referenced.png", name: "referenced.png", size: 1 }])
    );

    const uploads = path.join(getBotDir("b1", tmpDir), "workspace", "uploads");
    const old = UPLOAD_ORPHAN_TTL_MS + 60_000;
    writeFileWithAge(path.join(uploads, "referenced.png"), old);
    writeFileWithAge(path.join(uploads, "orphan-old.png"), old);
    writeFileWithAge(path.join(uploads, "orphan-new.png"), 60_000);

    const result = pruneOrphanUploads(db, tmpDir);

    expect(result.removed.map((file) => path.basename(file))).toEqual(["orphan-old.png"]);
    expect(fs.existsSync(path.join(uploads, "referenced.png"))).toBe(true);
    expect(fs.existsSync(path.join(uploads, "orphan-new.png"))).toBe(true);
    expect(fs.existsSync(path.join(uploads, "orphan-old.png"))).toBe(false);
  });

  it("cleans default group uploads but leaves custom workspace uploads alone", () => {
    db.prepare("INSERT INTO channels (id, type, workspace_root) VALUES (?, 'group', '')").run("g_default");
    const customRoot = path.join(tmpDir, "my-project");
    db.prepare("INSERT INTO channels (id, type, workspace_root) VALUES (?, 'group', ?)").run("g_custom", customRoot);

    const old = UPLOAD_ORPHAN_TTL_MS + 60_000;
    const defaultDir = path.join(getGroupDir("g_default", tmpDir), "workspace", "uploads");
    writeFileWithAge(path.join(defaultDir, "old.bin"), old);
    const customDir = path.join(customRoot, "uploads");
    writeFileWithAge(path.join(customDir, "mine.bin"), old);

    const result = pruneOrphanUploads(db, tmpDir);

    expect(result.removed.map((file) => path.basename(file))).toEqual(["old.bin"]);
    expect(fs.existsSync(path.join(defaultDir, "old.bin"))).toBe(false);
    expect(fs.existsSync(path.join(customDir, "mine.bin"))).toBe(true);
  });

  it("keeps files only referenced by tool calls, comments or offers", () => {
    db.prepare("INSERT INTO channels (id, type, workspace_root) VALUES (?, 'dm', '')").run("ch_dm_1");
    db.prepare("INSERT INTO channel_members (channel_id, bot_id, joined_at) VALUES ('ch_dm_1', 'b1', '2026-01-01')").run();
    // 截图只被 Bot 的 Read 工具调用读过，不在任何消息的 attachments 里。
    db.prepare("INSERT INTO messages (id, channel_id, tool_calls_json) VALUES (?, ?, ?)").run(
      "m1",
      "ch_dm_1",
      JSON.stringify([{ toolName: "Read", args: { file_path: "C:/data/bots/b1/workspace/uploads/read-by-bot.png" } }])
    );
    db.prepare("INSERT INTO messages (id, channel_id, content) VALUES (?, ?, ?)").run(
      "m2",
      "ch_dm_1",
      "截图 uploads/inline-mentioned.png 里的按钮偏了"
    );
    db.prepare("INSERT INTO work_item_comments (id, content) VALUES (?, ?)").run(
      "c1",
      "见 workspace/uploads/comment-shot.png"
    );
    db.prepare("INSERT INTO offers (id, payload_json) VALUES (?, ?)").run(
      "o1",
      JSON.stringify({ preview: "workspace/uploads/offer-shot.png" })
    );

    const uploads = path.join(getBotDir("b1", tmpDir), "workspace", "uploads");
    const old = UPLOAD_ORPHAN_TTL_MS + 60_000;
    const kept = ["read-by-bot.png", "inline-mentioned.png", "comment-shot.png", "offer-shot.png"];
    for (const name of kept) writeFileWithAge(path.join(uploads, name), old);
    writeFileWithAge(path.join(uploads, "truly-orphan.png"), old);

    const result = pruneOrphanUploads(db, tmpDir);

    expect(result.removed.map((file) => path.basename(file))).toEqual(["truly-orphan.png"]);
    for (const name of kept) {
      expect(fs.existsSync(path.join(uploads, name))).toBe(true);
    }
  });

  it("still protects referenced files when newer columns are missing", () => {
    // 模拟老版本数据库：messages 没有 blocks_json 列。
    db.exec("ALTER TABLE messages DROP COLUMN blocks_json");
    db.prepare("INSERT INTO channels (id, type, workspace_root) VALUES (?, 'dm', '')").run("ch_dm_1");
    db.prepare("INSERT INTO channel_members (channel_id, bot_id, joined_at) VALUES ('ch_dm_1', 'b1', '2026-01-01')").run();
    db.prepare("INSERT INTO messages (id, channel_id, tool_calls_json) VALUES (?, ?, ?)").run(
      "m1",
      "ch_dm_1",
      JSON.stringify([{ toolName: "Read", args: { file_path: "workspace/uploads/legacy-read.png" } }])
    );

    const uploads = path.join(getBotDir("b1", tmpDir), "workspace", "uploads");
    const old = UPLOAD_ORPHAN_TTL_MS + 60_000;
    writeFileWithAge(path.join(uploads, "legacy-read.png"), old);
    writeFileWithAge(path.join(uploads, "legacy-orphan.png"), old);

    const result = pruneOrphanUploads(db, tmpDir);

    expect(result.removed.map((file) => path.basename(file))).toEqual(["legacy-orphan.png"]);
    expect(fs.existsSync(path.join(uploads, "legacy-read.png"))).toBe(true);
  });
});
