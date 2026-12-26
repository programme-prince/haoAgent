import React from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import type { ApprovalRecord, OfferRecord } from "@haoagent/shared";
import { describe, expect, it } from "vitest";
import { IssueDraftCard } from "./IssueDraftCard.js";
import { OfferPrompt } from "./OfferPrompt.js";
import { PrivateMemoryApprovalCard } from "./PrivateMemoryApprovalCard.js";
import { ToolApprovalPrompt } from "./ToolApprovalPrompt.js";
import { UserQuestionForm } from "./UserQuestionForm.js";

const createdAt = "2026-12-26T00:00:00.000Z";
const approval: ApprovalRecord = {
  id: "approval", traceId: "trace", channelId: "channel", botId: "bot", actionType: "command",
  summary: "Summary", detail: {}, status: "pending", decidedBy: "", decisionNote: "", createdAt, decidedAt: "",
};
const offer: OfferRecord = {
  id: "offer", channelId: "channel", botId: "bot", kind: "create_bot", title: "Proposal",
  summary: "Description", payload: {}, status: "pending", decisionNote: "", result: {}, createdAt, decidedAt: "",
};
const botName = "Test Bot";
const onResolved = () => {};

describe("AskUserQuestion prompt structure", () => {
  it.each([
    ["questions", <UserQuestionForm request={{ ...approval, detail: { input: { questions: [{ question: "Question", options: [] }] } } }}
      botName={botName} onResolved={onResolved} />],
    ["private memory", <PrivateMemoryApprovalCard approval={{ ...approval, actionType: "private_memory" }} botName={botName} onResolved={onResolved} />],
    ["tool approvals", <ToolApprovalPrompt approval={approval} botName={botName} onResolved={onResolved} />],
    ["issue drafts", <IssueDraftCard offer={{ ...offer, kind: "draft_issue" }} botName={botName} onResolved={onResolved} onOpenFullEditor={() => {}} />],
    ["creation proposals", <OfferPrompt offer={offer} botName={botName} onResolved={onResolved} mcpNames={new Set()} />],
  ])("uses the same heading, body and footer for %s", (_type, element) => {
    const markup = renderToStaticMarkup(element);
    expect(markup).toMatch(/class="user-question-form" aria-label="[^"]+"><div class="question-heading"/);
    expect(markup).toMatch(/class="question-heading".*class="question-body".*class="question-footer".*class="question-navigation"/);
    expect(markup).toMatch(/class="question-footer"><button[^>]*class="btn ghost xs"/);
    expect(markup).toMatch(/class="question-navigation">.*class="btn primary xs"/);
  });

  it("removes the legacy chat prompt styles and entry points", () => {
    const sources = ["../App.tsx", "../styles.css"].map(file => readFileSync(new URL(file, import.meta.url), "utf8"));
    for (const source of sources) expect(source).not.toMatch(/\b(?:offer-strip|composer-approval-card|needs-you-strip)\b/);
  });
});
