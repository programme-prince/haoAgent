import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  parseLegacyInjectedUserPrompt,
  type AgentHistoryTranscript,
  type ChannelRecord,
  type ExternalAgentName,
} from "@haoagent/shared";
import { api } from "../api.js";
import { MarkdownContent } from "./MarkdownContent.js";
import "./linked-history.css";

type LinkedHistory = NonNullable<ChannelRecord["session"]>["linkedHistory"];
type HistoryMessage = AgentHistoryTranscript["messages"][number];

const AGENT_LABELS: Record<ExternalAgentName, string> = {
  codex: "Codex",
  claude: "Claude Code",
  opencode: "OpenCode",
  pi: "Pi",
  dsh: "DeepSeek Harness",
  antigravity: "Antigravity CLI",
};

type RenderItem =
  | { kind: "user" | "assistant"; content: string }
  | { kind: "tool"; items: string[] };

function groupMessages(messages: HistoryMessage[]): RenderItem[] {
  const items: RenderItem[] = [];
  for (const message of messages) {
    if (message.role === "tool") {
      const last = items.at(-1);
      if (last?.kind === "tool") last.items.push(message.content);
      else items.push({ kind: "tool", items: [message.content] });
    } else {
      items.push({ kind: message.role, content: message.content });
    }
  }
  return items;
}

function legacyFiltered(messages: HistoryMessage[], firstLocalMessageAt: string | undefined) {
  if (!firstLocalMessageAt) return messages;
  const cutoff = Date.parse(firstLocalMessageAt);
  if (!Number.isFinite(cutoff)) return messages;
  return messages.filter((message) => {
    if (!message.createdAt) return true;
    const time = Date.parse(message.createdAt);
    return !Number.isFinite(time) || time < cutoff;
  });
}

/**
 * Read-only prefix of the original Harness transcript shown in a resumed
 * haoAgent channel. Only messages up to the link-time watermark are requested,
 * so turns written back to the native file after resuming never duplicate the
 * local haoAgent messages below.
 */
export function LinkedHistoryTranscript({ channelId, history, hasLocalMessages, firstLocalMessageAt }: {
  channelId: string;
  history: NonNullable<LinkedHistory>;
  hasLocalMessages: boolean;
  firstLocalMessageAt?: string;
}) {
  const { t } = useTranslation("common");
  const rootRef = useRef<HTMLDivElement>(null);
  const earlierControllerRef = useRef<AbortController | null>(null);
  const legacyCutoffRef = useRef<string | undefined>(firstLocalMessageAt);
  const [messages, setMessages] = useState<HistoryMessage[]>([]);
  const [nextBefore, setNextBefore] = useState<number | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const agentLabel = AGENT_LABELS[history.agent];
  const legacy = history.cutoffMessageCount === undefined;
  const nothingToLoad = history.cutoffMessageCount === 0;
  if (legacy && legacyCutoffRef.current === undefined && firstLocalMessageAt) {
    legacyCutoffRef.current = firstLocalMessageAt;
  }

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    earlierControllerRef.current?.abort();
    earlierControllerRef.current = null;
    legacyCutoffRef.current = legacy ? firstLocalMessageAt : undefined;
    setMessages([]);
    setNextBefore(undefined);
    setError("");
    setLoaded(false);
    setLoadingEarlier(false);
    setLoading(!nothingToLoad);
    if (nothingToLoad) {
      setLoaded(true);
      return () => controller.abort();
    }
    const request = legacy
      ? api.agentHistoryMessages(history.id, signal)
      : api.agentHistoryMessages(history.id, signal, history.cutoffMessageCount);
    void request.then((page) => {
      if (signal.aborted) return;
      setMessages(page.messages);
      setNextBefore(page.nextBefore);
      setLoaded(true);
      setLoading(false);
    }).catch((err: unknown) => {
      if (signal.aborted) return;
      setError(err instanceof Error ? err.message : String(err));
      setLoaded(true);
      setLoading(false);
    });
    return () => {
      controller.abort();
      earlierControllerRef.current?.abort();
      earlierControllerRef.current = null;
    };
  }, [history.id, history.cutoffMessageCount, legacy, nothingToLoad]);

  useEffect(() => {
    if (!loaded || hasLocalMessages) return;
    const scroller = rootRef.current?.closest(".canvas-scroll");
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  }, [loaded, hasLocalMessages, channelId]);

  async function loadEarlier() {
    if (nextBefore === undefined || loadingEarlier) return;
    earlierControllerRef.current?.abort();
    const controller = new AbortController();
    earlierControllerRef.current = controller;
    setError("");
    setLoadingEarlier(true);
    try {
      const page = await api.agentHistoryMessages(history.id, controller.signal, nextBefore);
      if (controller.signal.aborted) return;
      setMessages((current) => [...page.messages, ...current]);
      setNextBefore(page.nextBefore);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (earlierControllerRef.current === controller) {
        earlierControllerRef.current = null;
        setLoadingEarlier(false);
      }
    }
  }

  const visibleMessages = useMemo(
    () => (legacy ? legacyFiltered(messages, legacyCutoffRef.current ?? firstLocalMessageAt) : messages),
    [legacy, messages, firstLocalMessageAt],
  );
  const items = useMemo(() => groupMessages(visibleMessages), [visibleMessages]);
  return (
    <div className="linked-history" ref={rootRef}>
      <div className="linked-history-banner">{t("linkedHistory.banner", { agent: agentLabel })}</div>
      {loading && <p className="linked-history-note" role="status">{t("linkedHistory.loading", { agent: agentLabel })}</p>}
      {error && (
        <p className="linked-history-alert" role="alert">
          {t("linkedHistory.unavailable", { agent: agentLabel, reason: error })}
        </p>
      )}
      {!loading && !error && loaded && visibleMessages.length === 0 && (
        <p className="linked-history-note">{t("linkedHistory.empty", { agent: agentLabel })}</p>
      )}
      {nextBefore !== undefined && !loading && (
        <div className="linked-history-load-earlier">
          <button type="button" className="btn xs" disabled={loadingEarlier} onClick={() => void loadEarlier()}>
            {t("linkedHistory.loadEarlier")}
          </button>
        </div>
      )}
      {items.map((item, index) => {
        if (item.kind === "tool") {
          return (
            <details key={index} className="linked-history-tools">
              <summary>{t("linkedHistory.toolGroup", { count: item.items.length })}</summary>
              <ul>
                {item.items.map((content, toolIndex) => <li key={toolIndex}>{content}</li>)}
              </ul>
            </details>
          );
        }
        if (item.kind === "user") {
          const parsed = parseLegacyInjectedUserPrompt(item.content);
          if (parsed) {
            const summaryLabel = parsed.headings.length > 0
              ? t("linkedHistory.injectedContext", { count: parsed.headings.length })
              : t("linkedHistory.injectedContextSimple");
            return (
              <React.Fragment key={index}>
                <details className="linked-history-injected">
                  <summary>{summaryLabel}</summary>
                  <pre className="linked-history-injected-pre">{parsed.injectedPrefix}</pre>
                </details>
                <div className="msg-row user linked-history-msg">
                  <div className="msg-user-bubble">
                    <MarkdownContent content={parsed.userPrompt} preserveLineBreaks className="md-body-user" />
                  </div>
                </div>
              </React.Fragment>
            );
          }
          return (
            <div key={index} className="msg-row user linked-history-msg">
              <div className="msg-user-bubble">
                <MarkdownContent content={item.content} preserveLineBreaks className="md-body-user" />
              </div>
            </div>
          );
        }
        return (
          <div key={index} className="msg-row bot linked-history-msg">
            <div className="msg-bot-wrap">
              <div className="msg-bot-body">
                <MarkdownContent content={item.content} />
              </div>
            </div>
          </div>
        );
      })}
      {loaded && !error && (
        <div className="linked-history-divider">
          <span>{t(hasLocalMessages ? "linkedHistory.dividerContinued" : "linkedHistory.dividerEmpty", { agent: agentLabel })}</span>
        </div>
      )}
    </div>
  );
}
