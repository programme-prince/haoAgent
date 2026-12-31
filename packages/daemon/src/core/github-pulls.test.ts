import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDaemonDatabase } from "../db/schema.js";
import { CodeHostError } from "./code-hosts/types.js";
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
    expect(await pending).toEqual({});
    expect(await pulls.action("a", refresh)).toEqual({});
    expect(pullChanged).not.toHaveBeenCalled();
  });
});

function isGiteeTestUrl(u: string): boolean {
  try {
    return new URL(u).hostname === "gitee.com";
  } catch {
    return false;
  }
}

describe("provider-grouped polling", () => {
  it("stops only the failing provider's round on CodeHostError rate and keeps polling GitHub", async () => {
    db.exec(`INSERT INTO channels(id,name,type,created_at,updated_at) VALUES ('gh','G','dm','',''),('ge','E','dm','',''),('ge2','E2','dm','','')
      ON CONFLICT(id) DO NOTHING;
      DELETE FROM github_pulls;
      INSERT INTO github_pulls(channel_id,provider,url,account,watching,fingerprint,revision)
        VALUES ('ge','gitee','https://gitee.com/acme/demo/pulls/3','acc2',1,'fp2','r2'),
               ('ge2','gitee','https://gitee.com/acme/demo/pulls/4','acc2',1,'fp3','r3'),
               ('gh','github','https://github.com/acme/demo/pull/2','acc1',1,'fp1','r1')`);
    let giteeReads = 0;
    const giteeProvider = {
      id: "gitee",
      defaultHost: "gitee.com",
      readPull: vi.fn(async () => {
        giteeReads += 1;
        throw new CodeHostError("rate", "rate limited", "gitee", 429);
      }),
    };
    const registry = {
      get: (id: string) => (id === "gitee" ? giteeProvider : undefined),
      providerForUrl: (u: string) =>
        isGiteeTestUrl(u)
          ? { provider: giteeProvider, ref: { provider: "gitee", host: "gitee.com", repo: "acme/demo", kind: "pull", key: "3", number: 3, url: u } }
          : undefined,
    } as never;
    const reader = vi.fn<GitHubReader>(async ref => ({ account: "1", details: {
      ...ref, title: "gh title", updatedAt: "2026-10-02", state: "OPEN", comments: 0,
    } }));
    const groupPulls = new GitHubPulls(db, reader, { pullChanged: vi.fn() }, () => "zh-CN", {
      registry,
      canPoll: () => true,
    });
    try {
      await groupPulls.poll();
      // GitHub row was read; the gitee read went through the provider and hit rate
      expect(reader).toHaveBeenCalled();
      expect(giteeReads).toBe(1);
    } finally {
      groupPulls.close();
    }
  });

  it("skips background polling entirely for providers whose canPoll returns false", async () => {
    db.exec(`INSERT INTO channels(id,name,type,created_at,updated_at) VALUES ('gh','G','dm','',''),('ge','E','dm','','')
      ON CONFLICT(id) DO NOTHING;
      DELETE FROM github_pulls;
      INSERT INTO github_pulls(channel_id,provider,url,account,watching,fingerprint,revision)
        VALUES ('gh','github','https://github.com/acme/demo/pull/2','acc1',1,'fp1','r1'),
               ('ge','gitee','https://gitee.com/acme/demo/pulls/3','acc2',1,'fp2','r2')`);
    const reader = vi.fn<GitHubReader>(async ref => ({ account: "1", details: {
      ...ref, title: "gh title", updatedAt: "", state: "OPEN", comments: 0,
    } }));
    const giteeReadPull = vi.fn();
    const registry = {
      get: (id: string) => (id === "gitee" ? { id: "gitee", readPull: giteeReadPull } : undefined),
      providerForUrl: (u: string) =>
        isGiteeTestUrl(u)
          ? { provider: { id: "gitee", readPull: giteeReadPull }, ref: { provider: "gitee", host: "gitee.com", repo: "acme/demo", kind: "pull", key: "3", number: 3, url: u } }
          : undefined,
    } as never;
    const groupPulls = new GitHubPulls(db, reader, { pullChanged: vi.fn() }, () => "zh-CN", {
      registry,
      canPoll: (provider) => provider === "github",
    });
    try {
      await groupPulls.poll();
      expect(reader).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url: "https://github.com/acme/demo/pull/2" }));
      expect(giteeReadPull).not.toHaveBeenCalled();
    } finally {
      groupPulls.close();
    }
  });

  it("routes gitee URLs through the registry provider on explicit action", async () => {
    db.exec(`INSERT INTO channels(id,name,type,created_at,updated_at) VALUES ('ge','E','dm','','') ON CONFLICT(id) DO NOTHING;
      DELETE FROM github_pulls`);
    const details = {
      provider: "gitee", host: "gitee.com", repo: "acme/demo", kind: "pull" as const, key: "3", number: 3,
      url: "https://gitee.com/acme/demo/pulls/3", title: "gitee pr", state: "open", rawState: "open",
      updatedAt: "2026-12-30", comments: 0,
    };
    const readPull = vi.fn(async () => ({ account: "gitee-alice", details }));
    const registry = {
      providerForUrl: (u: string, kind?: string) =>
        kind === "pull" && isGiteeTestUrl(u)
          ? { provider: { id: "gitee", readPull }, ref: { provider: "gitee", host: "gitee.com", repo: "acme/demo", kind: "pull", key: "3", number: 3, url: u } }
          : undefined,
      get: () => ({ id: "gitee", readPull }),
    } as never;
    const groupPulls = new GitHubPulls(db, vi.fn<GitHubReader>(), { pullChanged: vi.fn() }, () => "zh-CN", { registry });
    try {
      const view = await groupPulls.action("ge", { action: "bind", url: "https://gitee.com/acme/demo/pulls/3" });
      expect(view.details?.title).toBe("gitee pr");
      expect(readPull).toHaveBeenCalled();
      const row = db.prepare("SELECT provider,url FROM github_pulls WHERE channel_id='ge'").get() as { provider: string; url: string };
      expect(row.provider).toBe("gitee");
      expect(row.url).toBe("https://gitee.com/acme/demo/pulls/3");
    } finally {
      groupPulls.close();
    }
  });
});
