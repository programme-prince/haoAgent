import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  formatBranchSuggestion,
  getModelReasoningEffortOptions,
  getReasoningEffortMeta,
  isWslMountPath,
  type BotConfig,
  type ChannelRecord,
  type GitPreferences,
  type GitWorkspace,
  type InteractiveRuntimeType,
  type ProjectRecord,
  type RemoteHostSummary,
  type ReorderDirection,
  type WslDistroInfo,
} from "@haoagent/shared";
import { isRemoteCli, remoteChoices, useRemotePool, type SessionWorkspace } from "../remote-cli.js";
import { api } from "../api.js";
import { localizeRuntimeAuthDetail } from "../i18n/daemon-compat.js";
import { IconArrowDown, IconArrowUp, IconCheck, IconChevronRight, IconClock, IconClose, IconEdit, IconEye, IconFilter, IconFolder, IconGitFork, IconGlobe, IconListTree, IconMoreHorizontal, IconPlus, IconRefresh, IconSearch, IconSettings, IconTerminal, IconTrash, RuntimeBrandIcon } from "../icons.js";
import { Collapsible } from "./Collapsible.js";
import { InlineRenameInput, type InlineRenameTarget } from "./InlineRenameInput.js";
import { SidebarMenu } from "./SidebarActions.js";
import { FormSelect, InspectorCompactSelect } from "./InspectorSelect.js";
import { BotAvatar } from "./BotAvatar.js";
import { ProjectMark, type RuntimeChoice } from "./ProjectSettings.js";
import { SubsessionLogoStrip } from "./SubsessionLogoStrip.js";
import { useWorkspaceDialog } from "./useWorkspaceDialog.js";
import {
  buildProjectSidebarModel,
  countTopLevelSessions,
  formatSubsessionToggleTitle,
  getProjectWorktreeGroupKey,
  isLinkedHistorySession,
  normalizeStoredProjectWorktreeKey,
  resolveProjectSessionGrouping,
  resolveRootSubsessionState,
  sliceVisibleProjectSessions,
} from "../sidebar-sessions.js";
import "./projects.css";

export type WorkspaceTarget =
  | { kind: "add"; source?: "local" | "remote"; hostId?: string }
  | { kind: "project"; project: ProjectRecord }
  | { kind: "bot"; bot: BotConfig }
  | { kind: "channel"; channel: ChannelRecord; current?: boolean };

const REMOTE_HOST_STATE_KEYS = {
  disconnected: "remoteState.disconnected",
  connecting: "remoteState.connecting",
  connected: "remoteState.connected",
  reconnecting: "remoteState.reconnecting",
  "reconnection-failed": "remoteState.reconnectionFailed",
  "auth-failed": "remoteState.authFailed",
  error: "remoteState.error",
} as const satisfies Record<RemoteHostSummary["state"], string>;

export function ProjectSidebar(props: {
  projects: ProjectRecord[]; channels: ChannelRecord[]; bots: BotConfig[]; query: string;
  active: ChannelRecord | null; attention: ReadonlySet<string>;
  remoteHosts?: RemoteHostSummary[];
  inlineRename?: InlineRenameTarget | null; renameSaving?: boolean;
  onOpen: (id: string) => void; onNew: (target: WorkspaceTarget) => void;
  onMenu: (e: React.MouseEvent, channel: ChannelRecord) => void;
  onStartRenameProject: (project: ProjectRecord) => void;
  onCommitRename: (target: InlineRenameTarget, nextValue: string) => void;
  onCancelRename: () => void;
  onRemove: (project: ProjectRecord) => void; onSettings: (project: ProjectRecord) => void;
  onOpenRemoteTerminal?: (project: ProjectRecord) => void;
  onConnectRemoteHost?: (hostId: string) => void;
  onOpenRemoteHost?: (hostId: string) => void;
  onSearch: (id: string) => void; onVisibility: (project: ProjectRecord) => void;
  onAgentHistory: (project: ProjectRecord) => void;
  onReorder?: (project: ProjectRecord, direction: ReorderDirection) => void;
  onSetOrder?: (ids: string[]) => void;
}) {
  const { t } = useTranslation("projects");
  const { t: tc } = useTranslation("common");
  const { t: ti } = useTranslation("inspector");
  const [open, setOpen] = useState(true);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [expandedSessionLists, setExpandedSessionLists] = useState<Record<string, boolean>>({});
  const [collapsedWorktrees, setCollapsedWorktrees] = useState<Record<string, boolean>>(() => {
    try {
      const raw = localStorage.getItem("haoagent:collapsedProjectWorktrees");
      const parsed = raw ? (JSON.parse(raw) as unknown) : null;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      return Object.fromEntries(
        Object.entries(parsed)
          .filter(([, collapsed]) => collapsed === true)
          .map(([key, collapsed]) => [normalizeStoredProjectWorktreeKey(key), collapsed])
      );
    } catch {
      return {};
    }
  });
  const [subsessionOverrides, setSubsessionOverrides] = useState<Record<string, boolean>>({});
  const [showHidden, setShowHidden] = useState(false);
  const [sort, setSort] = useState(false);
  const [draggingProjectId, setDraggingProjectId] = useState<string | null>(null);
  const [projectDragOver, setProjectDragOver] = useState<{ id: string; pos: "before" | "after" } | null>(null);
  const channelById = new Map(props.channels.map(c => [c.id, c]));
  const botById = new Map(props.bots.map(b => [b.id, b]));
  const remoteHostById = new Map((props.remoteHosts ?? []).map(h => [h.id, h]));
  const toggleSessionList = (key: string) =>
    setExpandedSessionLists(prev => ({ ...prev, [key]: !prev[key] }));
  // Collapsing a project or worktree group resets any "view all" expansion inside it,
  // so reopening the group starts from the compact list again.
  const resetExpandedSessionLists = (scopeKey?: string) =>
    setExpandedSessionLists(prev => {
      if (!scopeKey) return Object.keys(prev).length ? {} : prev;
      const prefix = `${scopeKey}:`;
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [key, value] of Object.entries(prev)) {
        if (key === scopeKey || key.startsWith(prefix)) {
          changed = true;
        } else {
          next[key] = value;
        }
      }
      return changed ? next : prev;
    });
  const { active, query } = props;
  useEffect(() => {
    try {
      localStorage.setItem("haoagent:collapsedProjectWorktrees", JSON.stringify(collapsedWorktrees));
    } catch {
      // ignore storage errors
    }
  }, [collapsedWorktrees]);
  const lastAutoExpandedActiveRef = useRef<string | null>(null);
  useEffect(() => {
    setSubsessionOverrides({});
  }, [active?.id]);
  useEffect(() => {
    if (!active) return;
    const id = active.projectId;
    const isInitial = lastAutoExpandedActiveRef.current === null;
    if (!id || active.type !== "dm") {
      lastAutoExpandedActiveRef.current = active.id;
      return;
    }
    setOpen(true);
    setExpanded(prev => ({ ...prev, [id]: true }));
    const project = props.projects.find(p => p.id === id);
    if (!project) return;
    // On initial load, respect the user's persisted collapsed state; only auto-open
    // the active session's worktree when the active session actually changes.
    if (isInitial) {
      lastAutoExpandedActiveRef.current = active.id;
      return;
    }
    if (lastAutoExpandedActiveRef.current === active.id) return;
    lastAutoExpandedActiveRef.current = active.id;
    const worktreeKey = getProjectWorktreeGroupKey(project.root, active).key;
    const groupKey = `${id}:${worktreeKey}`;
    setCollapsedWorktrees(prev => {
      if (!prev[groupKey]) return prev;
      const next = { ...prev };
      delete next[groupKey];
      return next;
    });
  }, [active?.id, active?.type, active?.projectId, active?.workspaceRoot, active?.worktreeBranch, props.projects]);
  const matches = (s: string) => s.toLowerCase().includes(query);
  const sessions = props.channels.filter(c => c.type === "dm" && c.projectId);
  const visibleProjects = props.projects.filter(p => showHidden || !p.preferences?.hidden);
  if (sort) visibleProjects.sort((a, b) => a.name.localeCompare(b.name));
  const anyExpanded = visibleProjects.some(p => expanded[p.id]);
  const items = visibleProjects.flatMap(project => {
    const all = sessions.filter(c => c.projectId === project.id);
    const direct = matches(project.name) || matches(project.root);
    const visible = direct
      ? all
      : all.filter(c =>
          matches(c.name) ||
          matches(c.worktreeBranch || "") ||
          (!isLinkedHistorySession(c) && matches(botById.get(c.memberBotIds[0])?.name || ""))
        );
    if (!direct && !visible.length) return [];
    const roots = all.filter(c => !c.session?.parentSessionId || !all.some(p => p.id === c.session?.parentSessionId));
    const rows = roots.flatMap(c => {
      const children = all.filter(child => child.session?.parentSessionId === c.id);
      const matching = visible.includes(c) ? children : children.filter(child => visible.includes(child));
      return matching.length || visible.includes(c) ? [c, ...matching] : [];
    });
    const create = () => props.onNew({ kind: "project", project });
    const shown = expanded[project.id] || !!query;
    const { groups, hasWorktrees } = buildProjectSidebarModel({
      project,
      allSessions: all,
      visibleRows: rows,
    });
    const renderProjectSession = (
      c: ChannelRecord,
      indentLevel: 0 | 1,
      inWorktreeGroup: boolean,
      subsessionInfo?: {
        count: number;
        isOpen: boolean;
        hasActiveDescendant: boolean;
        busyCount: number;
        attentionCount: number;
        onToggle: () => void;
      },
    ) => {
      const bot = botById.get(c.memberBotIds[0]);
      const external = isLinkedHistorySession(c);
      const rt = c.session?.runtimeType;
      const isChild = Boolean(c.session?.parentSessionId);
      const isRenaming = props.inlineRename?.kind === "channel" && props.inlineRename.id === c.id;
      const indentClass = indentLevel === 1 ? "in-group" : "";
      const restoredTitle = external ? t("sidebar.restoredTitle") : undefined;
      const tooltipParts = [
        external ? restoredTitle : bot?.name,
        c.worktreeBranch,
        c.hostId ? (isRemoteCli(c) ? t("sidebar.remoteCli") : t("sidebar.localProxy")) : undefined,
        c.name,
      ].filter(Boolean);
      const iconEl = external ? (
        <span className="project-session-restored-avatar" role="img" title={restoredTitle} aria-label={restoredTitle}>
          <IconRefresh size={11} />
        </span>
      ) : (
        <span className="project-session-avatar" title={bot?.name}>
          <BotAvatar value={bot?.avatar} size="xs" />
        </span>
      );
      if (isRenaming) {
        return <div key={c.id}
          className={`project-session ${indentClass} ${isChild ? "child" : ""} ${active?.id === c.id ? "active" : ""} is-renaming`}>
          {iconEl}
          <InlineRenameInput
            initialValue={c.name}
            ariaLabel={t("sidebar.renameSessionAria", { name: c.name })}
            disabled={props.renameSaving}
            onCommit={next => props.onCommitRename(props.inlineRename!, next)}
            onCancel={props.onCancelRename}
          />
        </div>;
      }
      const hasCollapsedActiveChild = Boolean(subsessionInfo && !subsessionInfo.isOpen && subsessionInfo.hasActiveDescendant);
      return <div
        key={c.id}
        role="button"
        tabIndex={0}
        aria-pressed={active?.id === c.id}
        className={`project-session ${indentClass} ${isChild ? "child" : ""} ${active?.id === c.id ? "active" : ""} ${hasCollapsedActiveChild ? "has-active-child" : ""} ${c.session?.busy ? "is-busy" : ""}`}
        title={`${tooltipParts.join(" · ")}\n${c.workspaceRoot}`}
        onClick={() => props.onOpen(c.id)}
        onKeyDown={e => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            props.onOpen(c.id);
          }
        }}
        onContextMenu={e => props.onMenu(e, c)}
      >
        {iconEl}
        <span className="project-text">
          {!inWorktreeGroup && c.worktreeBranch ? `${c.worktreeBranch} · ` : ""}
          {c.name}
        </span>
        {c.sourceGroupId && (
          <span
            className="project-session-group-badge"
            title={t("sidebar.fromGroupTitle", { name: c.sourceGroupName || c.sourceGroupId })}
            aria-label={t("sidebar.fromGroupAria", { name: c.sourceGroupName || c.sourceGroupId })}
          >
            {t("sidebar.groupBadge")}
          </span>
        )}
        {subsessionInfo && !query && (!subsessionInfo.isOpen ? (
          <button
            type="button"
            className={`bot-session-count is-toggle ${subsessionInfo.hasActiveDescendant ? "has-active" : ""} ${subsessionInfo.attentionCount > 0 ? "has-attention" : subsessionInfo.busyCount > 0 ? "has-busy" : ""}`}
            aria-expanded={false}
            aria-label={t("sidebar.expandSubsessionsAria", { name: c.name, count: subsessionInfo.count })}
            title={formatSubsessionToggleTitle({
              count: subsessionInfo.count,
              isOpen: false,
              busyCount: subsessionInfo.busyCount,
              attentionCount: subsessionInfo.attentionCount,
            })}
            onClick={e => {
              e.stopPropagation();
              subsessionInfo.onToggle();
            }}
            onKeyDown={e => e.stopPropagation()}
          >
            {(subsessionInfo.attentionCount > 0 || subsessionInfo.busyCount > 0) && (
              <span
                className={`bot-session-count-dot ${subsessionInfo.attentionCount > 0 ? "attention" : "busy"}`}
                aria-hidden="true"
              />
            )}
            <span>{subsessionInfo.count}</span>
          </button>
        ) : (
          <button
            type="button"
            className="project-session-sub-toggle"
            aria-expanded={true}
            aria-label={t("sidebar.collapseSubsessionsAria", { name: c.name, count: subsessionInfo.count })}
            title={formatSubsessionToggleTitle({
              count: subsessionInfo.count,
              isOpen: true,
              busyCount: subsessionInfo.busyCount,
              attentionCount: subsessionInfo.attentionCount,
            })}
            onClick={e => {
              e.stopPropagation();
              subsessionInfo.onToggle();
            }}
            onKeyDown={e => e.stopPropagation()}
          >
            <IconChevronRight size={11} className="disclosure-chevron open" />
          </button>
        ))}
        {rt && (
          <span className="project-session-rt" aria-hidden="true">
            <RuntimeBrandIcon type={rt} size={12} />
          </span>
        )}
        {c.session?.busy
          ? (!rt && <span className="activity-spinner" title={t("sidebar.running")} aria-label={t("sidebar.running")} />)
          : props.attention.has(c.id) && <span className="session-unread-dot" />}
      </div>;
    };
    const renderVisibleRoot = (
      c: ChannelRecord,
      indentLevel: 0 | 1,
      inWorktreeGroup: boolean,
      slice: {
        descendantIdsByRoot: Record<string, string[]>;
      },
    ) => {
      const childSessions = (slice.descendantIdsByRoot[c.id] ?? [])
        .map(id => channelById.get(id))
        .filter((child): child is ChannelRecord => Boolean(child));
      const subState = childSessions.length > 0
        ? resolveRootSubsessionState({
            rootId: c.id,
            descendants: childSessions,
            activeChannelId: active?.id,
            attention: props.attention,
            queryActive: Boolean(query),
            manualOverride: subsessionOverrides[c.id],
          })
        : null;
      const stripIndentClass = indentLevel === 1 ? "in-group" : "";
      return <React.Fragment key={c.id}>
        {renderProjectSession(
          c,
          indentLevel,
          inWorktreeGroup,
          subState
            ? {
                count: childSessions.length,
                isOpen: subState.isOpen,
                hasActiveDescendant: subState.hasActiveDescendant,
                busyCount: subState.busyCount,
                attentionCount: subState.attentionCount,
                onToggle: () =>
                  setSubsessionOverrides(prev => ({
                    ...prev,
                    [c.id]: !subState.isOpen,
                  })),
              }
            : undefined,
        )}
        {childSessions.length > 0 && subState && (
          <Collapsible open={subState.isOpen} className="session-children-collapse">
            <SubsessionLogoStrip
              sessions={childSessions}
              activeId={active?.id}
              attention={props.attention}
              onOpen={props.onOpen}
              onMenu={props.onMenu}
              className={`project-subsession-strip ${stripIndentClass}`}
            />
          </Collapsible>
        )}
      </React.Fragment>;
    };
    const renderSessionSlice = (
      sliceRows: ChannelRecord[],
      sliceKey: string,
      indentLevel: 0 | 1,
      inWorktreeGroup: boolean,
    ) => {
      const showAll = Boolean(query || expandedSessionLists[sliceKey]);
      const slice = sliceVisibleProjectSessions({
        rows: sliceRows,
        showAll,
        queryActive: Boolean(query),
      });
      const { visibleRoots, hiddenSessionCount, sessionListCanToggle } = slice;
      const moreIndentClass = indentLevel === 1 ? "in-group" : "";
      return <>
        {visibleRoots.map(c => renderVisibleRoot(c, indentLevel, inWorktreeGroup, slice))}
        {sessionListCanToggle && (
          <button
            type="button"
            className={`project-session-more ${moreIndentClass}`}
            aria-expanded={showAll}
            onClick={() => toggleSessionList(sliceKey)}
          >
            <span>
              {showAll ? t("sidebar.collapse") : t("sidebar.viewAllCount", { count: hiddenSessionCount })}
            </span>
          </button>
        )}
      </>;
    };
    const sessionGrouping = resolveProjectSessionGrouping(project.preferences);
    const useWorktreeGrouping = sessionGrouping === "worktree" && groups.length > 0;
    const isRenamingProject = props.inlineRename?.kind === "project" && props.inlineRename.id === project.id;
    const projectHasBusy = !shown && all.some(c => Boolean(c.session?.busy));
    const remoteHost = project.hostId ? remoteHostById.get(project.hostId) : undefined;
    const projectTitle = remoteHost
      ? `${remoteHost.label} (${t(REMOTE_HOST_STATE_KEYS[remoteHost.state])}):${project.root}${projectHasBusy ? `\n${t("sidebar.hasRunningSession")}` : ""}`
      : projectHasBusy ? `${project.root}\n${t("sidebar.hasRunningSession")}` : project.root;
    const canDragProject = Boolean(props.onSetOrder) && !sort && !isRenamingProject && !query && props.projects.length > 1;
    const isDraggingThisProject = draggingProjectId === project.id;
    const projectDropPos = projectDragOver?.id === project.id && draggingProjectId && draggingProjectId !== project.id ? projectDragOver.pos : null;
    const moveProjectByDrop = (draggedId: string, targetId: string, pos: "before" | "after") => {
      const ids = props.projects.map(p => p.id);
      const fromIdx = ids.indexOf(draggedId);
      const targetIdx = ids.indexOf(targetId);
      if (fromIdx < 0 || targetIdx < 0 || draggedId === targetId) return;
      const next = ids.slice();
      next.splice(fromIdx, 1);
      const insertBase = next.indexOf(targetId);
      next.splice(pos === "before" ? insertBase : insertBase + 1, 0, draggedId);
      if (next.some((id, i) => id !== ids[i])) props.onSetOrder?.(next);
    };
    return [<div
      key={project.id}
      className={`project-group-wrap ${isDraggingThisProject ? "is-dragging" : ""} ${projectDropPos === "before" ? "drag-over-before" : ""} ${projectDropPos === "after" ? "drag-over-after" : ""}`}
      onDragOver={(e) => {
        if (!draggingProjectId || sort || !props.onSetOrder || draggingProjectId === project.id) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        const rect = e.currentTarget.getBoundingClientRect();
        const pos = e.clientY - rect.top < Math.min(rect.height / 2, 24) ? "before" : "after";
        setProjectDragOver(prev => (prev?.id === project.id && prev.pos === pos ? prev : { id: project.id, pos }));
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setProjectDragOver(prev => (prev?.id === project.id ? null : prev));
        }
      }}
      onDrop={(e) => {
        if (!draggingProjectId || sort || !props.onSetOrder) return;
        e.preventDefault();
        const pos = projectDragOver?.id === project.id ? projectDragOver.pos : "after";
        const sourceId = draggingProjectId;
        setDraggingProjectId(null);
        setProjectDragOver(null);
        moveProjectByDrop(sourceId, project.id, pos);
      }}
    >
      <div
        draggable={canDragProject}
        onDragStart={(e) => {
          if (!canDragProject) {
            e.preventDefault();
            return;
          }
          setDraggingProjectId(project.id);
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("application/x-haoagent-project-id", project.id);
          e.dataTransfer.setData("text/plain", project.name);
        }}
        onDragEnd={() => {
          setDraggingProjectId(null);
          setProjectDragOver(null);
        }}
        className={`project-row ${canDragProject ? "is-draggable" : ""} ${active?.projectId === project.id && !shown ? "active" : ""} ${projectHasBusy ? "is-busy" : ""} ${isRenamingProject ? "is-renaming" : ""}`}
      >
        {isRenamingProject ? (
          <div className="project-name">
            <span className="project-mark-wrap">
              <ProjectMark project={project} />
            </span>
            <InlineRenameInput
              initialValue={project.name}
              ariaLabel={t("sidebar.renameProjectAria", { name: project.name })}
              maxLength={100}
              disabled={props.renameSaving}
              onCommit={next => props.onCommitRename(props.inlineRename!, next)}
              onCancel={props.onCancelRename}
            />
          </div>
        ) : (
          <button type="button" className="project-name" title={projectTitle} onClick={() => rows.length ? props.onOpen(rows[0].id) : create()}>
            <span className="project-mark-wrap">
              <ProjectMark project={project} />
            </span>
            <span className="project-text">{project.name}</span>
            {project.hostId && (
              <span
                className={`project-remote-badge${remoteHost && remoteHost.state !== "connected" ? " is-disconnected" : ""}`}
                title={
                  remoteHost
                    ? remoteHost.state !== "connected"
                      ? t("sidebar.remoteBadgeDisconnected", { label: remoteHost.label, state: t(REMOTE_HOST_STATE_KEYS[remoteHost.state]) })
                      : t("sidebar.remoteBadge", { label: remoteHost.label, state: t(REMOTE_HOST_STATE_KEYS[remoteHost.state]) })
                    : t("sidebar.remoteHost")
                }
                onClick={
                  remoteHost && remoteHost.state !== "connected" && props.onConnectRemoteHost
                    ? (e) => {
                        e.stopPropagation();
                        props.onConnectRemoteHost?.(remoteHost.id);
                      }
                    : undefined
                }
              >
                <span className="project-remote-dot" data-state={remoteHost?.state ?? "disconnected"} aria-hidden="true" />
                <span className="project-text">{remoteHost?.label ?? t("sidebar.ssh")}</span>
              </span>
            )}
            {project.preferences?.hidden && <small>{tc("sidebar.hidden")}</small>}
          </button>
        )}
        {!shown && all.some(c => props.attention.has(c.id)) && <span className="session-unread-dot" />}
        {!!all.length && !query && <button type="button" className="sec-add-btn project-action" aria-label={t("sidebar.toggleProjectAria", { name: project.name })} aria-expanded={!!shown}
          onClick={() => {
            const nextShown = !shown;
            setExpanded(prev => ({ ...prev, [project.id]: nextShown }));
            if (nextShown && project.hostId) props.onOpenRemoteHost?.(project.hostId);
            if (!nextShown) resetExpandedSessionLists(project.id);
          }}>
          <IconChevronRight size={12} className={`disclosure-chevron ${shown ? "open" : ""}`} />
        </button>}
        <SidebarMenu className="project-action" title={t("sidebar.projectActionsTitle", { name: project.name })} icon={<IconMoreHorizontal />} entries={[
          { label: tc("actions.rename"), icon: <IconEdit />, run: () => props.onStartRenameProject(project) },
          ...((props.onReorder || props.onSetOrder) && !sort && !query && visibleProjects.length > 1
            ? (() => {
                const visibleIndex = visibleProjects.findIndex(p => p.id === project.id);
                const moveVisible = (dir: ReorderDirection) => {
                  if (!showHidden && props.onSetOrder) {
                    const swapVisIdx = dir === "up" ? visibleIndex - 1 : visibleIndex + 1;
                    if (visibleIndex < 0 || swapVisIdx < 0 || swapVisIdx >= visibleProjects.length) return;
                    const ids = props.projects.map(p => p.id);
                    const fromIdx = ids.indexOf(project.id);
                    const toIdx = ids.indexOf(visibleProjects[swapVisIdx].id);
                    if (fromIdx < 0 || toIdx < 0) return;
                    const next = ids.slice();
                    [next[fromIdx], next[toIdx]] = [next[toIdx], next[fromIdx]];
                    props.onSetOrder(next);
                    return;
                  }
                  props.onReorder?.(project, dir);
                };
                return [
                  { label: tc("actions.moveUp"), icon: <IconArrowUp size={14} />, disabled: visibleIndex <= 0, run: () => moveVisible("up") },
                  { label: tc("actions.moveDown"), icon: <IconArrowDown size={14} />, disabled: visibleIndex < 0 || visibleIndex >= visibleProjects.length - 1, run: () => moveVisible("down") },
                ];
              })()
            : []),
          { label: tc("sidebar.projectSettings"), icon: <IconSettings />, run: () => props.onSettings(project) },
          ...(project.hostId && remoteHost && remoteHost.state !== "connected" && props.onConnectRemoteHost
            ? [{ label: t("sidebar.connectHost", { label: remoteHost.label }), icon: <IconGlobe />, run: () => props.onConnectRemoteHost?.(remoteHost.id) }]
            : []),
          ...(project.hostId && props.onOpenRemoteTerminal ? [{ label: t("sidebar.openRemoteTerminal"), icon: <IconTerminal />, run: () => props.onOpenRemoteTerminal?.(project) }] : []),
          { label: tc("sidebar.searchProjectSessions"), icon: <IconSearch />, run: () => props.onSearch(project.id) },
          { label: ti("agentHistory.title"), icon: <IconClock />, run: () => props.onAgentHistory(project) },
          { label: project.preferences?.hidden ? tc("sidebar.showInSidebar") : tc("sidebar.hideInSidebar"), icon: <IconEye />, run: () => props.onVisibility(project) },
          { label: tc("sidebar.removeProject"), icon: <IconTrash />, danger: true, run: () => props.onRemove(project) },
        ]} />
        <button type="button" className="sec-add-btn project-action" title={t("sidebar.newSessionForProject", { name: project.name })} aria-label={t("sidebar.newSessionForProject", { name: project.name })} onClick={create}><IconPlus /></button>
      </div>
      {shown && (useWorktreeGrouping ? groups.map(group => {
        const groupKey = `${project.id}:${group.key}`;
        const hasActiveInGroup = group.rows.some(r => r.id === active?.id);
        const groupOpen = !collapsedWorktrees[groupKey] || !!query;
        const groupHasAttention = !groupOpen && group.rows.some(r => props.attention.has(r.id));
        const groupHasBusy = !groupOpen && group.rows.some(r => Boolean(r.session?.busy));
        return <div key={groupKey} className="project-worktree-group">
          <button type="button" className={`project-worktree-toggle ${!groupOpen && hasActiveInGroup ? "active" : ""} ${groupHasBusy ? "is-busy" : ""}`}
            title={`${group.label}\n${group.workspaceRoot}${groupHasBusy ? `\n${t("sidebar.hasRunningSession")}` : ""}`}
            aria-expanded={groupOpen}
            onClick={() => {
              setCollapsedWorktrees(prev => {
                if (!groupOpen) {
                  if (!prev[groupKey]) return prev;
                  const next = { ...prev };
                  delete next[groupKey];
                  return next;
                }
                return { ...prev, [groupKey]: true };
              });
              if (groupOpen) resetExpandedSessionLists(groupKey);
            }}>
            <IconChevronRight size={11} className={`disclosure-chevron ${groupOpen ? "open" : ""}`} />
            {group.isWorktree ? <IconGitFork size={12} /> : <IconFolder size={12} />}
            <span className="project-text">{group.label}</span>
            {groupHasAttention
              ? <span className="session-unread-dot" />
              : groupHasBusy && <span className="activity-spinner" title={t("sidebar.running")} aria-label={t("sidebar.running")} />}
            <span className="project-worktree-count">{countTopLevelSessions(group.rows)}</span>
          </button>
          {groupOpen && renderSessionSlice(group.rows, groupKey, 1, true)}
        </div>;
      }) : renderSessionSlice(rows, project.id, 0, false))}
    </div>];
  });
  return <>
    <div className="sec-header" data-onboarding-anchor="sidebar-projects">
      <button type="button" className="sec-toggle" aria-expanded={open || !!query} onClick={() => {
        if (open) resetExpandedSessionLists();
        setOpen(!open);
      }}>
        <IconChevronRight size={12} className={`disclosure-chevron ${open || query ? "open" : ""}`} />{tc("sidebar.projects")}
      </button>
      <div className="sec-actions">
        <SidebarMenu className="sec-hover-action" title={tc("sidebar.projectOptions")} icon={<IconFilter size={15} />} entries={[
          { label: tc("sidebar.sortByName"), checked: sort, icon: <IconListTree />, run: () => setSort(!sort) },
          { label: tc("sidebar.showHiddenProjects"), checked: showHidden, icon: <IconEye />, run: () => { setOpen(true); setShowHidden(!showHidden); } },
          { label: anyExpanded ? tc("sidebar.collapseAllProjects") : tc("sidebar.expandAllProjects"), icon: <IconChevronRight />, run: () => {
            setOpen(true); setExpanded(anyExpanded ? {} : Object.fromEntries(visibleProjects.map(p => [p.id, true])));
            if (anyExpanded) resetExpandedSessionLists();
          } },
        ]} />
        <button className="sec-add-btn" title={t("sidebar.addProjectTitle")} aria-label={t("sidebar.addProjectAria")} onClick={() => props.onNew({ kind: "add" })}><IconFolder /></button>
        <button className="sec-add-btn" title={t("sidebar.newProjectSession")} aria-label={t("sidebar.newProjectSession")} onClick={() => {
          const project = visibleProjects.find(p => p.id === active?.projectId) ?? visibleProjects[0];
          props.onNew(project ? { kind: "project", project } : { kind: "add" });
        }}><IconPlus /></button>
      </div>
    </div>
    <Collapsible open={open || !!query} className="sec-collapsible"><div className="sec-list">{items}</div></Collapsible>
  </>;
}

export function WorkspaceDialog(props: {
  target: WorkspaceTarget; projects: ProjectRecord[]; bots: BotConfig[]; busy: boolean;
  runtimes: RuntimeChoice[];
  remoteHosts: RemoteHostSummary[];
  gitPreferences?: GitPreferences;
  onConnectRemoteHost?: (hostId: string) => Promise<void> | void;
  onProject: (project: ProjectRecord) => void;
  onOpenRemoteTerminal?: (project: ProjectRecord) => void;
  onAdded: (project: ProjectRecord) => void; onClose: () => void;
  onCreate: (bot: string, runtime: InteractiveRuntimeType, options: SessionWorkspace) => Promise<void>;
}) {
  const { t } = useTranslation("projects");
  const { target, onClose, bots, runtimes, remoteHosts } = props;
  const choose = (window as Window & { __HAOAGENT_CHOOSE_PROJECT__?: () => Promise<string | null> }).__HAOAGENT_CHOOSE_PROJECT__;
  const initialHost = target.kind === "add" && target.hostId ? remoteHosts.find(h => h.id === target.hostId) : undefined;
  const initialSource: "local" | "wsl" | "remote" =
    target.kind === "add" && target.source === "remote"
      ? (initialHost?.kind === "wsl" ? "wsl" : "remote")
      : "local";
  const sshRemoteHosts = remoteHosts.filter(h => h.kind !== "wsl");
  const initialHostId = target.kind === "add" && target.hostId
    ? target.hostId
    : (sshRemoteHosts.find(h => h.state === "connected")?.id ?? sshRemoteHosts[0]?.id ?? "");
  const [root, setRoot] = useState("");
  const [addSource, setAddSource] = useState<"local" | "wsl" | "remote">(initialSource);
  const [wslSupported, setWslSupported] = useState(false);
  const [wslDistros, setWslDistros] = useState<WslDistroInfo[]>([]);
  const [selectedWslDistro, setSelectedWslDistro] = useState(initialHost?.kind === "wsl" ? (initialHost.wslDistro ?? "") : "");
  const [syncingWsl, setSyncingWsl] = useState(false);
  const wslSyncAttemptedRef = useRef<Set<string>>(new Set());
  const [remoteAddMode, setRemoteAddMode] = useState<"browse" | "mkdir" | "clone">("browse");
  const [selectedHostId, setSelectedHostId] = useState(initialHostId);
  const [browsePath, setBrowsePath] = useState("");
  const [browseHome, setBrowseHome] = useState("");
  const [browseEntries, setBrowseEntries] = useState<Array<{ name: string; path: string; isDirectory: boolean }>>([]);
  const [browsing, setBrowsing] = useState(false);
  const [createIfMissing, setCreateIfMissing] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [cloneUrl, setCloneUrl] = useState("");
  const [cloneFolderName, setCloneFolderName] = useState("");
  const [connectingHost, setConnectingHost] = useState(false);
  const defaults = target.kind === "project" ? target.project.preferences : undefined;
  const [botId, setBotId] = useState(
    target.kind === "bot"
      ? target.bot.id
      : target.kind === "channel"
        ? (target.channel.masterBotId ?? target.channel.memberBotIds[0])
        : (bots.find(b => b.id === defaults?.botId) ?? bots[0])?.id
  );
  const [selectedProject, setSelectedProject] = useState("");
  const [selectedRuntime, setSelectedRuntime] = useState<string>(runtimes.find(r => r.type === defaults?.runtime)?.type ?? "");
  const bot = bots.find(b => b.id === botId);
  const [initialization, setInitialization] = useState("");
  const [branch, setBranch] = useState("");
  const [gitUserName, setGitUserName] = useState("");
  const [mode, setMode] = useState<string>(target.kind === "bot" || (target.kind === "channel" && !target.current) ? "new" : defaults?.directory ?? "current");
  useEffect(() => {
    if (mode !== "new" || props.gitPreferences?.branchPrefixMode !== "git-user") return;
    let live = true;
    api.getGitIdentity().then((res) => { if (live) setGitUserName(res.name || ""); }).catch(() => {});
    return () => { live = false; };
  }, [mode, props.gitPreferences?.branchPrefixMode]);
  const normalizedBranch = props.gitPreferences
    ? (formatBranchSuggestion(branch, props.gitPreferences, gitUserName) || branch.trim())
    : branch.trim();
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const busy = props.busy || adding;
  const projectId = target.kind === "project" ? target.project.id : selectedProject || undefined;
  const sourceChannelId = target.kind === "channel" ? target.channel.id : undefined;
  const scope = projectId ? "projects" : sourceChannelId ? "channels" : "bots";
  const id = target.kind === "add" ? "" : projectId || sourceChannelId || botId;
  const project = target.kind === "project" ? target.project : props.projects.find(p => p.id === (target.kind === "channel" ? target.channel.projectId : selectedProject));
  const isRemoteProject = Boolean(project?.hostId);
  const projectRemoteHost = project?.hostId ? remoteHosts.find(h => h.id === project.hostId) : undefined;
  const selectedAddHost = remoteHosts.find(h => h.id === selectedHostId);
  const [remoteExecMode, setRemoteExecMode] = useState<"local-proxy" | "remote-cli">(
    target.kind === "channel" && isRemoteCli(target.channel) ? "remote-cli" : "local-proxy"
  );
  const [selectedModel, setSelectedModel] = useState("");
  const [selectedEffort, setSelectedEffort] = useState("");
  const pool = useRemotePool(projectRemoteHost);
  const { capabilities: remoteCapabilities, loading: probingRemoteRuntimes } = pool;
  const remoteRuntimes = remoteChoices(pool.runtimes);
  const hasRemoteCli = remoteRuntimes.length > 0;
  const useCli = isRemoteProject && remoteExecMode === "remote-cli";
  const effectiveRuntimes = useCli ? remoteRuntimes : runtimes;
  const preferred = target.kind === "channel" ? target.channel.session?.runtimeType : bot?.runtimeType;
  const runtime = effectiveRuntimes.find(r => r.type === (selectedRuntime || preferred)) ?? effectiveRuntimes[0];
  const remoteModels = useCli ? pool.runtimes.find(r => r.type === runtime?.type)?.models ?? [] : [];
  const model = remoteModels.find(m => m.id === selectedModel)?.id;
  const remoteEffortOptions = useCli && runtime
    ? getModelReasoningEffortOptions(remoteModels.find(m => m.id === model), runtime.type)
    : [];
  const effort = remoteEffortOptions.some(opt => opt.id === selectedEffort) ? selectedEffort : "";
  const authIssue = pool.runtimes
    .filter(r => r.authStatus === "unauthenticated")
    .map(r => localizeRuntimeAuthDetail(r) || t("workspace.authNeedsCredentials", { name: r.displayName }))
    .join(t("workspace.listSep"));
  const unavailableReason = pool.error || authIssue || t("workspace.noRemoteEngine");
  const [git, setGit] = useState<GitWorkspace>();
  const [gitError, setGitError] = useState("");

  const isRemoteLikeSource = addSource === "remote" || addSource === "wsl";
  useEffect(() => {
    if (target.kind !== "add") return;
    let live = true;
    api.listWslDistros().then((res) => {
      if (!live) return;
      setWslSupported(res.supported);
      setWslDistros(res.distros);
      if (res.distros.length > 0 && !selectedWslDistro) {
        const def = res.distros.find(d => d.isDefault) ?? res.distros[0];
        setSelectedWslDistro(def.name);
        if (def.registeredHostId && addSource === "wsl") {
          setSelectedHostId(def.registeredHostId);
        }
      }
    }).catch(() => {
      if (live) setWslSupported(false);
    });
    return () => { live = false; };
  }, [target.kind]);

  useEffect(() => {
    if (target.kind !== "add" || addSource !== "wsl" || !selectedWslDistro) return;
    const matched = wslDistros.find(d => d.name === selectedWslDistro);
    if (matched?.registeredHostId) {
      if (selectedHostId !== matched.registeredHostId) setSelectedHostId(matched.registeredHostId);
      return;
    }
    const existingHost = remoteHosts.find(h => h.kind === "wsl" && h.wslDistro === selectedWslDistro);
    if (existingHost) {
      if (selectedHostId !== existingHost.id) setSelectedHostId(existingHost.id);
      return;
    }
    const attemptKey = selectedWslDistro.toLowerCase();
    if (wslSyncAttemptedRef.current.has(attemptKey)) return;
    wslSyncAttemptedRef.current.add(attemptKey);
    let live = true;
    setSyncingWsl(true);
    api.syncWslHosts().then((res) => {
      if (!live) return;
      setWslDistros(res.distros);
      const synced = res.distros.find(d => d.name === selectedWslDistro);
      if (synced?.registeredHostId) setSelectedHostId(synced.registeredHostId);
    }).catch((err) => {
      if (live) setError(err instanceof Error ? err.message : String(err));
    }).finally(() => { if (live) setSyncingWsl(false); });
    return () => { live = false; };
  }, [target.kind, addSource, selectedWslDistro, wslDistros, remoteHosts, selectedHostId]);

  useEffect(() => {
    if (target.kind !== "add" || addSource !== "remote") return;
    if (!selectedHostId && sshRemoteHosts.length > 0) {
      setSelectedHostId(sshRemoteHosts.find(h => h.state === "connected")?.id ?? sshRemoteHosts[0].id);
    }
  }, [target.kind, addSource, selectedHostId, sshRemoteHosts]);

  const loadRemoteDir = async (hostId: string, dir = "") => {
    setBrowsing(true);
    setError("");
    try {
      const res = await api.browseRemoteHost(hostId, dir);
      setBrowsePath(res.path);
      if (res.home) setBrowseHome(res.home);
      setBrowseEntries(res.entries);
      if (res.path !== "/") setRoot(res.path);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBrowseEntries([]);
    } finally {
      setBrowsing(false);
    }
  };

  useEffect(() => {
    if (target.kind !== "add" || !isRemoteLikeSource) return;
    if (!selectedHostId || (addSource === "remote" && selectedAddHost?.state !== "connected")) return;
    void loadRemoteDir(selectedHostId, "");
  }, [target.kind, addSource, isRemoteLikeSource, selectedHostId, selectedAddHost?.state]);

  useEffect(() => {
    setSelectedModel("");
    setSelectedEffort("");
  }, [project?.hostId, remoteExecMode, runtime?.type, botId, pool.loading]);

  useEffect(() => {
    if (!id) {
      setGit(undefined);
      setGitError("");
      return;
    }
    if (isRemoteProject && projectRemoteHost?.state !== "connected") {
      setGit(undefined);
      setGitError(t("workspace.remoteHostDisconnectedGit"));
      return;
    }
    let live = true;
    setGit(undefined);
    setGitError("");
    api.gitWorkspace(scope, id).then(workspace => {
      if (!live) return;
      setGit(workspace);
      if (workspace.hasGit === false) setMode("current");
    }).catch(e => {
      if (!live) return;
      setGitError(e.message); setMode("current");
    });
    return () => { live = false; };
  }, [id, scope, isRemoteProject, projectRemoteHost?.state]);

  const connectHost = async (hostId: string) => {
    if (!hostId || connectingHost) return;
    setConnectingHost(true);
    setError("");
    try {
      if (props.onConnectRemoteHost) await props.onConnectRemoteHost(hostId);
      else await api.connectRemoteHost(hostId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setConnectingHost(false);
    }
  };

  const dialog = useWorkspaceDialog<HTMLFormElement>(onClose, busy);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || disabled) return;
    setError("");
    try {
      if (target.kind === "add") {
        setAdding(true);
        if (isRemoteLikeSource) {
          const parentDir = (browsePath || root.trim() || "/").trim();
          let targetPath = root.trim();
          if (remoteAddMode === "mkdir") {
            const created = await api.mkdirRemoteHost(selectedHostId, parentDir, newFolderName.trim());
            targetPath = created.path;
          } else if (remoteAddMode === "clone") {
            const cloned = await api.gitCloneRemoteHost(selectedHostId, parentDir, cloneUrl.trim(), cloneFolderName.trim() || undefined);
            targetPath = cloned.path;
          }
          const added = (await api.addProject(targetPath, selectedHostId, remoteAddMode === "browse" ? createIfMissing : false)).project;
          props.onAdded(added);
        } else {
          props.onAdded((await api.addProject(root.trim())).project);
        }
      } else if (bot && runtime) {
        const worktree = mode === "current" ? undefined : mode === "new" ? { branch: normalizedBranch, initializeWith: selectedAction?.id } : { path: mode };
        await props.onCreate(bot.id, runtime.type, {
          projectId,
          sourceChannelId,
          worktree,
          ...(isRemoteProject ? { remoteExecutionMode: remoteExecMode } : {}),
          ...(model ? { model } : {}),
          ...(useCli && effort ? { reasoningEffort: effort } : {}),
        });
      }
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setAdding(false); }
  };
  const addingProject = target.kind === "add";
  const title = addingProject ? t("workspace.addProjectTitle") : t("workspace.newSessionTitle");
  const remoteHostReady = addSource === "wsl"
    ? Boolean(selectedHostId && !syncingWsl)
    : selectedAddHost?.state === "connected";
  const remoteAddReady = remoteHostReady && (
    remoteAddMode === "browse"
      ? Boolean(root.trim())
      : remoteAddMode === "mkdir"
        ? Boolean((browsePath || root.trim()) && newFolderName.trim())
        : Boolean((browsePath || root.trim()) && cloneUrl.trim())
  );
  const disabled = addingProject
    ? (isRemoteLikeSource ? !selectedHostId || !remoteAddReady : !root.trim())
    : (isRemoteProject && projectRemoteHost?.state !== "connected") || !bot || !runtime || (mode !== "current" && (!git || git.hasGit === false)) || (mode === "new" && !branch.trim());
  const actions = project?.preferences?.actions ?? [];
  const selectedAction = actions.find(item => item.id === initialization);
  const directory = git?.directory || (target.kind === "channel" ? target.channel.workspaceRoot : project?.root || bot?.workspaceRoot);
  const trees = git?.worktrees.filter(w => w.path !== git.directory) ?? [];
  const sources = props.projects.filter(p => !p.preferences?.hidden || p.id === project?.id);
  const sourceOptions = sources.map(p => ({ value: p.id, label: p.name, sublabel: p.hostId ? t("workspace.remotePrefix", { path: p.root }) : p.root, icon: <ProjectMark project={p} /> }));
  const existing = mode !== "current" && mode !== "new";
  const currentRemoteParent = browsePath || root.trim() || browseHome || "/";
  return <div className="modal-backdrop" onClick={e => { if (!busy && e.target === e.currentTarget) onClose(); }}>
    <form ref={dialog} tabIndex={-1} className="modal project-dialog" role="dialog" aria-modal="true" aria-label={title} onSubmit={submit}>
      <div className="modal-header"><h3>{title}</h3><button className="icon-btn" type="button" aria-label={t("workspace.closeAria")} disabled={busy} onClick={onClose}><IconClose /></button></div>
      <div className="modal-body">
        {addingProject ? (
          <div className="field">
            <div className="project-modes" role="group" aria-label={t("workspace.projectLocationAria")} style={{ marginBottom: 8 }}>
              <button type="button" aria-pressed={addSource === "local"} onClick={() => { setAddSource("local"); setRoot(""); setError(""); }}>
                <IconFolder /><span>{t("workspace.localDir")}</span>{addSource === "local" && <IconCheck />}
              </button>
              {wslSupported && (
                <button type="button" aria-pressed={addSource === "wsl"} onClick={() => {
                  setAddSource("wsl");
                  setBrowsePath(""); setBrowseHome(""); setBrowseEntries([]); setRoot(""); setError("");
                  const def = wslDistros.find(d => d.name === selectedWslDistro) ?? wslDistros.find(d => d.isDefault) ?? wslDistros[0];
                  if (def) {
                    setSelectedWslDistro(def.name);
                    setSelectedHostId(def.registeredHostId ?? remoteHosts.find(h => h.kind === "wsl" && h.wslDistro === def.name)?.id ?? "");
                  }
                }}>
                  <IconTerminal /><span>{t("workspace.wslDistro")}</span>{addSource === "wsl" && <IconCheck />}
                </button>
              )}
              <button type="button" aria-pressed={addSource === "remote"} onClick={() => {
                setAddSource("remote");
                setBrowsePath(""); setBrowseHome(""); setBrowseEntries([]); setRoot(""); setError("");
                setSelectedHostId(sshRemoteHosts.find(h => h.state === "connected")?.id ?? sshRemoteHosts[0]?.id ?? "");
              }}>
                <IconGlobe /><span>{t("workspace.remoteHostSsh")}</span>{addSource === "remote" && <IconCheck />}
              </button>
            </div>
            {addSource === "local" ? (
              <>
                <label htmlFor="project-path">{t("workspace.projectDirLabel")}</label>
                <div className="project-path">
                  <input id="project-path" required autoFocus value={root} onChange={e => setRoot(e.target.value)} placeholder={t("workspace.localPathPlaceholder")} />
                  {choose && <button className="btn" type="button" onClick={async () => {
                    try { const dir = await choose(); if (dir) setRoot(dir); } catch (e) { setError(String(e)); }
                  }}><IconFolder /> {t("workspace.browse")}</button>}
                </div>
              </>
            ) : (
              <div className="remote-add-stack">
                {addSource === "wsl" ? (
                  <>
                    <label htmlFor="wsl-distro-select">{t("workspace.wslDistroLabel")}</label>
                    {wslDistros.length === 0 ? (
                      <div className="project-location">{t("workspace.wslNoDistros")}</div>
                    ) : (
                      <InspectorCompactSelect
                        ariaLabel={t("workspace.wslDistroLabel")}
                        value={selectedWslDistro}
                        options={wslDistros.map(d => ({
                          value: d.name,
                          label: `${d.name} (WSL ${d.version}${d.isDefault ? ` · ${t("workspace.wslDefaultTag")}` : ""})`,
                        }))}
                        onChange={(value) => {
                          setSelectedWslDistro(value);
                          setBrowsePath("");
                          setBrowseHome("");
                          setBrowseEntries([]);
                          setRoot("");
                          setError("");
                          const matched = wslDistros.find(d => d.name === value);
                          const existing = remoteHosts.find(h => h.kind === "wsl" && h.wslDistro === value);
                          setSelectedHostId(matched?.registeredHostId ?? existing?.id ?? "");
                        }}
                      />
                    )}
                  </>
                ) : (
                  <>
                    <label htmlFor="remote-host-select">{t("workspace.remoteHostLabel")}</label>
                    {sshRemoteHosts.length === 0 ? (
                      <div className="project-location">{t("workspace.noRemoteHosts")}</div>
                    ) : (
                      <InspectorCompactSelect
                        ariaLabel={t("workspace.selectRemoteHostAria")}
                        value={selectedHostId}
                        options={sshRemoteHosts.map(h => ({
                          value: h.id,
                          label: `${h.label} (${t(REMOTE_HOST_STATE_KEYS[h.state])})`,
                          sublabel: `${h.username}@${h.host}:${h.port}`,
                        }))}
                        onChange={(value) => {
                          setSelectedHostId(value);
                          setBrowsePath("");
                          setBrowseHome("");
                          setBrowseEntries([]);
                          setRoot("");
                          setError("");
                        }}
                      />
                    )}
                  </>
                )}
                {addSource === "remote" && selectedHostId && selectedAddHost?.state !== "connected" && (
                  <button
                    type="button"
                    className="btn xs"
                    style={{ alignSelf: "flex-start" }}
                    disabled={connectingHost || selectedAddHost?.state === "connecting"}
                    onClick={() => void connectHost(selectedHostId)}
                  >
                    {connectingHost || selectedAddHost?.state === "connecting" ? t("workspace.connecting") : t("workspace.connectRemoteHost")}
                  </button>
                )}
                {selectedHostId && remoteHostReady && (
                  <>
                        <div className="remote-add-tabs" role="group" aria-label={t("workspace.remoteAddModeAria")}>
                          <button type="button" aria-pressed={remoteAddMode === "browse"} onClick={() => { setRemoteAddMode("browse"); setError(""); }}>
                            <IconFolder size={13} /> {t("workspace.modeBrowse")}
                          </button>
                          <button type="button" aria-pressed={remoteAddMode === "mkdir"} onClick={() => { setRemoteAddMode("mkdir"); setError(""); }}>
                            <IconPlus size={13} /> {t("workspace.modeMkdir")}
                          </button>
                          <button type="button" aria-pressed={remoteAddMode === "clone"} onClick={() => { setRemoteAddMode("clone"); setError(""); }}>
                            <IconGitFork size={13} /> {t("workspace.modeClone")}
                          </button>
                        </div>
                        <div className="remote-browser">
                          <div className="remote-browser-head">
                            <span className="remote-browser-path" title={currentRemoteParent}>{currentRemoteParent}</span>
                            {browseHome && browsePath !== browseHome && (
                              <button type="button" className="btn xs" disabled={browsing} onClick={() => void loadRemoteDir(selectedHostId, browseHome)}>
                                {t("workspace.homeDir")}
                              </button>
                            )}
                            <button type="button" className="btn xs" disabled={browsing} onClick={() => void loadRemoteDir(selectedHostId, browsePath || "")}>
                              <IconRefresh size={11} />
                            </button>
                          </div>
                          <div className="remote-browser-list">
                            {browsePath && browsePath !== "/" && (
                              <button
                                type="button"
                                className="remote-browser-row"
                                disabled={browsing}
                                onClick={() => void loadRemoteDir(selectedHostId, browsePath.replace(/\/[^/]+$/, "") || "/")}
                              >
                                <IconFolder size={12} /> <span>{t("workspace.parentDir")}</span>
                              </button>
                            )}
                            {browsing ? (
                              <div className="remote-browser-empty">{t("workspace.readingRemoteDir")}</div>
                            ) : browseEntries.length === 0 ? (
                              <div className="remote-browser-empty">{t("workspace.noSubfolders")}</div>
                            ) : (
                              browseEntries.map(entry => (
                                <button
                                  key={entry.path}
                                  type="button"
                                  className="remote-browser-row"
                                  onClick={() => void loadRemoteDir(selectedHostId, entry.path)}
                                >
                                  <IconFolder size={12} /> <span className="project-text">{entry.name}</span>
                                </button>
                              ))
                            )}
                          </div>
                        </div>
                        {remoteAddMode === "browse" && (
                          <>
                            <label htmlFor="project-path">{t("workspace.remotePathLabel")}</label>
                            <div className="project-path">
                              <input
                                id="project-path"
                                required
                                value={root}
                                onChange={e => setRoot(e.target.value)}
                                placeholder={t("workspace.remotePathPlaceholder")}
                              />
                              <button
                                className="btn"
                                type="button"
                                disabled={browsing}
                                onClick={() => void loadRemoteDir(selectedHostId, root.trim() || "")}
                              >
                                {t("workspace.go")}
                              </button>
                            </div>
                            <label className="remote-inline-check">
                              <input type="checkbox" checked={createIfMissing} onChange={e => setCreateIfMissing(e.target.checked)} />
                              <span>{t("workspace.createIfMissing")}</span>
                            </label>
                          </>
                        )}
                        {remoteAddMode === "mkdir" && (
                          <>
                            <label htmlFor="remote-new-folder">{t("workspace.newFolderLabel", { parent: currentRemoteParent })}</label>
                            <input
                              id="remote-new-folder"
                              required
                              autoFocus
                              maxLength={160}
                              value={newFolderName}
                              onChange={e => setNewFolderName(e.target.value)}
                              placeholder={t("workspace.newFolderPlaceholder")}
                            />
                          </>
                        )}
                        {remoteAddMode === "clone" && (
                          <>
                            <label htmlFor="remote-clone-url">{t("workspace.cloneUrlLabel", { parent: currentRemoteParent })}</label>
                            <input
                              id="remote-clone-url"
                              required
                              autoFocus
                              maxLength={2048}
                              value={cloneUrl}
                              onChange={e => setCloneUrl(e.target.value)}
                              placeholder={t("workspace.cloneUrlPlaceholder")}
                            />
                            <label htmlFor="remote-clone-name">{t("workspace.cloneNameLabel")}</label>
                            <input
                              id="remote-clone-name"
                              maxLength={160}
                              value={cloneFolderName}
                              onChange={e => setCloneFolderName(e.target.value)}
                              placeholder={t("workspace.cloneNamePlaceholder")}
                            />
                          </>
                        )}
                        {addSource === "wsl" && isWslMountPath(remoteAddMode === "browse" ? (root.trim() || currentRemoteParent) : currentRemoteParent) && (
                          <div className="project-location" role="status" style={{ color: "var(--color-warning)" }}>
                            {t("workspace.wslMountWarning")}
                          </div>
                        )}
                      </>
                    )}
              </div>
            )}
          </div>
        ) : <>
          <div className="project-identity">
            {project ? <ProjectMark project={project} /> : <IconFolder size={24} />}
            <div>
              {target.kind === "bot" || (target.kind === "project" && sources.length > 1) ?
                <InspectorCompactSelect ariaLabel={t("workspace.selectProjectAria")} value={project?.id ?? ""}
                  options={target.kind === "bot" ? [{ value: "", label: t("workspace.botWorkspace"), icon: <IconFolder /> }, ...sourceOptions] : sourceOptions}
                  onChange={value => {
                    if (target.kind === "project") props.onProject(sources.find(p => p.id === value)!);
                    else { setSelectedProject(value); setSelectedRuntime(""); setRemoteExecMode("local-proxy"); setMode("new"); setError(""); }
                  }} /> : <strong className="project-text">{project?.name || (target.kind === "channel" && target.channel.name)}</strong>}
              <div className="project-text project-location" title={directory}>
                {project?.hostId && projectRemoteHost ? `${projectRemoteHost.label}:${directory}` : (directory || t("workspace.botWorkspace"))}
              </div>
            </div>
          </div>
          {isRemoteProject && projectRemoteHost && projectRemoteHost.state !== "connected" && (
            <div className="field">
              <div className="project-location">
                {t("workspace.remoteHostStatus", { label: projectRemoteHost.label, state: t(REMOTE_HOST_STATE_KEYS[projectRemoteHost.state]) })}
              </div>
              <button
                type="button"
                className="btn xs"
                style={{ alignSelf: "flex-start" }}
                disabled={connectingHost || projectRemoteHost.state === "connecting"}
                onClick={() => void connectHost(projectRemoteHost.id)}
              >
                {connectingHost || projectRemoteHost.state === "connecting" ? t("workspace.connecting") : t("workspace.connectRemoteHost")}
              </button>
            </div>
          )}
          {isRemoteProject && projectRemoteHost?.state === "connected" && (
            <>
              <div className="remote-caps-strip">
                <span className="remote-cap-pill">{t("workspace.hostPill", { label: projectRemoteHost.label })}</span>
                {probingRemoteRuntimes ? (
                  <span>{t("workspace.probingRemote")}</span>
                ) : remoteCapabilities && (
                  <>
                    <span className="remote-cap-pill">{remoteCapabilities.platform}</span>
                    {remoteCapabilities.hasGit && <span className="remote-cap-pill">Git</span>}
                    {remoteCapabilities.hasTmux && <span className="remote-cap-pill">{t("workspace.tmuxKeepalive")}</span>}
                    {remoteCapabilities.hasNode && <span className="remote-cap-pill">Node</span>}
                  </>
                )}
                <button type="button" className="btn xs" disabled={probingRemoteRuntimes || busy} onClick={() => void pool.refresh()}>
                  <IconRefresh size={12} /> {t("workspace.refreshRemoteCli")}
                </button>
              </div>
              {!probingRemoteRuntimes && (!hasRemoteCli || authIssue) && <div className="project-location" role="status">{unavailableReason}</div>}
              <div className="field">
                <label>{t("workspace.execModeLabel")}</label>
                <div className="project-modes" role="group" aria-label={t("workspace.execModeAria")}>
                  <button type="button" aria-pressed={remoteExecMode === "local-proxy"} onClick={() => { setRemoteExecMode("local-proxy"); setSelectedRuntime(""); setError(""); }}>
                    <span>{t("workspace.localProxy")}</span>
                    <small className="project-text">{t("workspace.localProxySub")}</small>
                    {remoteExecMode === "local-proxy" && <IconCheck />}
                  </button>
                  <button
                    type="button"
                    aria-pressed={remoteExecMode === "remote-cli"}
                    disabled={!hasRemoteCli}
                    title={hasRemoteCli ? t("workspace.remoteCliTitle") : unavailableReason}
                    onClick={() => { setRemoteExecMode("remote-cli"); setSelectedRuntime(""); setError(""); }}
                  >
                    <span>{t("workspace.remoteCli")}</span>
                    <small className="project-text">{probingRemoteRuntimes ? t("workspace.probingShort") : hasRemoteCli ? t("workspace.availableCount", { count: remoteRuntimes.length }) : t("workspace.noneAvailable")}</small>
                    {remoteExecMode === "remote-cli" && <IconCheck />}
                  </button>
                </div>
                <div className="project-location">
                  {remoteExecMode === "local-proxy"
                    ? t("workspace.localProxyDesc")
                    : t("workspace.remoteCliDesc")}
                </div>
                <div className="project-location">{t("workspace.noCheckpointHint")}</div>
              </div>
            </>
          )}
          <div className="form-row-2">
            <div className="field"><label>{t("workspace.botLabel")}</label><InspectorCompactSelect ariaLabel={t("workspace.botLabel")} showIcon value={bot?.id ?? t("workspace.noBotAvailable")}
              disabled={target.kind !== "project" || !bots.length} options={bots.map(b => ({ value: b.id, label: b.name, icon: <BotAvatar value={b.avatar} size="xs" /> }))}
              onChange={value => { setBotId(value); setSelectedRuntime(""); setError(""); }} /></div>
            <div className="field"><label>{isRemoteProject && remoteExecMode === "remote-cli" ? t("workspace.remoteAgentLabel") : t("workspace.agentLabel")}</label><InspectorCompactSelect ariaLabel={t("workspace.agentLabel")} showIcon
              value={runtime?.type ?? (probingRemoteRuntimes && remoteExecMode === "remote-cli" ? t("workspace.probingShort") : t("workspace.noEngineAvailable"))}
              disabled={!runtime} options={effectiveRuntimes.map(r => ({ value: r.type, label: r.label, icon: <RuntimeBrandIcon type={r.type} size={17} /> }))}
              onChange={setSelectedRuntime} /></div>
          </div>
          {useCli && runtime && (
            <div className="field">
              <label>{t("workspace.remoteModelLabel")}</label>
              <InspectorCompactSelect ariaLabel={t("workspace.remoteModelLabel")} value={model ?? ""} disabled={!remoteModels.length}
                options={[
                  { value: "", label: t("workspace.remoteCliDefault") },
                  ...remoteModels.map(m => ({ value: m.id, label: m.label || m.id, sublabel: m.providerLabel || m.id })),
                ]}
                onChange={setSelectedModel} />
              {!remoteModels.length && <div className="project-location">{t("workspace.noRemoteModels")}</div>}
            </div>
          )}
          {useCli && runtime && remoteEffortOptions.length > 0 && (
            <div className="field">
              <label>{t("workspace.reasoningEffortLabel")}</label>
              <InspectorCompactSelect ariaLabel={t("workspace.reasoningEffortLabel")} value={effort}
                options={[
                  { value: "", label: t("workspace.remoteCliDefault") },
                  ...remoteEffortOptions.map((opt, index) => ({
                    value: opt.id,
                    label: getReasoningEffortMeta(opt.id, opt, { index, total: remoteEffortOptions.length }).label,
                  })),
                ]}
                onChange={setSelectedEffort} />
            </div>
          )}
          <div className="field">
            <label>{t("workspace.workdirLabel")}</label>
            <div className="project-modes" role="group" aria-label={t("workspace.workdirLabel")}>
              <button type="button" aria-pressed={mode === "current"} onClick={() => { setMode("current"); setError(""); }}>
                <IconFolder /><span>{t("workspace.currentDir")}</span>{git && git.hasGit !== false && <small className="project-text" title={git.branch}>{git.branch}</small>}{mode === "current" && <IconCheck />}
              </button>
              <button type="button" aria-pressed={mode === "new"} disabled={!git || git.hasGit === false} onClick={() => { setMode("new"); setError(""); }}>
                <IconGitFork /><span>{t("workspace.newWorktree")}</span>{mode === "new" && <IconCheck />}
              </button>
            </div>
            {!!trees.length && <InspectorCompactSelect ariaLabel={t("workspace.existingWorktreeAria")} showIcon value={existing ? mode : t("workspace.selectExistingWorktree")}
              options={trees.map(w => ({ value: w.path, label: w.branch, sublabel: w.path, icon: <IconGitFork /> }))}
              onChange={value => { setMode(value); setError(""); }} />}
            {existing && <div className="project-location">{mode}</div>}
          </div>
          {mode === "new" && git && git.hasGit !== false && <div className="field"><label htmlFor="project-branch">{t("workspace.newBranchLabel", { branch: git.branch })}</label>
            <input id="project-branch" autoFocus maxLength={160} value={branch} required placeholder="feature/…" onChange={e => setBranch(e.target.value)} />
            {normalizedBranch && normalizedBranch !== branch.trim() && (
              <div className="project-location">{t("workspace.branchNormalizedPreview", { branch: normalizedBranch })}</div>
            )}</div>}
          {mode === "new" && git && git.hasGit !== false && !isRemoteProject && !!actions.length && <div className="field">
            <label htmlFor="project-initialization">{t("workspace.initBeforeStartLabel")}</label>
            <FormSelect
              id="project-initialization"
              ariaLabel={t("workspace.initBeforeStartLabel")}
              value={selectedAction?.id ?? ""}
              popoverTitle={t("workspace.selectInitScript")}
              popoverWidth={280}
              options={[
                { value: "", label: t("workspace.noInitScript") },
                ...actions.map(item => ({ value: item.id, label: item.name, sublabel: item.command })),
              ]}
              onChange={setInitialization}
            />
            {selectedAction && <div className="project-location">{selectedAction.command}<div>{t("workspace.initConfirmHint")}</div></div>}
          </div>}
          {git?.hasGit === false && git.directory && <div className="project-location">{git.gitMissing ? t("settings.gitNotInstalled") : t("settings.notGitRepository")}</div>}
          {gitError && <div className="project-location">{gitError}</div>}
          {isRemoteProject && project && props.onOpenRemoteTerminal && (
            <div className="field">
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => { props.onOpenRemoteTerminal?.(project); onClose(); }}
              >
                <IconTerminal size={14} /> {t("workspace.openRemoteTerminalWithPath", { path: project.root })}
              </button>
            </div>
          )}
        </>}
        {error && <div className="project-error" role="alert">{error}</div>}
      </div>
      <div className="modal-footer"><button type="button" className="btn" disabled={busy} onClick={onClose}>{t("workspace.cancel")}</button>
        <button className="btn primary" disabled={disabled || busy}>
          {busy ? t("workspace.processing") : addingProject
            ? (isRemoteLikeSource && remoteAddMode === "mkdir" ? t("workspace.submitMkdirAdd") : isRemoteLikeSource && remoteAddMode === "clone" ? t("workspace.submitCloneAdd") : t("workspace.addProjectTitle"))
            : mode === "new" ? t("workspace.submitCreateWorktree") : t("workspace.newSessionTitle")}
        </button></div>
    </form>
  </div>;
}
