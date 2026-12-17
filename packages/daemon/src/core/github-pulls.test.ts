import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDaemonDatabase } from "../db/schema.js";
import { GitHubPulls } from "./github-pulls.js";
import { readFailure, type GitHubReader } from "./github-read.js";

const url = "https://github.com/acme/demo/pull/2";
const bind = { action: "bind", url } as const;
const watch = { action: "watch", url, enabled: true } as const;
const refresh = { action: "refresh" } as const;
const db = openDaemonDatabase(":memory:");
const pullChanged = vi.fn();
const reader = vi.fn<GitHubReader>();
let pulls: GitHubPulls;

beforeEach(async () => {
  db.exec(`DELETE FROM channels;
    INSERT INTO channels(id,name,type,created_at,updated_at) VALUES ('a','A','dm','',''),('b','B','dm','','')`);
  pullChanged.mockClear();
  reader.mockReset().mockImplementation(async ref => ({ account: "1", details: {
    ...ref, title: "private title", updatedAt: "2026-10-01", state: "OPEN", checks: "PENDING", comments: 0,
  } }));
  pulls = new GitHubPulls(db, reader, { pullChanged });
  await pulls.action("a", bind);
  await pulls.action("a", watch);
});
afterEach(() => { pulls.close(); });

describe("session PR follow", () => {
  it("collapses checks and comments, keeps deduplication after restart, respects unfollow", async () => {
    reader.mockImplementation(async ref => ({ account: "1", details: {
      ...ref, title: "private title", updatedAt: "2026-10-02", state: "OPEN", checks: "FAILURE", comments: 3,
    } }));
    await pulls.poll();
    pulls.close();
    pulls = new GitHubPulls(db, reader, { pullChanged });
    await pulls.poll();
    expect((await pulls.action("a", refresh)).details?.checks).toBe("FAILURE");
    expect(pullChanged).toHaveBeenCalledExactlyOnceWith("a",url,"acme/demo",2);
    expect(await pulls.action("b", refresh)).toEqual({});
    await pulls.action("a", { ...watch, enabled: false });
    reader.mockClear();
    await pulls.poll();
    expect(reader).not.toHaveBeenCalled();
  });
  it("keeps local binding on access errors, retries and rejects another account", async () => {
    for (const reason of ["403", "offline", "429", "401"]) {
      reader.mockRejectedValueOnce(readFailure(reason));
      const state = await pulls.action("a", refresh);
      expect(state.failure?.code).toBe(readFailure(reason).code);
      expect(state.details).toBeUndefined();
      expect(state.url).toBe(url);
    }
    expect((await pulls.action("a", refresh)).details?.title).toBe("private title");
    reader.mockImplementationOnce(async ref => ({ account: "2", details: {
      ...ref, title: "other", state: "OPEN", updatedAt: "", comments: 4,
    } }));
    const changed = await pulls.action("a", refresh);
    expect(changed.watching).toBe(false);
    expect(changed.details).toBeUndefined();
    expect(pullChanged).not.toHaveBeenCalled();
    expect(JSON.stringify(db.prepare("SELECT * FROM github_pulls").all())).not.toContain("private title");
  });
  it("never resurrects an unlinked PR after an in-flight read", async () => {
    const pending = pulls.action("a", refresh);
    await pulls.action("a", { action: "unlink", url });
    expect(await pending).toEqual({ watching: false });
    expect(await pulls.action("a", refresh)).toEqual({});
    expect(pullChanged).not.toHaveBeenCalled();
  });
});
