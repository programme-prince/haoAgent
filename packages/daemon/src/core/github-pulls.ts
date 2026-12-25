import { CodedError } from "@haoagent/shared";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { GitHubPullAction, GitHubPullView } from "@haoagent/shared";
import {
  findPullRequestForBranch,
  GitHubError,
  parseGitHub,
  type GitHubReader,
} from "./github-read.js";
import type { NotificationService } from "./notification-service.js";

interface Link {
  channel_id: string;
  url: string;
  account: string;
  watching: number;
  fingerprint: string;
  revision: string;
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export class GitHubPulls {
  private polling = false;
  private closed = false;
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private db: DatabaseSync,
    private read: GitHubReader,
    private notifications: Pick<NotificationService, "pullChanged">,
  ) {}

  start() {
    this.timer = setInterval(() => {
      void this.poll().catch(() => console.warn("[github] 关注刷新失败"));
    }, 180_000);
    this.timer.unref();
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
  }

  async poll() {
    if (this.polling || this.closed) return;
    this.polling = true;
    try {
      const rows = this.db.prepare(`SELECT p.channel_id FROM github_pulls p
        JOIN channels c ON p.channel_id=c.id WHERE p.watching=1 AND c.archived=0 AND coalesce(c.archived_at,'')=''`).all();
      for (const row of rows) {
        if (this.closed) break;
        const result = await this.action(String(row.channel_id), { action: "refresh" }, true);
        if (result.failure?.code === "rate" || result.failure?.code === "offline") break;
      }
    } finally {
      this.polling = false;
    }
  }

  private link(channel: string) {
    return this.db.prepare("SELECT * FROM github_pulls WHERE channel_id=?").get(channel) as unknown as Link | undefined;
  }

  async action(channel: string, input: GitHubPullAction, background = false): Promise<GitHubPullView> {
    const old = this.link(channel);
    if (background && !old?.watching) return {};
    if (input.action === "unlink") {
      if (old && old.url !== input.url) throw new CodedError("core.prLinkChanged", undefined, 409);
      this.db.prepare("DELETE FROM github_pulls WHERE channel_id=? AND url=?").run(channel, input.url);
      return {};
    }
    if (input.action === "bind" && old) throw new CodedError("core.prUnlinkFirst", undefined, 409);
    if (!old && input.action === "refresh") {
      if (background || !input.repo || !input.branch) return {};
      try {
        const discovered = await findPullRequestForBranch(input.repo, input.branch);
        if (!discovered) return {};
        const result = await this.read(discovered);
        if (this.closed) return {};
        return { url: discovered.url, watching: false, autoDiscovered: true, details: result.details };
      } catch (err) {
        const failure = err instanceof GitHubError ? err : new GitHubError("unknown", "读取失败，请重试");
        return { failure: { code: failure.code, message: failure.message } };
      }
    }
    if (!old && input.action !== "bind") return {};
    if (input.action === "watch" && old?.url !== input.url) throw new CodedError("core.prLinkChanged", undefined, 409);
    if (input.action === "watch" && !input.enabled) {
      this.db.prepare("UPDATE github_pulls SET watching=0,revision=? WHERE channel_id=?").run(randomUUID(), channel);
      return { url: old!.url, watching: false };
    }
    const ref = parseGitHub(input.action === "bind" ? input.url : old!.url, "pull");
    const watching = input.action === "watch" ? input.enabled : !!old?.watching;
    let result;
    try {
      result = await this.read(ref);
    } catch (err) {
      if (this.closed || this.link(channel)?.revision !== old?.revision) return {};
      const failure = err instanceof GitHubError ? err : new GitHubError("unknown", "读取失败，请重试");
      return { url: old?.url, watching: !!old?.watching, failure: { code: failure.code, message: failure.message } };
    }
    if (this.closed) return {};
    // A later unlink, account switch or newer response invalidates this in-flight read.
    const current = this.link(channel);
    if (current?.revision !== old?.revision) {
      if (current && !background) return { url: current.url, watching: !!current.watching,
        failure: { code: "unknown", message: "关联状态已变化，请刷新后再试" } };
      return {};
    }
    const account = digest(result.account);
    if (old && old.account !== account) {
      this.db.prepare("UPDATE github_pulls SET watching=0,revision=? WHERE channel_id=?").run(randomUUID(), channel);
      return { url: old.url, watching: false, failure: { code: "login", message: "GitHub 账号已切换，关注已暂停。请切回原账号或解除后重新关联" } };
    }
    const details = result.details;
    const fingerprint = digest(JSON.stringify(details));
    if (!old) {
      this.db.prepare(`INSERT INTO github_pulls(channel_id,url,account,watching,fingerprint,revision)
        VALUES(?,?,?,0,?,?)`).run(channel, ref.url, account, fingerprint, randomUUID());
    } else {
      this.db.prepare("UPDATE github_pulls SET watching=?,fingerprint=?,revision=? WHERE channel_id=?")
        .run(Number(watching), fingerprint, randomUUID(), channel);
      if (old.watching && old.fingerprint !== fingerprint) this.notifications.pullChanged(channel, ref.url, ref.repo, ref.number);
    }
    return background ? {} : { url: ref.url, watching, details };
  }
}
