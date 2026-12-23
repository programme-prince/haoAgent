import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  getModelReasoningEffortOptions,
  getReasoningEffortMeta,
  type BotConfig,
  type ChannelRecord,
  type GitWorkspace,
  type InteractiveRuntimeType,
  type ProjectRecord,
  type RemoteHostSummary,
  type ReorderDirection,
} from "@haoagent/shared";
import { isRemoteCli, remoteChoices, useRemotePool, type SessionWorkspace } from "../remote-cli.js";
import { api } from "../api.js";
import { IconArrowDown, IconArrowUp, IconCheck, IconChevronRight, IconClose, IconEdit, IconEye, IconFilter, IconFolder, IconGitFork, IconGlobe, IconListTree, IconMoreHorizontal, IconPlus, IconRefresh, IconSearch, IconSettings, IconSubSession, IconTerminal, IconTrash, RuntimeBrandIcon } from "../icons.js";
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
  resolveProjectSessionGrouping,
  resolveRootSubsessionState,
  sliceVisibleProjectSessions,
  type ProjectBotSessionGroup,
} from "../sidebar-sessions.js";
import "./projects.css";

export type WorkspaceTarget =
  | { kind: "add"; source?: "local" | "remote"; hostId?: string }
  | { kind: "project"; project: ProjectRecord }
  | { kind: "bot"; bot: BotConfig }
  | { kind: "channel"; channel: ChannelRecord; current?: boolean };

const REMOTE_HOST_STATE_LABELS: Record<RemoteHostSummary["state"], string> = {
  disconnected: "未连接",
  connecting: "连接中",
  connected: "已连接",
  reconnecting: "重连中",
  "reconnection-failed": "重连失败",
  "auth-failed": "认证失败",
  error: "连接失败",
};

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
  onSearch: (id: string) => void; onVisibility: (project: ProjectRecord) => void;
  onReorder?: (project: ProjectRecord, direction: ReorderDirection) => void;
  onSetOrder?: (ids: string[]) => void;
}) {
  const { t } = useTranslation("common");
  const [open, setOpen] = useState(true);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [expandedSessionLists, setExpandedSessionLists] = useState<Record<string, boolean>>({});
  const [collapsedWorktrees, setCollapsedWorktrees] = useState<Record<string, boolean>>({});
  const [collapsedBotGroups, setCollapsedBotGroups] = useState<Record<string, boolean>>({});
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
  const { active, query } = props;
  useEffect(() => {
    setSubsessionOverrides({});
  }, [active?.id]);
  useEffect(() => {
    const id = active?.projectId;
    if (!id || !active || active.type !== "dm") return;
    setOpen(true);
    setExpanded(prev => ({ ...prev, [id]: true }));
    const project = props.projects.find(p => p.id === id);
    if (!project) return;
    const worktreeKey = getProjectWorktreeGroupKey(project.root, active).key;
    const groupKey = `${id}:${worktreeKey}`;
    setCollapsedWorktrees(prev => (prev[groupKey] ? { ...prev, [groupKey]: false } : prev));
    let rootChannel = active;
    const seen = new Set<string>([rootChannel.id]);
    while (rootChannel.session?.parentSessionId) {
      const parent = props.channels.find(c => c.id === rootChannel.session?.parentSessionId && c.projectId === id);
      if (!parent || seen.has(parent.id)) break;
      seen.add(parent.id);
      rootChannel = parent;
    }
    const botKey = rootChannel.memberBotIds[0] ? `bot:${rootChannel.memberBotIds[0]}` : "bot:unknown";
    const flatBotKey = `${id}:${botKey}`;
    const nestedBotKey = `${groupKey}:${botKey}`;
    setCollapsedBotGroups(prev => {
      if (!prev[flatBotKey] && !prev[nestedBotKey]) return prev;
      return { ...prev, [flatBotKey]: false, [nestedBotKey]: false };
    });
  }, [active?.id, active?.type, active?.projectId, active?.workspaceRoot, active?.worktreeBranch, props.projects, props.channels]);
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
          matches(botById.get(c.memberBotIds[0])?.name || "")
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
    const { groups, hasWorktrees, botGroups, hasMultipleBots } = buildProjectSidebarModel({
      project,
      allSessions: all,
      visibleRows: rows,
    });
    const renderProjectSession = (
      c: ChannelRecord,
      indentLevel: 0 | 1 | 2,
      inWorktreeGroup: boolean,
      inBotGroup: boolean,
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
      const rt = c.session?.runtimeType;
      const isChild = Boolean(c.session?.parentSessionId);
      const isRenaming = props.inlineRename?.kind === "channel" && props.inlineRename.id === c.id;
      const indentClass = indentLevel === 2 ? "in-nested-group" : indentLevel === 1 ? "in-group" : "";
      const tooltipParts = [
        bot?.name,
        c.worktreeBranch,
        c.hostId ? (isRemoteCli(c) ? "远端 CLI" : "本地代理") : undefined,
        c.name,
      ].filter(Boolean);
      const iconEl = inBotGroup ? (
        isChild ? (
          <span className="project-session-type-icon sub" aria-hidden="true">
            <IconSubSession size={12.5} />
          </span>
        ) : null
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
            ariaLabel={`重命名会话 ${c.name}`}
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
            title={`来自群聊「${c.sourceGroupName || c.sourceGroupId}」`}
            aria-label={`来自群聊 ${c.sourceGroupName || c.sourceGroupId}`}
          >
            群
          </span>
        )}
        {subsessionInfo && !query && (!subsessionInfo.isOpen ? (
          <button
            type="button"
            className={`bot-session-count is-toggle ${subsessionInfo.hasActiveDescendant ? "has-active" : ""} ${subsessionInfo.attentionCount > 0 ? "has-attention" : subsessionInfo.busyCount > 0 ? "has-busy" : ""}`}
            aria-expanded={false}
            aria-label={`展开「${c.name}」的 ${subsessionInfo.count} 个分会话`}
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
            aria-label={`收起「${c.name}」的 ${subsessionInfo.count} 个分会话`}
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
          ? (!rt && <span className="activity-spinner" title="运行中" aria-label="运行中" />)
          : props.attention.has(c.id) && <span className="session-unread-dot" />}
      </div>;
    };
    const renderVisibleRoot = (
      c: ChannelRecord,
      indentLevel: 0 | 1 | 2,
      inWorktreeGroup: boolean,
      inBotGroup: boolean,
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
      const stripIndentClass = indentLevel === 2 ? "in-nested-group" : indentLevel === 1 ? "in-group" : "";
      return <React.Fragment key={c.id}>
        {renderProjectSession(
          c,
          indentLevel,
          inWorktreeGroup,
          inBotGroup,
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
      indentLevel: 0 | 1 | 2,
      inWorktreeGroup: boolean,
      inBotGroup: boolean,
    ) => {
      const showAll = Boolean(query || expandedSessionLists[sliceKey]);
      const slice = sliceVisibleProjectSessions({
        rows: sliceRows,
        showAll,
        queryActive: Boolean(query),
      });
      const { visibleRoots, hiddenSessionCount, sessionListCanToggle } = slice;
      const moreIndentClass = indentLevel === 2 ? "in-nested-group" : indentLevel === 1 ? "in-group" : "";
      return <>
        {visibleRoots.map(c => renderVisibleRoot(c, indentLevel, inWorktreeGroup, inBotGroup, slice))}
        {sessionListCanToggle && (
          <button
            type="button"
            className={`project-session-more ${moreIndentClass}`}
            aria-expanded={showAll}
            onClick={() => toggleSessionList(sliceKey)}
          >
            <span>
              {showAll ? "收起" : `查看全部（${hiddenSessionCount}）`}
            </span>
          </button>
        )}
      </>;
    };
    const renderBotGroups = (
      groupsByBot: ProjectBotSessionGroup[],
      scopeKey: string,
      inWorktreeGroup: boolean,
    ) => groupsByBot.map(botGroup => {
      const bot = botById.get(botGroup.botId);
      const botLabel = bot?.name || botGroup.botId || "未知 Bot";
      const botGroupKey = `${scopeKey}:${botGroup.key}`;
      const hasActiveInBotGroup = botGroup.rows.some(r => r.id === active?.id);
      const botGroupOpen = !collapsedBotGroups[botGroupKey] || !!query;
      const botGroupHasAttention = !botGroupOpen && botGroup.rows.some(r => props.attention.has(r.id));
      const botGroupHasBusy = !botGroupOpen && botGroup.rows.some(r => Boolean(r.session?.busy));
      const rootCount = countTopLevelSessions(botGroup.rows);
      return <div key={botGroupKey} className={`project-bot-group ${inWorktreeGroup ? "in-worktree" : ""}`}>
        <button
          type="button"
          className={`project-bot-toggle ${inWorktreeGroup ? "in-worktree" : ""} ${!botGroupOpen && hasActiveInBotGroup ? "active" : ""} ${botGroupHasBusy ? "is-busy" : ""}`}
          title={`${botLabel}（${rootCount} 个会话）${botGroupHasBusy ? " · 运行中" : ""}`}
          aria-expanded={botGroupOpen}
          onClick={() => setCollapsedBotGroups(prev => ({ ...prev, [botGroupKey]: botGroupOpen }))}
        >
          <IconChevronRight size={11} className={`disclosure-chevron ${botGroupOpen ? "open" : ""}`} />
          <span className="project-bot-toggle-avatar" aria-hidden="true">
            <BotAvatar value={bot?.avatar} size="xs" />
          </span>
          <span className="project-text">{botLabel}</span>
          {botGroupHasAttention && <span className="session-unread-dot" />}
          <span className="project-worktree-count">{rootCount}</span>
        </button>
        {botGroupOpen && renderSessionSlice(botGroup.rows, botGroupKey, inWorktreeGroup ? 2 : 1, inWorktreeGroup, true)}
      </div>;
    });
    const sessionGrouping = resolveProjectSessionGrouping(project.preferences);
    const useWorktreeGrouping = sessionGrouping === "worktree" && groups.length > 0;
    const isRenamingProject = props.inlineRename?.kind === "project" && props.inlineRename.id === project.id;
    const projectHasBusy = !shown && all.some(c => Boolean(c.session?.busy));
    const remoteHost = project.hostId ? remoteHostById.get(project.hostId) : undefined;
    const projectTitle = remoteHost
      ? `${remoteHost.label} (${REMOTE_HOST_STATE_LABELS[remoteHost.state]}):${project.root}${projectHasBusy ? "\n有会话运行中" : ""}`
      : projectHasBusy ? `${project.root}\n有会话运行中` : project.root;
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
              ariaLabel={`重命名项目 ${project.name}`}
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
                      ? `${remoteHost.label} · ${REMOTE_HOST_STATE_LABELS[remoteHost.state]}（点击连接）`
                      : `${remoteHost.label} · ${REMOTE_HOST_STATE_LABELS[remoteHost.state]}`
                    : "远程主机"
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
                <span className="project-text">{remoteHost?.label ?? "SSH"}</span>
              </span>
            )}
            {project.preferences?.hidden && <small>{t("sidebar.hidden", "已隐藏")}</small>}
          </button>
        )}
        {!shown && all.some(c => props.attention.has(c.id)) && <span className="session-unread-dot" />}
        {!!all.length && !query && <button type="button" className="sec-add-btn project-action" aria-label={`展开或收起 ${project.name}`} aria-expanded={!!shown}
          onClick={() => setExpanded(prev => ({ ...prev, [project.id]: !shown }))}>
          <IconChevronRight size={12} className={`disclosure-chevron ${shown ? "open" : ""}`} />
        </button>}
        <SidebarMenu className="project-action" title={`${project.name} 的更多操作`} icon={<IconMoreHorizontal />} entries={[
          { label: t("actions.rename", "重命名"), icon: <IconEdit />, run: () => props.onStartRenameProject(project) },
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
                  { label: t("actions.moveUp", "上移"), icon: <IconArrowUp size={14} />, disabled: visibleIndex <= 0, run: () => moveVisible("up") },
                  { label: t("actions.moveDown", "下移"), icon: <IconArrowDown size={14} />, disabled: visibleIndex < 0 || visibleIndex >= visibleProjects.length - 1, run: () => moveVisible("down") },
                ];
              })()
            : []),
          { label: t("sidebar.projectSettings", "项目设置"), icon: <IconSettings />, run: () => props.onSettings(project) },
          ...(project.hostId && remoteHost && remoteHost.state !== "connected" && props.onConnectRemoteHost
            ? [{ label: `连接 ${remoteHost.label}`, icon: <IconGlobe />, run: () => props.onConnectRemoteHost?.(remoteHost.id) }]
            : []),
          ...(project.hostId && props.onOpenRemoteTerminal ? [{ label: "打开远程终端", icon: <IconTerminal />, run: () => props.onOpenRemoteTerminal?.(project) }] : []),
          { label: t("sidebar.searchProjectSessions", "搜索项目会话"), icon: <IconSearch />, run: () => props.onSearch(project.id) },
          { label: project.preferences?.hidden ? t("sidebar.showInSidebar", "在侧栏中显示") : t("sidebar.hideInSidebar", "在侧栏中隐藏"), icon: <IconEye />, run: () => props.onVisibility(project) },
          { label: t("sidebar.removeProject", "移除项目"), icon: <IconTrash />, danger: true, run: () => props.onRemove(project) },
        ]} />
        <button type="button" className="sec-add-btn project-action" title={`为 ${project.name} 新建会话`} aria-label={`为 ${project.name} 新建会话`} onClick={create}><IconPlus /></button>
      </div>
      {shown && (useWorktreeGrouping ? groups.map(group => {
        const groupKey = `${project.id}:${group.key}`;
        const hasActiveInGroup = group.rows.some(r => r.id === active?.id);
        const groupOpen = !collapsedWorktrees[groupKey] || !!query;
        const groupHasAttention = !groupOpen && group.rows.some(r => props.attention.has(r.id));
        const groupHasBusy = !groupOpen && group.rows.some(r => Boolean(r.session?.busy));
        return <div key={groupKey} className="project-worktree-group">
          <button type="button" className={`project-worktree-toggle ${!groupOpen && hasActiveInGroup ? "active" : ""} ${groupHasBusy ? "is-busy" : ""}`}
            title={`${group.label}\n${group.workspaceRoot}${groupHasBusy ? "\n有会话运行中" : ""}`}
            aria-expanded={groupOpen}
            onClick={() => setCollapsedWorktrees(prev => ({ ...prev, [groupKey]: groupOpen }))}>
            <IconChevronRight size={11} className={`disclosure-chevron ${groupOpen ? "open" : ""}`} />
            {group.isWorktree ? <IconGitFork size={12} /> : <IconFolder size={12} />}
            <span className="project-text">{group.label}</span>
            {groupHasAttention
              ? <span className="session-unread-dot" />
              : groupHasBusy && <span className="activity-spinner" title="运行中" aria-label="运行中" />}
            <span className="project-worktree-count">{countTopLevelSessions(group.rows)}</span>
          </button>
          {groupOpen && (
            group.hasMultipleBots
              ? renderBotGroups(group.botGroups, groupKey, true)
              : renderSessionSlice(group.rows, groupKey, 1, true, false)
          )}
        </div>;
      }) : (
        hasMultipleBots
          ? renderBotGroups(botGroups, project.id, false)
          : renderSessionSlice(rows, project.id, 0, false, false)
      ))}
    </div>];
  });
  return <>
    <div className="sec-header">
      <button type="button" className="sec-toggle" aria-expanded={open || !!query} onClick={() => setOpen(!open)}>
        <IconChevronRight size={12} className={`disclosure-chevron ${open || query ? "open" : ""}`} />{t("sidebar.projects", "项目")}
      </button>
      <div className="sec-actions">
        <SidebarMenu className="sec-hover-action" title={t("sidebar.projectOptions", "项目选项")} icon={<IconFilter size={15} />} entries={[
          { label: t("sidebar.sortByName", "按名称排序"), checked: sort, icon: <IconListTree />, run: () => setSort(!sort) },
          { label: t("sidebar.showHiddenProjects", "显示隐藏的项目"), checked: showHidden, icon: <IconEye />, run: () => { setOpen(true); setShowHidden(!showHidden); } },
          { label: anyExpanded ? t("sidebar.collapseAllProjects", "折叠所有项目") : t("sidebar.expandAllProjects", "展开所有项目"), icon: <IconChevronRight />, run: () => {
            setOpen(true); setExpanded(anyExpanded ? {} : Object.fromEntries(visibleProjects.map(p => [p.id, true])));
          } },
        ]} />
        <button className="sec-add-btn" title="添加项目（本地或远程 SSH）" aria-label="添加项目" onClick={() => props.onNew({ kind: "add" })}><IconFolder /></button>
        <button className="sec-add-btn" title="新建项目会话" aria-label="新建项目会话" onClick={() => {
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
  onConnectRemoteHost?: (hostId: string) => Promise<void> | void;
  onProject: (project: ProjectRecord) => void;
  onOpenRemoteTerminal?: (project: ProjectRecord) => void;
  onAdded: (project: ProjectRecord) => void; onClose: () => void;
  onCreate: (bot: string, runtime: InteractiveRuntimeType, options: SessionWorkspace) => Promise<void>;
}) {
  const { target, onClose, bots, runtimes, remoteHosts } = props;
  const choose = (window as Window & { __HAOAGENT_CHOOSE_PROJECT__?: () => Promise<string | null> }).__HAOAGENT_CHOOSE_PROJECT__;
  const initialSource = target.kind === "add" && target.source === "remote" ? "remote" : "local";
  const initialHostId = target.kind === "add" && target.hostId
    ? target.hostId
    : (remoteHosts.find(h => h.state === "connected")?.id ?? remoteHosts[0]?.id ?? "");
  const [root, setRoot] = useState("");
  const [addSource, setAddSource] = useState<"local" | "remote">(initialSource);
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
  const [mode, setMode] = useState<string>(target.kind === "bot" || (target.kind === "channel" && !target.current) ? "new" : defaults?.directory ?? "current");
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
    .map(r => r.authDetail || `${r.displayName} 需要登录或配置凭据`)
    .join("；");
  const unavailableReason = pool.error || authIssue || "未检测到可用的远端引擎，目前支持 Codex、Claude 和 Pi。";
  const [git, setGit] = useState<GitWorkspace>();
  const [gitError, setGitError] = useState("");

  useEffect(() => {
    if (target.kind !== "add" || addSource !== "remote") return;
    if (!selectedHostId && remoteHosts.length > 0) {
      setSelectedHostId(remoteHosts.find(h => h.state === "connected")?.id ?? remoteHosts[0].id);
    }
  }, [target.kind, addSource, selectedHostId, remoteHosts]);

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
    if (target.kind !== "add" || addSource !== "remote") return;
    if (!selectedHostId || selectedAddHost?.state !== "connected") return;
    void loadRemoteDir(selectedHostId, "");
  }, [target.kind, addSource, selectedHostId, selectedAddHost?.state]);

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
      setGitError("远程主机未连接，请先连接主机以读取智能体与 Git 仓库信息。");
      return;
    }
    let live = true;
    setGit(undefined);
    setGitError("");
    api.gitWorkspace(scope, id).then(g => { if (live) setGit(g); }).catch(e => { if (live) { setGitError(e.message); setMode("current"); } });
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
        if (addSource === "remote") {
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
        const worktree = mode === "current" ? undefined : mode === "new" ? { branch: branch.trim(), initializeWith: selectedAction?.id } : { path: mode };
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
  const title = addingProject ? "添加项目" : "新建会话";
  const remoteAddReady = selectedAddHost?.state === "connected" && (
    remoteAddMode === "browse"
      ? Boolean(root.trim())
      : remoteAddMode === "mkdir"
        ? Boolean((browsePath || root.trim()) && newFolderName.trim())
        : Boolean((browsePath || root.trim()) && cloneUrl.trim())
  );
  const disabled = addingProject
    ? (addSource === "remote" ? !selectedHostId || !remoteAddReady : !root.trim())
    : (isRemoteProject && projectRemoteHost?.state !== "connected") || !bot || !runtime || (mode !== "current" && !git) || (mode === "new" && !branch.trim());
  const actions = project?.preferences?.actions ?? [];
  const selectedAction = actions.find(item => item.id === initialization);
  const directory = git?.directory || (target.kind === "channel" ? target.channel.workspaceRoot : project?.root || bot?.workspaceRoot);
  const trees = git?.worktrees.filter(w => w.path !== git.directory) ?? [];
  const sources = props.projects.filter(p => !p.preferences?.hidden || p.id === project?.id);
  const sourceOptions = sources.map(p => ({ value: p.id, label: p.name, sublabel: p.hostId ? `[远程] ${p.root}` : p.root, icon: <ProjectMark project={p} /> }));
  const existing = mode !== "current" && mode !== "new";
  const currentRemoteParent = browsePath || root.trim() || browseHome || "/";
  return <div className="modal-backdrop" onClick={e => { if (!busy && e.target === e.currentTarget) onClose(); }}>
    <form ref={dialog} tabIndex={-1} className="modal project-dialog" role="dialog" aria-modal="true" aria-label={title} onSubmit={submit}>
      <div className="modal-header"><h3>{title}</h3><button className="icon-btn" type="button" aria-label="关闭" disabled={busy} onClick={onClose}><IconClose /></button></div>
      <div className="modal-body">
        {addingProject ? (
          <div className="field">
            <div className="project-modes" role="group" aria-label="项目位置" style={{ marginBottom: 8 }}>
              <button type="button" aria-pressed={addSource === "local"} onClick={() => { setAddSource("local"); setRoot(""); setError(""); }}>
                <IconFolder /><span>本地目录</span>{addSource === "local" && <IconCheck />}
              </button>
              <button type="button" aria-pressed={addSource === "remote"} onClick={() => { setAddSource("remote"); setRoot(""); setError(""); }}>
                <IconGlobe /><span>远程主机 (SSH)</span>{addSource === "remote" && <IconCheck />}
              </button>
            </div>
            {addSource === "local" ? (
              <>
                <label htmlFor="project-path">项目目录</label>
                <div className="project-path">
                  <input id="project-path" required autoFocus value={root} onChange={e => setRoot(e.target.value)} placeholder="输入本地文件夹的完整路径" />
                  {choose && <button className="btn" type="button" onClick={async () => {
                    try { const dir = await choose(); if (dir) setRoot(dir); } catch (e) { setError(String(e)); }
                  }}><IconFolder /> 浏览</button>}
                </div>
              </>
            ) : (
              <div className="remote-add-stack">
                <label htmlFor="remote-host-select">远程主机</label>
                {remoteHosts.length === 0 ? (
                  <div className="project-location">尚未配置远程主机，请先前往「设置 → 远程主机」添加 SSH 主机。</div>
                ) : (
                  <>
                    <InspectorCompactSelect
                      ariaLabel="选择远程主机"
                      value={selectedHostId}
                      options={remoteHosts.map(h => ({
                        value: h.id,
                        label: `${h.label} (${REMOTE_HOST_STATE_LABELS[h.state]})`,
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
                    {selectedHostId && selectedAddHost?.state !== "connected" && (
                      <button
                        type="button"
                        className="btn xs"
                        style={{ alignSelf: "flex-start" }}
                        disabled={connectingHost || selectedAddHost?.state === "connecting"}
                        onClick={() => void connectHost(selectedHostId)}
                      >
                        {connectingHost || selectedAddHost?.state === "connecting" ? "正在连接…" : "连接远程主机"}
                      </button>
                    )}
                    {selectedHostId && selectedAddHost?.state === "connected" && (
                      <>
                        <div className="remote-add-tabs" role="group" aria-label="远程添加方式">
                          <button type="button" aria-pressed={remoteAddMode === "browse"} onClick={() => { setRemoteAddMode("browse"); setError(""); }}>
                            <IconFolder size={13} /> 选择目录
                          </button>
                          <button type="button" aria-pressed={remoteAddMode === "mkdir"} onClick={() => { setRemoteAddMode("mkdir"); setError(""); }}>
                            <IconPlus size={13} /> 新建目录
                          </button>
                          <button type="button" aria-pressed={remoteAddMode === "clone"} onClick={() => { setRemoteAddMode("clone"); setError(""); }}>
                            <IconGitFork size={13} /> Git 克隆
                          </button>
                        </div>
                        <div className="remote-browser">
                          <div className="remote-browser-head">
                            <span className="remote-browser-path" title={currentRemoteParent}>{currentRemoteParent}</span>
                            {browseHome && browsePath !== browseHome && (
                              <button type="button" className="btn xs" disabled={browsing} onClick={() => void loadRemoteDir(selectedHostId, browseHome)}>
                                ~ 家目录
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
                                <IconFolder size={12} /> <span>.. (上级目录)</span>
                              </button>
                            )}
                            {browsing ? (
                              <div className="remote-browser-empty">正在读取远程目录…</div>
                            ) : browseEntries.length === 0 ? (
                              <div className="remote-browser-empty">当前目录下没有子文件夹</div>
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
                            <label htmlFor="project-path">远程 POSIX 目录路径</label>
                            <div className="project-path">
                              <input
                                id="project-path"
                                required
                                value={root}
                                onChange={e => setRoot(e.target.value)}
                                placeholder="例如 /home/user/my-project"
                              />
                              <button
                                className="btn"
                                type="button"
                                disabled={browsing}
                                onClick={() => void loadRemoteDir(selectedHostId, root.trim() || "")}
                              >
                                跳转
                              </button>
                            </div>
                            <label className="remote-inline-check">
                              <input type="checkbox" checked={createIfMissing} onChange={e => setCreateIfMissing(e.target.checked)} />
                              <span>目录不存在时自动在远程创建</span>
                            </label>
                          </>
                        )}
                        {remoteAddMode === "mkdir" && (
                          <>
                            <label htmlFor="remote-new-folder">新建项目文件夹名（创建于 {currentRemoteParent} 下）</label>
                            <input
                              id="remote-new-folder"
                              required
                              autoFocus
                              maxLength={160}
                              value={newFolderName}
                              onChange={e => setNewFolderName(e.target.value)}
                              placeholder="例如 my-new-project"
                            />
                          </>
                        )}
                        {remoteAddMode === "clone" && (
                          <>
                            <label htmlFor="remote-clone-url">Git 仓库地址（克隆到 {currentRemoteParent} 下）</label>
                            <input
                              id="remote-clone-url"
                              required
                              autoFocus
                              maxLength={2048}
                              value={cloneUrl}
                              onChange={e => setCloneUrl(e.target.value)}
                              placeholder="https://github.com/org/repo.git 或 git@github.com:org/repo.git"
                            />
                            <label htmlFor="remote-clone-name">目标目录名（可选，留空自动从仓库名推导）</label>
                            <input
                              id="remote-clone-name"
                              maxLength={160}
                              value={cloneFolderName}
                              onChange={e => setCloneFolderName(e.target.value)}
                              placeholder="留空默认使用仓库名"
                            />
                          </>
                        )}
                      </>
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
                <InspectorCompactSelect ariaLabel="选择项目" value={project?.id ?? ""}
                  options={target.kind === "bot" ? [{ value: "", label: "Bot 工作区", icon: <IconFolder /> }, ...sourceOptions] : sourceOptions}
                  onChange={value => {
                    if (target.kind === "project") props.onProject(sources.find(p => p.id === value)!);
                    else { setSelectedProject(value); setSelectedRuntime(""); setRemoteExecMode("local-proxy"); setMode("new"); setError(""); }
                  }} /> : <strong className="project-text">{project?.name || (target.kind === "channel" && target.channel.name)}</strong>}
              <div className="project-text project-location" title={directory}>
                {project?.hostId && projectRemoteHost ? `${projectRemoteHost.label}:${directory}` : (directory || "Bot 工作区")}
              </div>
            </div>
          </div>
          {isRemoteProject && projectRemoteHost && projectRemoteHost.state !== "connected" && (
            <div className="field">
              <div className="project-location">
                远程主机「{projectRemoteHost.label}」当前状态：{REMOTE_HOST_STATE_LABELS[projectRemoteHost.state]}。
              </div>
              <button
                type="button"
                className="btn xs"
                style={{ alignSelf: "flex-start" }}
                disabled={connectingHost || projectRemoteHost.state === "connecting"}
                onClick={() => void connectHost(projectRemoteHost.id)}
              >
                {connectingHost || projectRemoteHost.state === "connecting" ? "正在连接…" : "连接远程主机"}
              </button>
            </div>
          )}
          {isRemoteProject && projectRemoteHost?.state === "connected" && (
            <>
              <div className="remote-caps-strip">
                <span className="remote-cap-pill">主机：{projectRemoteHost.label}</span>
                {probingRemoteRuntimes ? (
                  <span>正在探测远程环境…</span>
                ) : remoteCapabilities && (
                  <>
                    <span className="remote-cap-pill">{remoteCapabilities.platform}</span>
                    {remoteCapabilities.hasGit && <span className="remote-cap-pill">Git</span>}
                    {remoteCapabilities.hasTmux && <span className="remote-cap-pill">tmux 保活</span>}
                    {remoteCapabilities.hasNode && <span className="remote-cap-pill">Node</span>}
                  </>
                )}
                <button type="button" className="btn xs" disabled={probingRemoteRuntimes || busy} onClick={() => void pool.refresh()}>
                  <IconRefresh size={12} /> 刷新远端 CLI
                </button>
              </div>
              {!probingRemoteRuntimes && (!hasRemoteCli || authIssue) && <div className="project-location" role="status">{unavailableReason}</div>}
              <div className="field">
                <label>执行模式</label>
                <div className="project-modes" role="group" aria-label="远程执行模式">
                  <button type="button" aria-pressed={remoteExecMode === "local-proxy"} onClick={() => { setRemoteExecMode("local-proxy"); setSelectedRuntime(""); setError(""); }}>
                    <span>本地代理</span>
                    <small className="project-text">免装远端 CLI</small>
                    {remoteExecMode === "local-proxy" && <IconCheck />}
                  </button>
                  <button
                    type="button"
                    aria-pressed={remoteExecMode === "remote-cli"}
                    disabled={!hasRemoteCli}
                    title={hasRemoteCli ? "直接在远程服务器上运行已安装的 CLI" : unavailableReason}
                    onClick={() => { setRemoteExecMode("remote-cli"); setSelectedRuntime(""); setError(""); }}
                  >
                    <span>远端 CLI</span>
                    <small className="project-text">{probingRemoteRuntimes ? "探测中…" : hasRemoteCli ? `${remoteRuntimes.length} 个可用` : "暂无可用"}</small>
                    {remoteExecMode === "remote-cli" && <IconCheck />}
                  </button>
                </div>
                <div className="project-location">
                  {remoteExecMode === "local-proxy"
                    ? "使用本机 Agent + SSH 远程工具代理操作远端文件与命令，无需在服务器安装 CLI 或配置 API Key。"
                    : "直接在远程主机上启动已安装的 CLI 进程，并通过 SSH 隧道回连 haoAgent。"}
                </div>
                <div className="project-location">远程项目不支持检查点回滚。</div>
              </div>
            </>
          )}
          <div className="form-row-2">
            <div className="field"><label>Bot</label><InspectorCompactSelect ariaLabel="Bot" showIcon value={bot?.id ?? "无可用 Bot"}
              disabled={target.kind !== "project" || !bots.length} options={bots.map(b => ({ value: b.id, label: b.name, icon: <BotAvatar value={b.avatar} size="xs" /> }))}
              onChange={value => { setBotId(value); setSelectedRuntime(""); setError(""); }} /></div>
            <div className="field"><label>{isRemoteProject && remoteExecMode === "remote-cli" ? "远端 Agent" : "Agent"}</label><InspectorCompactSelect ariaLabel="Agent" showIcon
              value={runtime?.type ?? (probingRemoteRuntimes && remoteExecMode === "remote-cli" ? "探测中…" : "无可用引擎")}
              disabled={!runtime} options={effectiveRuntimes.map(r => ({ value: r.type, label: r.label, icon: <RuntimeBrandIcon type={r.type} size={17} /> }))}
              onChange={setSelectedRuntime} /></div>
          </div>
          {useCli && runtime && (
            <div className="field">
              <label>远端模型</label>
              <InspectorCompactSelect ariaLabel="远端模型" value={model ?? ""} disabled={!remoteModels.length}
                options={[
                  { value: "", label: "远端 CLI 默认" },
                  ...remoteModels.map(m => ({ value: m.id, label: m.label || m.id, sublabel: m.providerLabel || m.id })),
                ]}
                onChange={setSelectedModel} />
              {!remoteModels.length && <div className="project-location">远端未返回模型列表，仅可使用远端 CLI 默认模型。</div>}
            </div>
          )}
          {useCli && runtime && remoteEffortOptions.length > 0 && (
            <div className="field">
              <label>思考强度</label>
              <InspectorCompactSelect ariaLabel="思考强度" value={effort}
                options={[
                  { value: "", label: "远端 CLI 默认" },
                  ...remoteEffortOptions.map((opt, index) => ({
                    value: opt.id,
                    label: getReasoningEffortMeta(opt.id, opt, { index, total: remoteEffortOptions.length }).label,
                  })),
                ]}
                onChange={setSelectedEffort} />
            </div>
          )}
          <div className="field">
            <label>工作目录</label>
            <div className="project-modes" role="group" aria-label="工作目录">
              <button type="button" aria-pressed={mode === "current"} onClick={() => { setMode("current"); setError(""); }}>
                <IconFolder /><span>当前目录</span>{git && <small className="project-text" title={git.branch}>{git.branch}</small>}{mode === "current" && <IconCheck />}
              </button>
              <button type="button" aria-pressed={mode === "new"} disabled={!git} onClick={() => { setMode("new"); setError(""); }}>
                <IconGitFork /><span>新建 Worktree</span>{mode === "new" && <IconCheck />}
              </button>
            </div>
            {!!trees.length && <InspectorCompactSelect ariaLabel="已有 Worktree" showIcon value={existing ? mode : "选择已有 Worktree"}
              options={trees.map(w => ({ value: w.path, label: w.branch, sublabel: w.path, icon: <IconGitFork /> }))}
              onChange={value => { setMode(value); setError(""); }} />}
            {existing && <div className="project-location">{mode}</div>}
          </div>
          {mode === "new" && git && <div className="field"><label htmlFor="project-branch">新分支 · 基于 {git.branch}</label>
            <input id="project-branch" autoFocus maxLength={160} value={branch} required placeholder="feature/…" onChange={e => setBranch(e.target.value)} /></div>}
          {mode === "new" && git && !isRemoteProject && !!actions.length && <div className="field">
            <label htmlFor="project-initialization">启动 Bot 前初始化</label>
            <FormSelect
              id="project-initialization"
              ariaLabel="启动 Bot 前初始化"
              value={selectedAction?.id ?? ""}
              popoverTitle="选择初始化脚本"
              popoverWidth={280}
              options={[
                { value: "", label: "不运行初始化" },
                ...actions.map(item => ({ value: item.id, label: item.name, sublabel: item.command })),
              ]}
              onChange={setInitialization}
            />
            {selectedAction && <div className="project-location">{selectedAction.command}<div>创建后确认实际目录与命令，消息将等待初始化完成。</div></div>}
          </div>}
          {gitError && <div className="project-location">{gitError}</div>}
          {isRemoteProject && project && props.onOpenRemoteTerminal && (
            <div className="field">
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => { props.onOpenRemoteTerminal?.(project); onClose(); }}
              >
                <IconTerminal size={14} /> 打开远程终端（{project.root}）
              </button>
            </div>
          )}
        </>}
        {error && <div className="project-error" role="alert">{error}</div>}
      </div>
      <div className="modal-footer"><button type="button" className="btn" disabled={busy} onClick={onClose}>取消</button>
        <button className="btn primary" disabled={disabled || busy}>
          {busy ? "处理中…" : addingProject
            ? (addSource === "remote" && remoteAddMode === "mkdir" ? "新建目录并添加" : addSource === "remote" && remoteAddMode === "clone" ? "克隆并添加项目" : "添加项目")
            : mode === "new" ? "创建 Worktree 并开始" : "新建会话"}
        </button></div>
    </form>
  </div>;
}
