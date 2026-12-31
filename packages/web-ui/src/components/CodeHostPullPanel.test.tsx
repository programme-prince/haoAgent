import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "i18next";
import { afterEach, describe, expect, it } from "vitest";
import "../test-setup.js";
import enGit from "../locales/en-US/git.json";
import zhGit from "../locales/zh-CN/git.json";
import { CodeHostPullPanel } from "./CodeHostPullPanel.js";
import { GitHubCommentsSection } from "./GitHubCommentsSection.js";

afterEach(async () => {
  if (i18n.language !== "zh-CN") {
    await i18n.changeLanguage("zh-CN");
  }
});

describe("CodeHostPullPanel G3 capability & empty-state rendering", () => {
  it("renders the Gitee empty state without showing the PR bind form", () => {
    const html = renderToStaticMarkup(
      <CodeHostPullPanel
        channelId="ch_1"
        provider="gitee"
        repo="acme/demo"
        branch="feat/x"
        emptyState={
          <div className="git-host-pr-empty" data-provider="gitee" data-state="not_configured">
            <span>{zhGit.pull.giteeEmptyState.hint}</span>
            <button type="button">{zhGit.pull.giteeEmptyState.action}</button>
          </div>
        }
      />
    );
    expect(html).toContain('data-provider="gitee"');
    expect(html).toContain(zhGit.pull.giteeEmptyState.hint);
    expect(html).toContain(zhGit.pull.giteeEmptyState.action);
    expect(html).not.toContain(zhGit.pull.bindButton);
  });

  it("marks checkLogs=false for gitee and keeps checkLogs=true for github", () => {
    const giteeHtml = renderToStaticMarkup(
      <CodeHostPullPanel channelId="ch_1" provider="gitee" repo="acme/demo" branch="main" />
    );
    expect(giteeHtml).toContain('data-provider="gitee"');
    expect(giteeHtml).toContain('data-check-logs="false"');

    const githubHtml = renderToStaticMarkup(
      <CodeHostPullPanel channelId="ch_1" provider="github" repo="acme/demo" branch="main" />
    );
    expect(githubHtml).toContain('data-provider="github"');
    expect(githubHtml).toContain('data-check-logs="true"');
  });

  it("renders provider-specific readOnlyHint and placeholder copy in zh-CN and en-US", async () => {
    const giteeZh = renderToStaticMarkup(
      <CodeHostPullPanel channelId="ch_1" provider="gitee" repo="acme/demo" branch="main" />
    );
    expect(giteeZh).toContain(zhGit.pull.readOnlyHintGitee);
    expect(giteeZh).not.toContain("GitHub CLI");
    expect(giteeZh).not.toContain("GitHub");

    const giteeNoRepoZh = renderToStaticMarkup(
      <CodeHostPullPanel channelId="ch_1" provider="gitee" />
    );
    expect(giteeNoRepoZh).toContain(zhGit.pull.readOnlyHintGitee);
    expect(giteeNoRepoZh).toContain("粘贴 Gitee PR 链接");
    expect(giteeNoRepoZh).not.toContain("GitHub");

    const githubZh = renderToStaticMarkup(
      <CodeHostPullPanel channelId="ch_1" provider="github" repo="acme/demo" branch="main" />
    );
    expect(githubZh).toContain(zhGit.pull.readOnlyHint);
    expect(githubZh).not.toContain(zhGit.pull.readOnlyHintGitee);

    const githubNoRepoZh = renderToStaticMarkup(
      <CodeHostPullPanel channelId="ch_1" provider="github" />
    );
    expect(githubNoRepoZh).toContain("粘贴 GitHub PR 链接");

    await i18n.changeLanguage("en-US");

    const giteeEn = renderToStaticMarkup(
      <CodeHostPullPanel channelId="ch_1" provider="gitee" repo="acme/demo" branch="main" />
    );
    expect(giteeEn).toContain(enGit.pull.readOnlyHintGitee);
    expect(giteeEn).not.toContain("GitHub CLI");
    expect(giteeEn).not.toContain("GitHub");

    const giteeNoRepoEn = renderToStaticMarkup(
      <CodeHostPullPanel channelId="ch_1" provider="gitee" />
    );
    expect(giteeNoRepoEn).toContain("Paste Gitee PR URL");
    expect(giteeNoRepoEn).not.toContain("GitHub");

    const githubEn = renderToStaticMarkup(
      <CodeHostPullPanel channelId="ch_1" provider="github" repo="acme/demo" branch="main" />
    );
    expect(githubEn).toContain(enGit.pull.readOnlyHint);

    const githubNoRepoEn = renderToStaticMarkup(
      <CodeHostPullPanel channelId="ch_1" provider="github" />
    );
    expect(githubNoRepoEn).toContain("Paste GitHub PR URL");
  });
});

describe("GitHubCommentsSection reviewThreadsResolved capability", () => {
  const comments = [
    {
      id: "1",
      author: "alice",
      isBot: false,
      createdAt: "2026-12-30T09:00:00Z",
      updatedAt: "2026-12-30T09:00:00Z",
      body: "resolved inline comment",
      url: "https://gitee.com/acme/demo/pulls/1#note_1",
      path: "src/index.ts",
      line: 12,
      isResolved: true,
      category: "review_thread" as const,
    },
    {
      id: "2",
      author: "openharmony_ci",
      isBot: true,
      createdAt: "2026-12-30T09:05:00Z",
      updatedAt: "2026-12-30T09:05:00Z",
      body: "ci passed",
      url: "https://gitee.com/acme/demo/pulls/1#note_2",
      category: "issue_comment" as const,
    },
  ];

  it("groups resolved comments behind the collapsible section when reviewThreadsResolved is true", () => {
    const html = renderToStaticMarkup(
      <GitHubCommentsSection
        channelId="ch_1"
        repo="acme/demo"
        prNumber={1}
        prUrl="https://gitee.com/acme/demo/pulls/1"
        comments={comments}
        capabilities={{ reviewThreadsResolved: true }}
      />
    );
    expect(html).toContain(zhGit.pull.workbench.resolvedGroup.replace("{{count}}", "1"));
    expect(html).toContain(zhGit.pull.workbench.botBadge);
  });

  it("shows all comments directly without the resolved group when reviewThreadsResolved is false", () => {
    const html = renderToStaticMarkup(
      <GitHubCommentsSection
        channelId="ch_1"
        repo="acme/demo"
        prNumber={1}
        prUrl="https://gitee.com/acme/demo/pulls/1"
        comments={comments}
        capabilities={{ reviewThreadsResolved: false }}
      />
    );
    expect(html).not.toContain(zhGit.pull.workbench.resolvedGroup.replace("{{count}}", "1"));
    expect(html).toContain("resolved inline comment");
  });
});
