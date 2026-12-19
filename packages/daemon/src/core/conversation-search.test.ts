import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDaemonDatabase } from "../db/schema.js";
import { ConversationSearchIndex, type TurnEmbedder } from "./conversation-search.js";

describe("conversation index backfill and pagination", () => {
  let db: ReturnType<typeof openDaemonDatabase>;
  let index: ConversationSearchIndex;
  const vector = async () => new Float32Array([1, 0]);

  beforeEach(() => {
    db = openDaemonDatabase(":memory:");
    db.exec(`INSERT INTO channels (id, type, name, created_at, updated_at)
             VALUES ('ch', 'dm', 'Test', '2026-01-01', '2026-01-01')`);
    index = new ConversationSearchIndex(db);
  });

  afterEach(() => {
    index.stop();
    db.close();
  });

  function enable(model = "a", embedder: TurnEmbedder = vector) {
    index.stop();
    index = new ConversationSearchIndex(db, { embeddingModel: model, embedder });
  }

  function add(id: string, content = "hub with proxy", time = "2026-01-01T09:00:00.000Z") {
    db.prepare(`INSERT INTO messages (id, channel_id, trace_id, sender_type, content, status, created_at, updated_at)
                VALUES (?, 'ch', 'tr', 'user', ?, 'done', ?, ?)`).run(id, content, time, time);
    return { id, channelId: "ch", senderType: "user", content, status: "done" };
  }

  function search(since?: string, until?: string) {
    return index.searchForBot({
      accessibleChannelIds: null, scope: "all_bots", input: { queries: ["semantic"], since, until },
    });
  }

  it("embeds every row across consecutive 500-row batches before the queue can drain", async () => {
    enable();
    for (let i = 0; i < 1000; i++) add(String(i));
    expect(index.backfillAllSync()).toBe(1000);
    await index.flushEmbeddings();
    expect(db.prepare("SELECT count(*) AS n FROM conversation_turn_embeddings").get()?.n).toBe(1000);
  });

  it("keeps the historical cursor independent of real-time inserts and updates", () => {
    add("a");
    add("b");
    index.syncUnindexedBatch(1);
    index.indexMessage(add("c"));
    index.backfillAllSync();
    expect(db.prepare("SELECT message_id FROM messages_fts ORDER BY message_id").all()
      .map(row => row.message_id)).toEqual(["a", "b", "c"]);
  });

  it("rebuilds v1 FTS rowids and replaces and removes only the intended message", () => {
    const msg = add("a");
    add("b");
    db.exec(`UPDATE app_settings SET value_json = '"v1"' WHERE key = 'messages_fts_version';
             UPDATE app_settings SET value_json = '90' WHERE key = 'messages_fts_last_rowid';
             INSERT INTO messages_fts(rowid, message_id, tokenized_content) VALUES (90, 'a', 'obsolete')`);
    index.stop();
    index = new ConversationSearchIndex(db);
    expect(index.backfillAllSync()).toBe(2);
    db.exec("UPDATE messages SET content = 'edited' WHERE id = 'a'");
    index.indexMessage({ ...msg, content: "edited" });
    expect(db.prepare(`SELECT f.message_id FROM messages_fts f JOIN messages m
                       ON f.rowid = m.rowid AND f.message_id = m.id`).all()).toHaveLength(2);
    expect(db.prepare("SELECT count(*) AS n FROM messages_fts").get()?.n).toBe(2);
    expect(db.prepare("SELECT message_id FROM messages_fts WHERE messages_fts MATCH 'edited'").get()?.message_id).toBe("a");
    db.exec("DELETE FROM messages WHERE id = 'a'");
    expect(db.prepare("SELECT message_id FROM messages_fts").all()).toEqual([{ message_id: "b" }]);
  });

  it.each(["hub", "hub proxy"])("paginates %s with newer infix hits even when FTS fills a page", (query) => {
    for (let i = 10; i < 50; i++) add(String(i));
    add("99", "github with proxy");
    const first = index.searchForUser({ query });
    expect(first.hits[0].id).toBe("99");
    expect(first.more).toBe(true);
    const next = index.searchForUser({ query, before: first.hits.at(-1)!.id });
    expect(next.more).toBe(false);
    expect(new Set([...first.hits, ...next.hits].map(row => row.id)).size).toBe(41);
  });

  it("includes newer matches beyond the indexed portion of long messages on full CJK pages", () => {
    for (let i = 10; i < 50; i++) add(String(i), "中文正文");
    add("99", "x".repeat(6000) + "中文正文" + "y".repeat(4000));
    expect(index.searchForUser({ query: "中文" }).hits[0].id).toBe("99");
    expect(index.searchForUser({ query: "中文 正文" }).hits[0].id).toBe("99");
  });

  it("backfills after enabling embeddings, ignores a previous model and retries after restart", async () => {
    add("a");
    index.backfillAllSync();
    enable();
    index.backfillAllSync();
    await index.flushEmbeddings();
    expect((await search()).hits[0]?.messageId).toBe("a");
    enable("b", async text => text === "semantic" ? vector() : null);
    expect((await search()).hits).toEqual([]);
    await index.flushEmbeddings();
    enable("b");
    index.backfillAllSync();
    await index.flushEmbeddings();
    expect(db.prepare("SELECT model FROM conversation_turn_embeddings").get()?.model).toBe("b");
  });

  it("invalidates a revised message even if its new embedding fails", async () => {
    enable("a", async text => text.includes("changed") ? null : vector());
    const msg = add("a");
    index.indexMessage(msg);
    await index.flushEmbeddings();
    expect(db.prepare("SELECT message_id FROM conversation_turn_embeddings").get()?.message_id).toBe("a");
    db.exec("UPDATE messages SET content = 'changed' WHERE id = 'a'");
    index.indexMessage({ ...msg, content: "changed" });
    await index.flushEmbeddings();
    expect(db.prepare("SELECT message_id FROM conversation_turn_embeddings").get()).toBeUndefined();
  });

  it("discards an in-flight response when the message changes during embedding", async () => {
    const msg = add("a");
    enable("a", async text => {
      if (text.includes("changed")) return null;
      db.exec("UPDATE messages SET content = 'changed' WHERE id = 'a'");
      index.indexMessage({ ...msg, content: "changed" });
      return vector();
    });
    index.indexMessage(msg);
    await index.flushEmbeddings();
    expect(db.prepare("SELECT message_id FROM conversation_turn_embeddings").get()).toBeUndefined();
  });

  it("does not cache transient query embedding failures", async () => {
    let attempts = 0;
    enable("a", async text => text === "semantic" && attempts++ === 0 ? null : vector());
    index.indexMessage(add("a"));
    await index.flushEmbeddings();
    expect((await search()).hits).toEqual([]);
    expect((await search()).hits[0]?.messageId).toBe("a");
    expect(attempts).toBe(2);
  });

  it("compares instants inclusively across offsets with millisecond precision", async () => {
    add("a", "semantic");
    add("b", "semantic", "2026-01-01T17:00:00.001+08:00");
    add("c", "semantic", "2026-01-01T08:59:59.999Z");
    const result = await search("2026-01-01T17:00:00+08:00", "2026-01-01T04:00:00-05:00");
    expect(result.hits.map(hit => hit.messageId)).toEqual(["a"]);
  });
});
