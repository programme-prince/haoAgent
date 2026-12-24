import type { MessageRecord } from "@haoagent/shared";
import { parseGroupMentions } from "@haoagent/shared/mentions";
import { afterAll, expect, it } from "vitest";
import { suggestContinuation } from "./composer-completion.js";
import { i18n, initI18n } from "./i18n/index.js";

const initialLocale = initI18n();
afterAll(async () => { await i18n.changeLanguage(initialLocale); });

function botReply(content: string): MessageRecord {
  return {
    id: "message", channelId: "channel", traceId: "trace", parentMessageId: null,
    senderType: "bot", senderBotId: "bot", targetBotId: null, hopDepth: 0,
    content, thought: "", toolCalls: [], attachments: [], status: "done", sourceGateway: "desktop",
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  };
}

it("offers an English next step and all-member mention in the English UI", async () => {
  await i18n.changeLanguage("en-US");
  expect(suggestContinuation("Help me ", [botReply("Next step: review the changes.")])).toBe("review the changes");
  expect(i18n.t("chat:mention.allTag")).toBe("@everyone");
  expect(parseGroupMentions(i18n.t("chat:mention.allTag"), [])).toEqual(["all"]);
});

it("retains Chinese completion and all-member mention behavior", async () => {
  await i18n.changeLanguage("zh-CN");
  expect(suggestContinuation("帮我", [botReply("下一步：验证改动。")])).toBe("验证改动");
  expect(i18n.t("chat:mention.allTag")).toBe("@所有人");
  expect(parseGroupMentions(i18n.t("chat:mention.allTag"), [])).toEqual(["all"]);
});
