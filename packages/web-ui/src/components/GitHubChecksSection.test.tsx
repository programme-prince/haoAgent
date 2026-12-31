import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "i18next";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import zhGit from "../locales/zh-CN/git.json";
import enGit from "../locales/en-US/git.json";
import zhErrors from "../locales/zh-CN/errors.json";
import enErrors from "../locales/en-US/errors.json";
import { GitHubChecksSection } from "./GitHubChecksSection.js";

beforeAll(async () => {
  if (!i18n.isInitialized) {
    await i18n.init({
      lng: "zh-CN",
      resources: {
        "zh-CN": { git: zhGit, errors: zhErrors },
        "en-US": { git: enGit, errors: enErrors },
      },
      interpolation: { escapeValue: false },
    });
  } else {
    i18n.addResourceBundle("zh-CN", "git", zhGit, true, true);
    i18n.addResourceBundle("en-US", "git", enGit, true, true);
    i18n.addResourceBundle("zh-CN", "errors", zhErrors, true, true);
    i18n.addResourceBundle("en-US", "errors", enErrors, true, true);
  }
});

afterEach(async () => {
  if (i18n.language !== "zh-CN") {
    await i18n.changeLanguage("zh-CN");
  }
});

describe("GitHubChecksSection G5 capability fallback", () => {
  it("hides log view and renders 'View on Gitee' external link when checkLogs is false", async () => {
    const htmlZh = renderToStaticMarkup(
      <GitHubChecksSection
        channelId="ch_1"
        repo="acme/demo"
        prUrl="https://gitee.com/acme/demo/pulls/1"
        provider="gitee"
        capabilities={{ checkLogs: false }}
        checks={[
          {
            id: "101",
            name: "gitee-ci/build",
            kind: "check_run",
            status: "COMPLETED",
            conclusion: "FAILURE",
            detailsUrl: "https://gitee.com/acme/demo/builds/101",
            summary: "build failed",
          },
        ]}
      />
    );
    expect(htmlZh).toContain('data-check-logs="false"');
    expect(htmlZh).toContain('data-check-external="true"');
    expect(htmlZh).toContain(zhGit.pull.workbench.openCheckOnGitee);
    expect(htmlZh).toContain("https://gitee.com/acme/demo/builds/101");

    await i18n.changeLanguage("en-US");
    const htmlEn = renderToStaticMarkup(
      <GitHubChecksSection
        channelId="ch_1"
        repo="acme/demo"
        prUrl="https://gitee.com/acme/demo/pulls/1"
        provider="gitee"
        capabilities={{ checkLogs: false }}
        checks={[
          {
            id: "101",
            name: "gitee-ci/build",
            kind: "check_run",
            status: "COMPLETED",
            conclusion: "FAILURE",
            detailsUrl: "https://gitee.com/acme/demo/builds/101",
          },
        ]}
      />
    );
    expect(htmlEn).toContain(enGit.pull.workbench.openCheckOnGitee);
  });

  it("renders unsupported gate notice with help link when ciSupported is false", async () => {
    const htmlZh = renderToStaticMarkup(
      <GitHubChecksSection
        channelId="ch_1"
        repo="acme/demo"
        prUrl="https://gitee.com/acme/demo/pulls/1"
        provider="gitee"
        capabilities={{ checkLogs: false }}
        ciSupported={false}
        checks={[]}
      />
    );
    expect(htmlZh).toContain('data-ci-unsupported="true"');
    expect(htmlZh).toContain(zhGit.pull.workbench.ciGateNotConfigured);
    expect(htmlZh).toContain(zhGit.pull.workbench.ciGateHelpLink);

    await i18n.changeLanguage("en-US");
    const htmlEn = renderToStaticMarkup(
      <GitHubChecksSection
        channelId="ch_1"
        repo="acme/demo"
        prUrl="https://gitee.com/acme/demo/pulls/1"
        provider="gitee"
        capabilities={{ checkLogs: false }}
        ciSupported={false}
        checks={[]}
      />
    );
    expect(htmlEn).toContain(enGit.pull.workbench.ciGateNotConfigured);
    expect(htmlEn).toContain(enGit.pull.workbench.ciGateHelpLink);
  });

  it("renders nothing for GitHub empty checks when ciSupported is undefined (no false alarm)", () => {
    const html = renderToStaticMarkup(
      <GitHubChecksSection
        channelId="ch_1"
        repo="acme/demo"
        prUrl="https://github.com/acme/demo/pull/1"
        provider="github"
        capabilities={{ checkLogs: true }}
        checks={[]}
      />
    );
    expect(html).toBe("");
  });

  it("keeps GitHub external icon link when checkLogs is true", () => {
    const html = renderToStaticMarkup(
      <GitHubChecksSection
        channelId="ch_1"
        repo="acme/demo"
        prUrl="https://github.com/acme/demo/pull/1"
        provider="github"
        capabilities={{ checkLogs: true }}
        checks={[
          {
            id: "1",
            name: "ci/test",
            kind: "check_run",
            status: "COMPLETED",
            conclusion: "SUCCESS",
            detailsUrl: "https://github.com/acme/demo/runs/1",
          },
        ]}
      />
    );
    expect(html).toContain('data-check-logs="true"');
    expect(html).not.toContain('data-check-external="true"');
    expect(html).not.toContain(zhGit.pull.workbench.openCheckOnGitee);
    expect(html).toContain('title="在 GitHub 打开检查详情"');

    const giteeHtml = renderToStaticMarkup(
      <GitHubChecksSection
        channelId="ch_1"
        repo="acme/demo"
        prUrl="https://gitee.com/acme/demo/pulls/1"
        provider="gitee"
        capabilities={{ checkLogs: true }}
        checks={[
          {
            id: "2",
            name: "ci/test",
            kind: "check_run",
            status: "COMPLETED",
            conclusion: "SUCCESS",
            detailsUrl: "https://gitee.com/acme/demo/builds/2",
          },
        ]}
      />
    );
    expect(giteeHtml).toContain('title="在 Gitee 打开检查详情"');
    expect(giteeHtml).not.toContain("GitHub");
  });

  it("keeps zh-CN and en-US git.pull.workbench and errors.codeHost keys in sync", () => {
    const collectKeys = (obj: Record<string, unknown>, prefix = ""): string[] =>
      Object.entries(obj).flatMap(([k, v]) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? collectKeys(v as Record<string, unknown>, prefix ? `${prefix}.${k}` : k)
          : [prefix ? `${prefix}.${k}` : k]
      );
    expect(collectKeys(enGit.pull.workbench).sort()).toEqual(collectKeys(zhGit.pull.workbench).sort());
    expect(collectKeys(enErrors.codeHost).sort()).toEqual(collectKeys(zhErrors.codeHost).sort());
  });
});
