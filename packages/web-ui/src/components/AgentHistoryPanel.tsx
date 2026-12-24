import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  AgentHistoryList,
  AgentHistoryScope,
  AgentHistoryTranscript,
  ChannelRecord,
  ExternalAgentName,
  ExternalAgentSessionRecord,
  ProjectRecord,
} from "@haoagent/shared";
import { api } from "../api.js";
import { useLocale } from "../i18n/language-prefs.js";
import { formatDateTime, formatNumber } from "../i18n/format.js";
import { IconChevronDown, IconChevronRight, IconCopy, IconRefresh, IconSearch } from "../icons.js";
import { FormSelect } from "./InspectorSelect.js";
import "./agent-history.css";

const AGENT_LABELS: Record<ExternalAgentName, string> = {
  codex: "Codex",
  claude: "Claude Code",
  opencode: "OpenCode",
};

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function useRequestLifetime(): React.RefObject<AbortController | null> {
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => {
      controller.abort();
      lifetime.current = null;
    };
  }, []);
  return lifetime;
}

interface Props {
  project: ProjectRecord;
  worktreePath?: string;
  worktreeBranch?: string;
  botId?: string;
  onOpenChannel: (id: string) => Promise<void>;
  onRestored: (channel: ChannelRecord) => void;
  onToast: (message: string) => void;
}

export function AgentHistoryPanel(props: Props) {
  const { t } = useTranslation("inspector");
  const locale = useLocale();
  const projectId = props.project.id;
  const [scope, setScope] = useState<AgentHistoryScope>(props.worktreePath ? "worktree" : "project");
  const [query, setQuery] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [agent, setAgent] = useState<ExternalAgentName | "">("");
  const [restorable, setRestorable] = useState(false);
  const [linked, setLinked] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [revision, reload] = React.useReducer((current: number) => current + 1, 0);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const lifetime = useRequestLifetime();
  const pageRequest = useRef<AbortController | null>(null);
  const filters = useMemo(() => ({
    scope,
    worktreePath: scope === "worktree" ? props.worktreePath : undefined,
    query: submittedQuery,
    agent: agent || undefined,
    restorable,
    linked,
  }), [scope, props.worktreePath, submittedQuery, agent, restorable, linked]);
  const [result, setResult] = useState<{ filters: typeof filters; data?: AgentHistoryList; error?: string }>();
  const current = result?.filters === filters ? result : undefined;
  const data = current?.data;
  const remote = Boolean(props.project.hostId) || data?.remote;
  const scanning = data?.scan.status === "scanning";
  const status = data?.scan.status;

  useEffect(() => {
    const timer = window.setTimeout(() => setSubmittedQuery(query.trim()), 220);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    pageRequest.current = controller;
    let pollTimer: number | undefined;
    setLoadingMore(false);
    setResult((previous) => previous?.filters === filters ? previous : undefined);
    const load = async () => {
      try {
        const data = await api.listAgentHistory(projectId, filters, signal);
        if (signal.aborted) return;
        setResult({ filters, data });
        if (data.scan.status === "scanning") pollTimer = window.setTimeout(() => void load(), 900);
      } catch (error) {
        if (!signal.aborted) {
          setResult((previous) => ({
            filters,
            data: previous?.filters === filters ? previous.data : undefined,
            error: errorMessage(error, t("agentHistory.listError")),
          }));
        }
      }
    };
    void load();
    return () => {
      controller.abort();
      window.clearTimeout(pollTimer);
    };
  }, [filters, projectId, revision, t]);

  async function refresh() {
    const signal = lifetime.current?.signal;
    if (!signal || refreshing) return;
    setRefreshing(true);
    setRefreshError("");
    try {
      await api.scanAgentHistory(projectId, { scope, worktreePath: filters.worktreePath }, signal);
      if (!signal.aborted) reload();
    } catch (error) {
      if (!signal.aborted) setRefreshError(errorMessage(error, t("agentHistory.scanError")));
    } finally {
      if (!signal.aborted) setRefreshing(false);
    }
  }

  async function loadMore() {
    const signal = pageRequest.current?.signal;
    if (!signal || !data?.nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await api.listAgentHistory(projectId, filters, signal, data.nextCursor);
      if (!signal.aborted) {
        const known = new Set(data.sessions.map((session) => session.id));
        setResult({ filters, data: { ...next, sessions: [...data.sessions, ...next.sessions.filter((session) => !known.has(session.id))] } });
      }
    } catch (error) {
      if (!signal.aborted) setResult({ filters, data, error: errorMessage(error, t("agentHistory.listError")) });
    } finally {
      if (!signal.aborted) setLoadingMore(false);
    }
  }

  const refreshTime = data?.scan.finishedAt ? formatDateTime(data.scan.finishedAt, locale) : "";
  const filterActive = Boolean(submittedQuery || agent || restorable || linked);
  const projectLabel = props.worktreeBranch ? `${props.project.name} · ${props.worktreeBranch}` : props.project.name;
  const loading = !current || query.trim() !== submittedQuery;
  return (
    <section className="agent-history" role="tabpanel" aria-label={t("agentHistory.title")}>
      <header className="agent-history-header">
        <div>
          <h2>{t("agentHistory.title")}</h2>
          <p className="agent-history-project" title={projectLabel}>{projectLabel}</p>
        </div>
        {!remote && (
          <button
            type="button"
            className="ins-icon-btn agent-history-refresh"
            aria-label={t("agentHistory.refresh")}
            title={t("agentHistory.refresh")}
            disabled={refreshing || (scanning && !current?.error)}
            onClick={() => void refresh()}
          >
            <IconRefresh size={15} />
          </button>
        )}
      </header>
      {remote ? (
        <p className="agent-history-note">{t("agentHistory.remote")}</p>
      ) : (
        <>
          <div className="agent-history-scope" role="group" aria-label={t("agentHistory.scopeLabel")}>
            {(["worktree", "project", "all"] as const).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={scope === value}
                disabled={value === "worktree" && !props.worktreePath}
                title={value === "worktree" && !props.worktreePath ? t("agentHistory.noWorktree") : undefined}
                onClick={() => { setExpanded(null); setScope(value); }}
              >
                {t(`agentHistory.scope.${value}`)}
              </button>
            ))}
          </div>
          <div className="agent-history-search">
            <IconSearch size={14} />
            <input
              type="search"
              aria-label={t("agentHistory.search")}
              placeholder={t("agentHistory.search")}
              value={query}
              maxLength={200}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <div className="agent-history-filters">
            <FormSelect
              className="agent-history-agent"
              size="sm"
              value={agent}
              ariaLabel={t("agentHistory.agentFilter")}
              options={[
                { value: "", label: t("agentHistory.allAgents") },
                ...Object.entries(AGENT_LABELS).map(([value, label]) => ({ value, label })),
              ]}
              onChange={(value) => setAgent(value as ExternalAgentName | "")}
            />
            <button type="button" aria-pressed={restorable} onClick={() => setRestorable(!restorable)}>
              {t("agentHistory.restorableFilter")}
            </button>
            <button type="button" aria-pressed={linked} onClick={() => setLinked(!linked)}>
              {t("agentHistory.linkedFilter")}
            </button>
          </div>
          <div className="agent-history-status" role="status">
            {refreshing && !scanning && <p>{t("agentHistory.starting")}</p>}
            {scanning && (
              <p>{t("agentHistory.scanning", { files: data.scan.filesSeen, sessions: data.scan.sessionsSeen })}</p>
            )}
            {refreshTime && !scanning && <p>{t("agentHistory.lastRefresh", { time: refreshTime })}</p>}
            {data?.scan.status === "partial" && (
              <div className="agent-history-warning">
                <p>{t("agentHistory.partial", { count: data.scan.errors })}</p>
                {data.scan.agentErrors?.map(({ agent, errors }) => (
                  <p key={agent}>{t("agentHistory.agentErrors", { agent: AGENT_LABELS[agent], count: errors })}</p>
                ))}
              </div>
            )}
            {!data && !current?.error && <p>{t("agentHistory.loading")}</p>}
            {data && loading && <p>{t("agentHistory.searching")}</p>}
          </div>
          {refreshError && <p className="agent-history-error" role="alert">{refreshError}</p>}
          {current?.error && <p className="agent-history-error" role="alert">{current.error}</p>}
          {!loading && data && (
            <div className="agent-history-results" aria-busy={loadingMore}>
              {!data.sessions.length && (status === "idle" ? (
                <div className="agent-history-note">
                  <p>{t("agentHistory.unscanned")}</p>
                  <button type="button" className="agent-history-button" disabled={refreshing} onClick={() => void refresh()}>
                    {t("agentHistory.scan")}
                  </button>
                </div>
              ) : !scanning && (
                <p className="agent-history-note">{t(filterActive ? "agentHistory.noMatch" : "agentHistory.empty")}</p>
              ))}
              {data.sessions.map((session) => (
                <SessionCard
                  key={session.id}
                  session={session}
                  props={props}
                  expanded={expanded === session.id}
                  onToggle={() => setExpanded((current) => current === session.id ? null : session.id)}
                  onCacheCleared={() => { setExpanded(null); reload(); }}
                  onRestored={(channel) => {
                    setResult((previous) => previous?.data ? {
                      ...previous,
                      data: {
                        ...previous.data,
                        sessions: previous.data.sessions.map((item) => item.id === session.id
                          ? { ...item, linkedChannelId: channel.id }
                          : item),
                      },
                    } : previous);
                    props.onRestored(channel);
                  }}
                />
              ))}
              {data.nextCursor && !scanning && (
                <button type="button" className="agent-history-button agent-history-more" disabled={loadingMore} onClick={() => void loadMore()}>
                  {t(loadingMore ? "agentHistory.loading" : "agentHistory.moreSessions")}
                </button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function SessionCard({ session, props, expanded, onToggle, onCacheCleared, onRestored }: {
  session: ExternalAgentSessionRecord;
  props: Props;
  expanded: boolean;
  onToggle: () => void;
  onCacheCleared: () => void;
  onRestored: (channel: ChannelRecord) => void;
}) {
  const { t } = useTranslation("inspector");
  const locale = useLocale();
  const id = useId();
  const status = session.sourceState === "indexed"
    ? session.supportsNativeResume ? "restorable" : "readOnly"
    : session.sourceState;
  const place = [session.worktreeBranch, session.cwd].filter(Boolean).join(" · ");
  const messagePreview = session.lastMessagePreview || session.firstPrompt;
  const updatedAt = formatDateTime(session.updatedAt, locale);
  return (
    <article className="agent-history-session">
      <button type="button" className="agent-history-row" aria-expanded={expanded} aria-controls={expanded ? id : undefined} onClick={onToggle}>
        <span className="agent-history-row-title">
          {expanded ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
          <strong>{session.title || t("agentHistory.untitled")}</strong>
        </span>
        <span className="agent-history-meta">
          <span>{AGENT_LABELS[session.agent]}</span>
          <span className={`agent-history-badge is-${status}`}>{t(`agentHistory.state.${status}`)}</span>
          {session.linkedChannelId && <span className="agent-history-badge is-linked">{t("agentHistory.state.linked")}</span>}
        </span>
        {messagePreview && <span className="agent-history-summary">{messagePreview}</span>}
        <span className="agent-history-meta">
          <span>{t("agentHistory.messages", { count: session.messageCount })}</span>
          {session.totalTokens !== undefined && (
            <span>{t("agentHistory.tokens", { count: formatNumber(session.totalTokens, locale) })}</span>
          )}
          {updatedAt && <time dateTime={session.updatedAt}>{updatedAt}</time>}
        </span>
        {place && <span className="agent-history-path" title={place}>{place}</span>}
      </button>
      {expanded && (
        <SessionDetails id={id} session={session} props={props} onCacheCleared={onCacheCleared} onRestored={onRestored} />
      )}
    </article>
  );
}

function SessionDetails({ id, session, props, onCacheCleared, onRestored }: {
  id: string;
  session: ExternalAgentSessionRecord;
  props: Props;
  onCacheCleared: () => void;
  onRestored: (channel: ChannelRecord) => void;
}) {
  const { t } = useTranslation("inspector");
  const [pages, setPages] = useState<AgentHistoryTranscript[]>([]);
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [action, setAction] = useState<"restore" | "open" | "cache" | null>(null);
  const lifetime = useRequestLifetime();
  const sourceAvailable = session.sourceState === "indexed";
  const before = pages[0]?.nextBefore;

  useEffect(() => {
    if (!sourceAvailable) return;
    const controller = new AbortController();
    const { signal } = controller;
    setPages([]);
    setReading(true);
    setReadError("");
    void api.agentHistoryMessages(session.id, signal)
      .then((page) => { if (!signal.aborted) setPages([page]); })
      .catch((error) => {
        if (!signal.aborted) setReadError(errorMessage(error, t("agentHistory.transcriptError")));
      })
      .finally(() => { if (!signal.aborted) setReading(false); });
    return () => controller.abort();
  }, [session.id, sourceAvailable, t]);

  async function loadEarlier() {
    const signal = lifetime.current?.signal;
    if (!signal || reading || before === undefined) return;
    setReading(true);
    setReadError("");
    try {
      const page = await api.agentHistoryMessages(session.id, signal, before);
      if (!signal.aborted) setPages((current) => [page, ...current]);
    } catch (error) {
      if (!signal.aborted) setReadError(errorMessage(error, t("agentHistory.transcriptError")));
    } finally {
      if (!signal.aborted) setReading(false);
    }
  }

  async function restore(worktreePath?: string) {
    const signal = lifetime.current?.signal;
    if (!signal || !props.botId || action) return;
    setActionError("");
    setAction("restore");
    try {
      const { channel } = await api.restoreAgentHistory(session.id, { projectId: props.project.id, botId: props.botId, worktreePath }, signal);
      if (!signal.aborted) {
        onRestored(channel);
        props.onToast(t("agentHistory.restored"));
      }
    } catch (error) {
      if (!signal.aborted) setActionError(errorMessage(error, t("agentHistory.restoreError")));
    } finally {
      if (!signal.aborted) setAction(null);
    }
  }

  async function clearCache() {
    const signal = lifetime.current?.signal;
    if (!signal || action) return;
    setActionError("");
    setAction("cache");
    try {
      await api.clearAgentHistoryCache(session.id, signal);
      if (!signal.aborted) {
        props.onToast(t("agentHistory.cacheCleared"));
        onCacheCleared();
      }
    } catch (error) {
      if (!signal.aborted) setActionError(errorMessage(error, t("agentHistory.cacheError")));
    } finally {
      if (!signal.aborted) setAction(null);
    }
  }

  async function openLinked() {
    if (!session.linkedChannelId || action) return;
    setActionError("");
    setAction("open");
    try {
      await props.onOpenChannel(session.linkedChannelId);
    } catch (error) {
      setActionError(errorMessage(error, t("agentHistory.openError")));
    } finally {
      setAction(null);
    }
  }

  async function copyId() {
    setActionError("");
    try {
      await navigator.clipboard.writeText(session.providerSessionId);
      props.onToast(t("agentHistory.copied"));
    } catch {
      setActionError(t("agentHistory.copyError"));
    }
  }

  const differentProject = props.project.id !== session.projectId;
  const restoreBlocked = !sourceAvailable || !session.supportsNativeResume || differentProject || !props.botId;
  const matchesWorktree = session.worktreePath && (session.worktreePath === props.worktreePath
    || (session.worktreeBranch && session.worktreeBranch === props.worktreeBranch));
  const currentWorktree = matchesWorktree ? props.worktreePath : undefined;
  const hasMessages = pages.some((page) => page.messages.length > 0);
  return (
    <div className="agent-history-detail" id={id}>
      <p className="agent-history-muted">{t("agentHistory.transcript", { agent: AGENT_LABELS[session.agent] })}</p>
      {session.sourceState !== "indexed" && (
        <p className="agent-history-warning">{t(`agentHistory.source.${session.sourceState}`)}</p>
      )}
      {session.firstPrompt && (
        <div className="agent-history-first-prompt">
          <p className="agent-history-transcript-role">{t("agentHistory.firstPrompt")}</p>
          <p>{session.firstPrompt}</p>
        </div>
      )}
      {before !== undefined && sourceAvailable && (
        <button type="button" className="agent-history-button" disabled={reading} onClick={() => void loadEarlier()}>
          {t("agentHistory.moreMessages")}
        </button>
      )}
      {sourceAvailable && (
        <>
          {reading && <p className="agent-history-muted" role="status">{t("agentHistory.loading")}</p>}
          {readError && <p className="agent-history-error" role="alert">{readError}</p>}
          {pages.length > 0 && !hasMessages && <p className="agent-history-muted">{t("agentHistory.noMessages")}</p>}
          {hasMessages && (
            <ol className="agent-history-transcript" aria-busy={reading}>
              {pages.map((page) => page.messages.map((message, index) => (
                <li key={`${page.nextBefore ?? 0}:${index}`}>
                  {message.role === "tool" ? (
                    <details>
                      <summary>{t("agentHistory.role.tool")}</summary>
                      <p>{message.content}</p>
                    </details>
                  ) : (
                    <>
                      <span className="agent-history-transcript-role">{t(`agentHistory.role.${message.role}`)}</span>
                      <p>{message.content}</p>
                    </>
                  )}
                </li>
              )))}
            </ol>
          )}
        </>
      )}
      {actionError && <p className="agent-history-error" role="alert">{actionError}</p>}
      {differentProject && !session.linkedChannelId && sourceAvailable && (
        <p className="agent-history-muted">
          {t(session.projectId ? "agentHistory.otherProject" : "agentHistory.noProject")}
        </p>
      )}
      {!props.botId && !differentProject && !session.linkedChannelId && session.supportsNativeResume && (
        <p className="agent-history-muted">{t("agentHistory.noBot")}</p>
      )}
      <div className="agent-history-actions">
        {session.linkedChannelId ? (
          <button
            type="button" className="agent-history-button is-primary"
            disabled={action !== null}
            onClick={() => void openLinked()}
          >
            {t("agentHistory.openLinked")}
          </button>
        ) : (
          <>
            <button type="button" className="agent-history-button is-primary" disabled={restoreBlocked || action !== null} onClick={() => void restore()}>
              {t(action === "restore" ? "agentHistory.restoring" : "agentHistory.restore")}
            </button>
            {currentWorktree && !restoreBlocked && (
              <button type="button" className="agent-history-button" disabled={action !== null} onClick={() => void restore(currentWorktree)}>
                {t("agentHistory.restoreWorktree")}
              </button>
            )}
          </>
        )}
        <button
          type="button"
          className="agent-history-button"
          onClick={() => void copyId()}
        >
          <IconCopy size={13} />
          {t("agentHistory.copyId")}
        </button>
        <button type="button" className="agent-history-button" disabled={action !== null} onClick={() => void clearCache()}>
          {t("agentHistory.clearCache")}
        </button>
      </div>
    </div>
  );
}
