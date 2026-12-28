import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type {
  AgentHistoryList,
  AgentHistoryLocation,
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
import {
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconFile,
  IconFolder,
  IconLink,
  IconMoreHorizontal,
  IconRefresh,
  IconSearch,
  IconTerminal,
  IconTrash,
  RuntimeBrandIcon,
} from "../icons.js";

type DesktopWindowBridge = Window & {
  __HAOAGENT_REVEAL_FILE__?: (filePath: string) => Promise<void>;
  __HAOAGENT_OPEN_WORKSPACE__?: (dirPath: string) => Promise<void>;
};

function getDesktopBridge(): DesktopWindowBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return window as DesktopWindowBridge;
}
import { FormSelect } from "./InspectorSelect.js";
import "./agent-history.css";

const AGENT_LABELS: Record<ExternalAgentName, string> = {
  codex: "Codex",
  claude: "Claude Code",
  opencode: "OpenCode",
  pi: "Pi",
  dsh: "DeepSeek Harness",
  antigravity: "Antigravity CLI",
};

const AGENT_BRAND_ICONS: Record<ExternalAgentName, string> = {
  codex: "codex-app",
  claude: "claude-sdk",
  opencode: "opencode",
  pi: "pi",
  dsh: "dsh",
  antigravity: "antigravity",
};

type SessionAction = "restore" | "open" | "cache" | null;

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
  onOpenTerminal?: (session: ExternalAgentSessionRecord) => void;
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
  const location = useMemo(() => ({
    projectId, scope, worktreePath: scope === "worktree" ? props.worktreePath : undefined,
  }), [projectId, scope, props.worktreePath]);
  const filters = useMemo(() => ({
    ...location,
    query: submittedQuery,
    agent: agent || undefined,
    restorable,
    linked,
  }), [location, submittedQuery, agent, restorable, linked]);
  const [result, setResult] = useState<{ filters: typeof filters; data?: AgentHistoryList; error?: string }>();
  const current = result?.filters === filters ? result : undefined;
  const data = current?.data;
  const remote = Boolean(props.project.hostId) || Boolean(data?.remote);
  const remoteOffline = data?.remoteStatus === "host_offline" || data?.remoteStatus === "remote_offline";
  const remoteError = data?.remoteStatus === "error";
  const remoteReaderUnavailable = data?.remoteStatus === "reader_unavailable";
  const unsupportedRemoteAgent = remote && (agent === "opencode" || agent === "antigravity");
  const showRemoteUnsupported = remote && data && !data.remoteStatus && data.sessions.length === 0;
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
      const { scan } = await api.scanAgentHistory(projectId, { scope, worktreePath: filters.worktreePath }, signal);
      if (!signal.aborted && scan.remoteStatus === "error") setRefreshError(t("agentHistory.scanError"));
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
      </header>
      {refreshError && !remoteOffline && !remoteError && !remoteReaderUnavailable && <p className="agent-history-error" role="alert">{refreshError}</p>}
      {remoteOffline ? (
        <div className="agent-history-note" role="status">
          <p>{t("agentHistory.remoteOffline")}</p>
          {data?.hostError && <p className="agent-history-muted">{data.hostError}</p>}
          <div className="agent-history-offline-actions">
            <button type="button" className="agent-history-button" disabled title={t("agentHistory.remoteOffline")}>
              {t("agentHistory.restore")}
            </button>
            <button type="button" className="agent-history-button" disabled title={t("agentHistory.remoteOffline")}>
              {t("agentHistory.restoreTerminal")}
            </button>
          </div>
        </div>
      ) : remoteError || remoteReaderUnavailable ? (
        <p className="agent-history-error" role="alert">{t(remoteReaderUnavailable ? "agentHistory.remoteReaderUnavailable" : "agentHistory.remoteError")}</p>
      ) : showRemoteUnsupported ? (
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
                <p className="agent-history-note">{t(unsupportedRemoteAgent ? "agentHistory.remoteAgentUnsupported"
                  : filterActive ? "agentHistory.noMatch" : "agentHistory.empty")}</p>
              ))}
              {data.sessions.map((session) => (
                <SessionCard
                  key={session.id}
                  session={session}
                  props={props}
                  location={location}
                  revision={revision}
                  remoteProject={remote}
                  expanded={expanded === session.id}
                  onToggle={() => setExpanded((current) => current === session.id ? null : session.id)}
                  onCacheCleared={() => { setExpanded(null); reload(); }}
                  onLinkedOpened={() => {
                    setResult((previous) => previous?.data ? {
                      ...previous,
                      data: {
                        ...previous.data,
                        sessions: previous.data.sessions.map((item) => item.id === session.id
                          ? { ...item, linkedChannelArchived: undefined }
                          : item),
                      },
                    } : previous);
                  }}
                  onRestored={(channel) => {
                    setResult((previous) => previous?.data ? {
                      ...previous,
                      data: {
                        ...previous.data,
                        sessions: previous.data.sessions.map((item) => item.id === session.id
                          ? { ...item, linkedChannelId: channel.id, linkedChannelArchived: undefined }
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

function SessionCard({ session, props, location, revision, remoteProject, expanded, onToggle, onCacheCleared, onLinkedOpened, onRestored }: {
  session: ExternalAgentSessionRecord;
  props: Props;
  location: AgentHistoryLocation;
  revision: number;
  remoteProject?: boolean;
  expanded: boolean;
  onToggle: () => void;
  onCacheCleared: () => void;
  onLinkedOpened: () => void;
  onRestored: (channel: ChannelRecord) => void;
}) {
  const { t } = useTranslation("inspector");
  const locale = useLocale();
  const id = useId();
  const [actionError, setActionError] = useState("");
  const [action, setAction] = useState<SessionAction>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const lifetime = useRequestLifetime();
  const status = session.sourceState === "indexed"
    ? session.supportsNativeResume ? "restorable" : "readOnly"
    : session.sourceState;
  const place = [session.worktreeBranch, session.cwd].filter(Boolean).join(" · ");
  const messagePreview = session.lastMessagePreview || session.firstPrompt;
  const updatedAt = formatDateTime(session.updatedAt, locale);
  const sourceAvailable = session.sourceState === "indexed";
  const isRemote = Boolean(remoteProject || session.remote);
  const differentProject = props.project.id !== session.projectId;
  const restoreBlocked = isRemote || !sourceAvailable || !session.supportsNativeResume || differentProject || !props.botId;
  const blockedSourceReason: string | undefined = session.sourceState === "missing"
    ? t("agentHistory.source.missing")
    : session.sourceState === "unreadable" ? t("agentHistory.source.unreadable") : undefined;
  const restoreBlockedReason: string | undefined = isRemote
    ? t("agentHistory.remoteReadOnly")
    : blockedSourceReason
      ?? (!session.supportsNativeResume ? t("agentHistory.state.readOnly")
        : differentProject && !session.linkedChannelId ? t(session.projectId ? "agentHistory.otherProject" : "agentHistory.noProject")
          : !props.botId ? t("agentHistory.noBot") : undefined);
  const desktopBridge = getDesktopBridge();
  const canOpenWorkspace = !isRemote && Boolean(desktopBridge?.__HAOAGENT_OPEN_WORKSPACE__) && Boolean(session.cwd);
  const canRevealLog = !isRemote && Boolean(desktopBridge?.__HAOAGENT_REVEAL_FILE__) && Boolean(session.sourcePath);
  const matchesWorktree = session.worktreePath && (session.worktreePath === props.worktreePath
    || (session.worktreeBranch && session.worktreeBranch === props.worktreeBranch));
  const currentWorktree = matchesWorktree ? props.worktreePath : undefined;
  const terminalSupported = session.agent === "codex" || session.agent === "claude"
    || session.agent === "opencode" || session.agent === "pi";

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
      await api.clearAgentHistoryCache(session.id, signal, location);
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
      if (session.linkedChannelArchived) onLinkedOpened();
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

  async function openWorkspaceFolder() {
    const fn = desktopBridge?.__HAOAGENT_OPEN_WORKSPACE__;
    if (!fn || !session.cwd) return;
    setActionError("");
    try {
      await fn(session.cwd);
    } catch (error) {
      setActionError(errorMessage(error, t("agentHistory.openWorkspaceError")));
    }
  }

  async function revealLogFile() {
    const fn = desktopBridge?.__HAOAGENT_REVEAL_FILE__;
    if (!fn || !session.sourcePath) return;
    setActionError("");
    try {
      await fn(session.sourcePath);
    } catch (error) {
      setActionError(errorMessage(error, t("agentHistory.revealLogError")));
    }
  }

  useLayoutEffect(() => {
    if (!menuOpen || !menuRef.current || !triggerRef.current) return;
    const menu = menuRef.current;
    const rect = triggerRef.current.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(rect.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${rect.bottom + menu.offsetHeight + 12 < window.innerHeight
      ? rect.bottom + 4
      : Math.max(8, rect.top - menu.offsetHeight - 4)}px`;
    menu.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    const close = () => setMenuOpen(false);
    const outside = (event: Event) => {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !triggerRef.current?.contains(target)) close();
    };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("focusin", outside, true);
    window.addEventListener("scroll", outside, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("focusin", outside, true);
      window.removeEventListener("scroll", outside, true);
      window.removeEventListener("resize", close);
    };
  }, [menuOpen]);

  const menuLabel = t("agentHistory.moreActions");
  return (
    <article className={`agent-history-session${expanded ? " is-expanded" : ""}`}>
      <div className="agent-history-card-head">
        <button type="button" className="agent-history-row" aria-expanded={expanded} aria-controls={expanded ? id : undefined} onClick={onToggle}>
          <span className="agent-history-row-title">
            {expanded ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
            <strong title={session.title || t("agentHistory.untitled")}>{session.title || t("agentHistory.untitled")}</strong>
          </span>
          <span className="agent-history-meta">
            <span className="agent-history-agent-label">
              <RuntimeBrandIcon type={AGENT_BRAND_ICONS[session.agent]} size={13} />
              <span>{AGENT_LABELS[session.agent]}</span>
            </span>
            <span className={`agent-history-badge is-${status}`}>{t(`agentHistory.state.${status}`)}</span>
            {session.linkedChannelId && <span className="agent-history-badge is-linked">{t("agentHistory.state.linked")}</span>}
          </span>
          <span className="agent-history-summary">{messagePreview || "\u00A0"}</span>
          <span className="agent-history-meta">
            {session.messageCount !== undefined && <span>{t("agentHistory.messages", { count: session.messageCount })}</span>}
            {session.totalTokens !== undefined && (
              <span>{t("agentHistory.tokens", { count: formatNumber(session.totalTokens, locale) })}</span>
            )}
            {updatedAt && <time dateTime={session.updatedAt}>{updatedAt}</time>}
          </span>
          <span className="agent-history-path" title={place}>{place || "\u00A0"}</span>
        </button>
        <button
          ref={triggerRef}
          type="button"
          className={`ins-icon-btn sm agent-history-menu-btn${menuOpen ? " active" : ""}`}
          aria-label={menuLabel}
          title={menuLabel}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((open) => !open)}
        >
          <IconMoreHorizontal size={15} />
        </button>
      </div>
      {actionError && <p className="agent-history-error agent-history-card-error" role="alert">{actionError}</p>}
      {expanded && (
        <SessionDetails key={isRemote ? `${revision}:${session.updatedAt}` : undefined} id={id} session={session} props={props} location={location} />
      )}
      {menuOpen && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label={menuLabel}
          className="side-actions-menu agent-history-menu"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              setMenuOpen(false);
              triggerRef.current?.focus();
            }
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
              if (!items.length) return;
              const index = items.indexOf(document.activeElement as HTMLButtonElement);
              items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus();
            }
          }}
        >
          {session.linkedChannelId ? (
            <button
              type="button"
              role="menuitem"
              disabled={action !== null}
              onClick={() => { setMenuOpen(false); void openLinked(); }}
            >
              <IconLink />
              <span>{t(session.linkedChannelArchived ? "agentHistory.openArchivedLinked" : "agentHistory.openLinked")}</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                role="menuitem"
                disabled={restoreBlocked || action !== null}
                title={restoreBlockedReason}
                onClick={() => { setMenuOpen(false); void restore(); }}
              >
                <IconRefresh />
                <span>{t(action === "restore" ? "agentHistory.restoring" : "agentHistory.restore")}</span>
              </button>
              {currentWorktree && !restoreBlocked && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={action !== null}
                  onClick={() => { setMenuOpen(false); void restore(currentWorktree); }}
                >
                  <IconRefresh />
                  <span>{t("agentHistory.restoreWorktree")}</span>
                </button>
              )}
            </>
          )}
          {props.onOpenTerminal && terminalSupported && (
            <button
              type="button"
              role="menuitem"
              disabled={isRemote || !sourceAvailable || !session.cwd || action !== null}
              title={isRemote ? t("agentHistory.remoteReadOnly") : undefined}
              onClick={() => { setMenuOpen(false); props.onOpenTerminal?.(session); }}
            >
              <IconTerminal />
              <span>{t("agentHistory.restoreTerminal")}</span>
            </button>
          )}
          {canOpenWorkspace && (
            <button
              type="button"
              role="menuitem"
              onClick={() => { setMenuOpen(false); void openWorkspaceFolder(); }}
            >
              <IconFolder />
              <span>{t("agentHistory.openWorkspace")}</span>
            </button>
          )}
          {canRevealLog && (
            <button
              type="button"
              role="menuitem"
              disabled={session.sourceState === "missing"}
              title={session.sourceState === "missing" ? t("agentHistory.source.missing") : undefined}
              onClick={() => { setMenuOpen(false); void revealLogFile(); }}
            >
              <IconFile />
              <span>{t("agentHistory.revealLog")}</span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={() => { setMenuOpen(false); void copyId(); }}
          >
            <IconCopy />
            <span>{t("agentHistory.copyId")}</span>
          </button>
          <div className="agent-history-menu-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="danger"
            disabled={action !== null}
            onClick={() => { setMenuOpen(false); void clearCache(); }}
          >
            <IconTrash />
            <span>{t("agentHistory.clearCache")}</span>
          </button>
        </div>,
        document.body
      )}
    </article>
  );
}

function SessionDetails({ id, session, props, location }: {
  id: string;
  session: ExternalAgentSessionRecord;
  props: Props;
  location: AgentHistoryLocation;
}) {
  const { t } = useTranslation("inspector");
  const [pages, setPages] = useState<AgentHistoryTranscript[]>([]);
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState("");
  const lifetime = useRequestLifetime();
  const sourceAvailable = session.sourceState === "indexed";
  const resumeOnly = session.transcriptAvailable === false;
  const before = pages[0]?.nextBefore;

  useEffect(() => {
    if (!sourceAvailable || resumeOnly) return;
    const controller = new AbortController();
    const { signal } = controller;
    setPages([]);
    setReading(true);
    setReadError("");
    void api.agentHistoryMessages(session.id, signal, undefined, location)
      .then((page) => { if (!signal.aborted) setPages([page]); })
      .catch((error) => {
        if (!signal.aborted) setReadError(errorMessage(error, t("agentHistory.transcriptError")));
      })
      .finally(() => { if (!signal.aborted) setReading(false); });
    return () => controller.abort();
  }, [session.id, location, sourceAvailable, resumeOnly, t]);

  async function loadEarlier() {
    const signal = lifetime.current?.signal;
    if (!signal || reading || before === undefined) return;
    setReading(true);
    setReadError("");
    try {
      const page = await api.agentHistoryMessages(session.id, signal, before, location);
      if (!signal.aborted) setPages((current) => [page, ...current]);
    } catch (error) {
      if (!signal.aborted) setReadError(errorMessage(error, t("agentHistory.transcriptError")));
    } finally {
      if (!signal.aborted) setReading(false);
    }
  }

  const differentProject = props.project.id !== session.projectId;
  const hasMessages = pages.some((page) => page.messages.length > 0);
  return (
    <div className="agent-history-detail" id={id}>
      <p className="agent-history-muted">{t("agentHistory.transcript", { agent: AGENT_LABELS[session.agent] })}</p>
      {session.sourceState !== "indexed" && (
        <p className="agent-history-warning">{t(`agentHistory.source.${session.sourceState}`)}</p>
      )}
      {sourceAvailable && resumeOnly && (
        <p className="agent-history-muted">{t(session.remote ? "agentHistory.remoteMetadataOnly" : "agentHistory.resumeOnly")}</p>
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
      {sourceAvailable && !resumeOnly && (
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
      {differentProject && !session.linkedChannelId && sourceAvailable && (
        <p className="agent-history-muted">
          {t(session.projectId ? "agentHistory.otherProject" : "agentHistory.noProject")}
        </p>
      )}
      {!props.botId && !differentProject && !session.linkedChannelId && session.supportsNativeResume && (
        <p className="agent-history-muted">{t("agentHistory.noBot")}</p>
      )}
    </div>
  );
}
