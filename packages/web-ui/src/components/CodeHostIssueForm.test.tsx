import { beforeAll, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "i18next";
import type { ChannelRecord, WorkItemRecord } from "@haoagent/shared";
import zhGit from "../locales/zh-CN/git.json";
import enGit from "../locales/en-US/git.json";
import { CodeHostIssueForm } from "./CodeHostIssueForm.js";

function makeChannel(): ChannelRecord {
  return {
    id: "ch_1",
    name: "Dev",
    type: "dm",
    masterBotId: "alpha",
    memberBotIds: ["alpha"],
    createdAt: "",
    updatedAt: "",
  } as unknown as ChannelRecord;
}

function makeItem(githubIssueUrl?: string): WorkItemRecord {
  return {
    id: "itm_1",
    channelId: "ch_1",
    ownerBotId: "alpha",
    title: "demo",
    description: "",
    doneMeans: "",
    status: "in_progress",
    waitingNote: "",
    questions: [],
    linkedDispatches: [],
    linkedUrls: [],
    version: 1,
    closeReason: "",
    createdAt: "",
    updatedAt: "",
    closedAt: "",
    ...(githubIssueUrl ? { githubIssueUrl } : {}),
  } as unknown as WorkItemRecord;
}

beforeAll(async () => {
  if (!i18n.isInitialized) {
    await i18n.init({
      lng: "zh-CN",
      resources: {
        "zh-CN": { git: zhGit, common: { cancel: "取消" } },
        "en-US": { git: enGit, common: { cancel: "Cancel" } },
      },
      interpolation: { escapeValue: false },
    });
  }
});

describe("CodeHostIssueForm", () => {
  it("defaults to GitHub branding", () => {
    const html = renderToStaticMarkup(
      <CodeHostIssueForm
        channel={makeChannel()}
        bots={[]}
        items={[makeItem()]}
        onImported={() => {}}
      />
    );
    expect(html).toContain("GitHub Issue");
    expect(html).toContain('data-provider="github"');
  });

  it("renders Gitee branding when the provider prop is gitee", () => {
    const html = renderToStaticMarkup(
      <CodeHostIssueForm
        channel={makeChannel()}
        provider="gitee"
        bots={[]}
        items={[makeItem()]}
        onImported={() => {}}
      />
    );
    expect(html).toContain("Gitee Issue");
    expect(html).toContain('data-provider="gitee"');
  });
});
