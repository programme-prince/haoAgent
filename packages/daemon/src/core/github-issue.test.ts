import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { DAEMON_SCHEMA_SQL, openDaemonDatabase } from "../db/schema.js";
import { DaemonEventBus } from "./event-bus.js";
import { WorkItemStore } from "./item-store.js";

describe("GitHub Issue local work items", () => {
  it("migrates an old database twice, keeps local data, scopes writes and deduplicates closed items", () => {
    const root = mkdtempSync(join(tmpdir(), "hao-c2-legacy-"));
    const file = join(root, "legacy.db");
    let db = new DatabaseSync(file);
    try {
      db.exec(DAEMON_SCHEMA_SQL);
      db.exec(`DROP TABLE github_pulls;
        INSERT INTO bots(id,name,role,persona_path,memory_path,runtime_type,created_at,updated_at)
          VALUES ('alpha','Alpha','dev','','','mock','','');
        INSERT INTO channels(id,name,type,created_at,updated_at) VALUES ('a','A','dm','',''),('b','B','dm','','');
        INSERT INTO work_items(id,channel_id,title,description,done_means,created_at,updated_at)
          VALUES('old','a','existing','body','keep this','','')`);
      expect(db.prepare("PRAGMA table_info(work_items)").all().some(c => c.name === "github_issue_url")).toBe(false);
      db.close();
      db = openDaemonDatabase(file);
      const store = new WorkItemStore(db, new DaemonEventBus());
      const url = "https://github.com/a/repo/issues/4";
      const link = { action: "link", itemId: "old", expectedVersion: 1, channelId: "a", url } as const;
      expect(() => store.applyIssue({ ...link, channelId: "b" }, "")).toThrow("不属于");
      expect(() => store.applyIssue({ ...link, expectedVersion: 2 }, "")).toThrow("VERSION_CONFLICT");
      const associated = store.applyIssue(link, "").item;
      expect(associated).toMatchObject({ version: 2, githubIssueUrl: url, doneMeans: "keep this", title: "existing" });
      const unlinked = store.applyIssue({ ...link, action: "unlink", expectedVersion: 2 }, "").item;
      expect(unlinked.githubIssueUrl).toBeUndefined();
      expect(unlinked.description).toBe("body");
      const create = { action: "create", channelId: "a", url, ownerBotId: "alpha", doneMeans: "verify" } as const;
      const first = store.applyIssue(create, "import").item;
      store.closeItem(first.id, { status: "done", reason: "local only" });
      db.close();
      db = openDaemonDatabase(file);
      const next = new WorkItemStore(db, new DaemonEventBus());
      const duplicate = next.applyIssue({ ...create, channelId: "b" }, "another title");
      expect(duplicate).toMatchObject({ duplicate: true, item: {
        id: first.id, channelId: "a", ownerBotId: "alpha", doneMeans: "verify", status: "done",
      } });
      expect(next.applyIssue({ ...create, url: url.replace("/a/", "/b/") }, "other repo").duplicate).toBe(false);
      expect(next.listItems({ includeClosed: true })).toHaveLength(3);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("links Gitee issues by url and keeps legacy github rows untouched", () => {
    const db = openDaemonDatabase(":memory:");
    try {
      db.prepare(`INSERT INTO bots(id,name,role,persona_path,memory_path,runtime_type,created_at,updated_at)
        VALUES ('alpha','Alpha','dev','','','mock','','')`).run();
      db.prepare(`INSERT INTO channels(id,name,type,created_at,updated_at)
        VALUES ('a','A','dm','','')`).run();
      const store = new WorkItemStore(db, new DaemonEventBus());

      const giteeUrl = "https://gitee.com/acme/demo/issues/I7UFD9";
      const created = store.applyIssue(
        { action: "create", channelId: "a", url: giteeUrl, ownerBotId: "alpha", doneMeans: "verify" },
        "gitee issue title"
      ).item;
      expect(created.githubIssueUrl).toBe(giteeUrl);
      // Duplicate detection must treat the URL (which carries the provider) as identity.
      expect(store.applyIssue(
        { action: "create", channelId: "a", url: giteeUrl, ownerBotId: "alpha", doneMeans: "verify" },
        "again"
      ).duplicate).toBe(true);

      // Legacy github-linked item still deduplicates independently.
      const ghUrl = "https://github.com/acme/demo/issues/7";
      const legacy = store.applyIssue(
        { action: "create", channelId: "a", url: ghUrl, ownerBotId: "alpha", doneMeans: "ok" },
        "gh title"
      ).item;
      expect(legacy.githubIssueUrl).toBe(ghUrl);
      expect(store.applyIssue(
        { action: "create", channelId: "a", url: ghUrl, ownerBotId: "alpha", doneMeans: "ok" },
        "again"
      ).duplicate).toBe(true);

      // Gitee unlink flow works with expectedVersion guard.
      const unlinked = store.applyIssue(
        { action: "unlink", itemId: created.id, expectedVersion: created.version, channelId: "a", url: giteeUrl },
        ""
      ).item;
      expect(unlinked.githubIssueUrl).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
