import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { BotConfig, OfferRecord } from "@haoagent/shared";
import { IssueDraftCard } from "./IssueDraftCard.js";

function makeOffer(id: string, title: string, body: string): OfferRecord {
  return {
    id,
    channelId: "ch_dm_bot1",
    botId: "bot1",
    kind: "draft_issue",
    title,
    summary: "反馈摘要",
    payload: { body },
    status: "pending",
    decisionNote: "",
    result: {},
    createdAt: "2026-12-22T00:00:00.000Z",
    decidedAt: "",
  };
}

describe("IssueDraftCard", () => {
  it("renders bottom AskUserQuestion-styled card with inline fields and GitHub action", () => {
    const botMap = new Map<string, BotConfig>([
      ["bot1", { id: "bot1", name: "浩总管" } as BotConfig],
    ]);
    const html = renderToStaticMarkup(
      <IssueDraftCard
        offers={[
          makeOffer("ofr_1", "群聊绑定项目建议", "### 复现步骤\n1. 新建群聊"),
          makeOffer("ofr_2", "另一个建议", "### 说明\n细节"),
        ]}
        botMap={botMap}
        onResolved={() => {}}
        onOpenFullEditor={() => {}}
      />
    );

    expect(html).toContain("user-question-form issue-draft-card");
    expect(html).toContain("浩总管 起草了产品反馈 Issue");
    expect(html).toContain("1 / 2");
    expect(html).toContain("群聊绑定项目建议");
    expect(html).toContain("复现步骤");
    expect(html).toContain("https://github.com/programme-prince/haoAgent/issues/new?");
    expect(html).toContain("完整编辑 / 附图");
    expect(html).toContain("忽略");
  });
});
