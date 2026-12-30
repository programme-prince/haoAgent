import React, { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { readUserQuestions, type ApprovalRecord, type BotConfig, type OfferRecord, type PendingAsk } from "@haoagent/shared";
import { api, ApiError } from "../api.js";
import { IconChevronLeft, IconChevronRight, IconExternalLink } from "../icons.js";
import { IssueDraftCard } from "./IssueDraftCard.js";
import type { FeedbackDraft } from "./FeedbackDialog.js";
import { OfferPrompt } from "./OfferPrompt.js";
import { PrivateMemoryApprovalCard } from "./PrivateMemoryApprovalCard.js";
import { PromptCard } from "./PromptCard.js";
import { ToolApprovalPrompt } from "./ToolApprovalPrompt.js";
import { UserQuestionForm } from "./UserQuestionForm.js";
import {
  BrowserDownloadPromptCard,
  BrowserSecurityPromptCard,
  BrowserTakeoverPromptCard,
} from "./BrowserPromptCards.js";

function isSafeHttpUrl(raw?: string): boolean {
  if (!raw) return false;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

function CiFailurePrompt({ ask, onResolved }: { ask: PendingAsk; onResolved: () => void }) {
  const { t } = useTranslation("activity");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function dismiss() {
    setBusy(true);
    setError("");
    try {
      await api.answerNeedsYou(ask.askId, { decision: "dismiss" });
      onResolved();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) onResolved();
      else setError(err instanceof Error ? err.message : t("needsYou.staleError"));
    } finally {
      setBusy(false);
    }
  }

  const heading = t("needsYou.source.ci_failed");
  return (
    <PromptCard
      label={heading}
      heading={heading}
      error={error}
      secondaryAction={<button type="button" className="btn ghost xs" disabled={busy} onClick={() => void dismiss()}>{t("needsYou.dismiss")}</button>}
      actions={isSafeHttpUrl(ask.prUrl) && (
        <a className="btn primary xs" href={ask.prUrl} target="_blank" rel="noreferrer">
          {t("needsYou.viewPr")} <IconExternalLink size={12} />
        </a>
      )}
    >
      <strong className="question-detail">{ask.title}</strong>
      {ask.summary !== ask.title && <p className="question-detail">{ask.summary}</p>}
    </PromptCard>
  );
}

interface PromptEntry {
  id: string;
  channelId: string;
  card: ReactNode;
  unmountWhenHidden?: boolean;
}

export function ConversationPrompts({
  channelId, approvals, offers, botMap, mcpNames, refreshSignal, selectedId, onSelect,
  onApprovalResolved, onOfferResolved, onOpenFullEditor, onOpenSession, onFocusBrowserTab, onOpenBrowserImport,
}: {
  channelId: string;
  approvals: ApprovalRecord[];
  offers: OfferRecord[];
  botMap: ReadonlyMap<string, BotConfig>;
  mcpNames: ReadonlySet<string>;
  refreshSignal: number;
  selectedId: string;
  onSelect: (id: string) => void;
  onApprovalResolved: (id: string, notice?: string) => void;
  onOfferResolved: (id: string, notice?: string, refresh?: boolean) => void;
  onOpenFullEditor: (draft: FeedbackDraft) => void;
  onOpenSession: (channelId: string, promptId: string) => void;
  onFocusBrowserTab?: (tabId: string) => void;
  onOpenBrowserImport?: () => void;
}) {
  const { t } = useTranslation("chat");
  const [related, setRelated] = useState<{ channelId: string; asks: PendingAsk[] }>();
  const asks = related?.channelId === channelId ? related.asks : [];

  useEffect(() => {
    if (!channelId) return;
    let current = true;
    void api.listNeedsYou(channelId).then(({ asks }) => {
      if (current) setRelated({ channelId, asks });
    }).catch(() => {});
    return () => { current = false; };
  }, [channelId, refreshSignal]);

  const relatedApprovalIds = new Set(asks.filter(ask => ask.source !== "ci_failed").map(ask => ask.askId));
  const orderedApprovals = approvals.filter(approval => channelId && (
    approval.channelId === channelId || approval.originGroupChannelId === channelId || relatedApprovalIds.has(approval.id)
  )).sort((a, b) => Number(b.channelId === channelId) - Number(a.channelId === channelId) || a.createdAt.localeCompare(b.createdAt));
  const questions: PromptEntry[] = [];
  const privateMemory: PromptEntry[] = [];
  const tools: PromptEntry[] = [];
  const drafts: PromptEntry[] = [];
  const proposals: PromptEntry[] = [];

  for (const request of orderedApprovals) {
    const { id, channelId } = request;
    const botName = botMap.get(request.botId)?.name || request.botId;
    if (request.detail.toolName === "AskUserQuestion" || (request.actionType === "human_input" && readUserQuestions(request.detail.input).length > 0)) {
      questions.push({ id, channelId, card: <UserQuestionForm request={request} botName={botName} onResolved={onApprovalResolved} /> });
    } else if (request.actionType === "private_memory") {
      privateMemory.push({ id, channelId, unmountWhenHidden: true, card: (
        <PrivateMemoryApprovalCard approval={request} botName={botName} onResolved={onApprovalResolved} />
      ) });
    } else if (request.actionType === "browser_human_takeover") {
      tools.push({ id, channelId, card: (
        <BrowserTakeoverPromptCard
          approval={request}
          botName={botName}
          onResolved={onApprovalResolved}
          onFocusTab={onFocusBrowserTab}
          onOpenImport={onOpenBrowserImport}
        />
      ) });
    } else if (request.actionType === "browser_security_guard") {
      tools.push({ id, channelId, card: (
        <BrowserSecurityPromptCard approval={request} botName={botName} onResolved={onApprovalResolved} />
      ) });
    } else if (request.actionType === "browser_download_guard") {
      tools.push({ id, channelId, card: (
        <BrowserDownloadPromptCard approval={request} botName={botName} onResolved={onApprovalResolved} />
      ) });
    } else {
      tools.push({ id, channelId, card: <ToolApprovalPrompt approval={request} botName={botName} onResolved={onApprovalResolved} /> });
    }
  }

  for (const offer of [...offers].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    const botName = botMap.get(offer.botId)?.name || offer.botId;
    if (offer.kind === "draft_issue") {
      if (offer.channelId === channelId) drafts.push({ id: offer.id, channelId: offer.channelId, card: (
        <IssueDraftCard offer={offer} botName={botName} onResolved={onOfferResolved} onOpenFullEditor={onOpenFullEditor} />
      ) });
    } else {
      proposals.push({ id: offer.id, channelId: offer.channelId, card: (
        <OfferPrompt offer={offer} botName={botName} mcpNames={mcpNames} onResolved={onOfferResolved} />
      ) });
    }
  }

  const ciFailures = asks.filter(ask => ask.source === "ci_failed").map<PromptEntry>(ask => ({
    id: ask.askId, channelId: ask.channelId, card: <CiFailurePrompt ask={ask} onResolved={() => {
      setRelated(current => current && { ...current, asks: current.asks.filter(item => item.askId !== ask.askId) });
    }} />,
  }));
  const entries = [...questions, ...privateMemory, ...tools, ...drafts, ...proposals, ...ciFailures];
  if (entries.length === 0) return null;

  const activeIndex = Math.max(0, entries.findIndex(entry => entry.id === selectedId));
  const active = entries[activeIndex];
  const otherSession = active.channelId && active.channelId !== channelId;
  return (
    <>
      {(entries.length > 1 || otherSession) && (
        <nav className="prompt-queue" aria-label={t("prompts.queueAria")}>
          {otherSession && <button type="button" className="btn ghost xs" onClick={() => onOpenSession(active.channelId, active.id)}>
            {t("prompts.openSession")}
          </button>}
          {entries.length > 1 && (
            <div className="prompt-queue-nav">
              <button type="button" className="icon-btn" aria-label={t("prompts.previous")} onClick={() => {
                onSelect(entries[(activeIndex + entries.length - 1) % entries.length].id);
              }}><IconChevronLeft size={14} /></button>
              <span aria-live="polite">{t("prompts.position", { current: activeIndex + 1, total: entries.length })}</span>
              <button type="button" className="icon-btn" aria-label={t("prompts.next")} onClick={() => {
                onSelect(entries[(activeIndex + 1) % entries.length].id);
              }}><IconChevronRight size={14} /></button>
            </div>
          )}
        </nav>
      )}
      {entries.map(entry => {
        const content = (!entry.unmountWhenHidden || entry === active) && entry.card;
        return (
          <div key={entry.id} hidden={entry !== active} onFocusCapture={() => onSelect(entry.id)}>
            {tools.some(item => item.id === entry.id)
              ? <div data-onboarding-anchor="chat-approval-card">{content}</div>
              : content}
          </div>
        );
      })}
    </>
  );
}
