import { beforeAll, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "i18next";
import type { CodeHostIssueSummary } from "@haoagent/shared";
import { formatIssueKey, parseCodeHostIssueUrl } from "@haoagent/shared";
import zhGit from "../locales/zh-CN/git.json";
import enGit from "../locales/en-US/git.json";
import { CodeHostIssuesBrowser } from "./CodeHostIssuesBrowser.js";

function giteeIssue(key: string, state: string, rawState: string): CodeHostIssueSummary {
  return {
    provider: "gitee",
    host: "gitee.com",
    key,
    title: `Issue ${key}`,
    state: state as CodeHostIssueSummary["state"],
    rawState,
    url: `https://gitee.com/acme/demo/issues/${key}`,
    author: "alice",
    labels: [],
    assignees: [],
    commentsCount: 0,
    updatedAt: "2026-12-30T08:00:00Z",
  };
}

const giteeListResponse = {
  provider: "gitee" as const,
  host: "gitee.com",
  repo: "acme/demo",
  issues: [giteeIssue("I7UFD9", "open", "待办的"), giteeIssue("ICK435", "in_progress", "进行中")],
  totalCount: 2,
};

beforeAll(async () => {
  if (!i18n.isInitialized) {
    await i18n.init({
      lng: "zh-CN",
      resources: {
        "zh-CN": { git: zhGit },
        "en-US": { git: enGit },
      },
      interpolation: { escapeValue: false },
    });
  } else {
    i18n.addResourceBundle("zh-CN", "git", zhGit, true, true);
    i18n.addResourceBundle("en-US", "git", enGit, true, true);
  }
});

describe("formatIssueKey", () => {
  it("renders GitHub keys with # and Gitee keys bare", () => {
    expect(formatIssueKey("github", "123")).toBe("#123");
    expect(formatIssueKey("gitee", "I7UFD9")).toBe("I7UFD9");
  });
});

describe("parseCodeHostIssueUrl", () => {
  it("detects gitee vs github hosts", () => {
    expect(parseCodeHostIssueUrl("https://gitee.com/a/b/issues/I7UFD9")?.provider).toBe("gitee");
    expect(parseCodeHostIssueUrl("https://github.com/a/b/issues/9")?.provider).toBe("github");
  });
});

describe("CodeHostIssuesBrowser", () => {
  it("shows Gitee state filter tabs including progressing and rejected", () => {
    const html = renderToStaticMarkup(
      <CodeHostIssuesBrowser channelId="ch_1" provider="gitee" repo="acme/demo" />
    );
    expect(html).toContain("进行中");
    expect(html).toContain("已拒绝");
    expect(html).toContain('data-provider="gitee"');
  });

  it("keeps GitHub tabs at open/closed/all", () => {
    const html = renderToStaticMarkup(
      <CodeHostIssuesBrowser channelId="ch_1" provider="github" repo="acme/demo" />
    );
    expect(html).not.toContain("进行中");
    expect(html).toContain("开放");
  });

  it("renders Gitee issues with bare keys, rawState chips, accurate closed styling, and comments", () => {
    const closedIssue = giteeIssue("ICK999", "closed", "已完成");
    const html = renderToStaticMarkup(
      <CodeHostIssuesBrowser
        channelId="ch_1"
        provider="gitee"
        repo="acme/demo"
        initialIssues={[...giteeListResponse.issues, closedIssue]}
        initialTotalCount={3}
        initialExpandedKey="I7UFD9"
        initialDetails={{
          I7UFD9: {
            data: {
              ...giteeListResponse.issues[0]!,
              body: "Detailed bug description",
              comments: [
                {
                  id: "c1",
                  author: "openharmony_ci",
                  isBot: true,
                  body: "CI passed",
                  createdAt: "2026-12-30T09:00:00Z",
                  url: "https://gitee.com/acme/demo/issues/I7UFD9#note_1",
                },
              ],
            },
          },
        }}
      />
    );
    expect(html).toContain(">I7UFD9<");
    expect(html).not.toContain("#I7UFD9");
    expect(html).toContain("待办的");
    // Closed issue with Chinese rawState must NOT be styled as open ("pass").
    expect(html).toMatch(/class="gh-pill bot">ICK999</);
    expect(html).toContain("Detailed bug description");
    expect(html).toContain("openharmony_ci");
    expect(html).toContain("CI passed");
    expect(html).toContain("机器人");
  });

  it("renders localized no-repo fallback mentioning the provider", () => {
    const html = renderToStaticMarkup(
      <CodeHostIssuesBrowser channelId="ch_1" provider="gitee" />
    );
    expect(html).toContain("Gitee");
    expect(html).toContain("未检测到");
  });
});
