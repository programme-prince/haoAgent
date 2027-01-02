import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  isOrphanPtySession,
  type SystemMetricsSnapshot,
  type TerminalBindingState,
  type TerminalDaemonSessionInfo,
  type TerminalKillBatchResult,
  type TerminalKillRequest,
  type TerminalSessionListResult,
} from "@haoagent/shared";
import { api } from "../api.js";
import { formatBytes, formatNumber } from "../i18n/format.js";
import type { ResolvedLocale } from "../i18n/language-prefs.js";
import {
  IconBot,
  IconClose,
  IconFolder,
  IconGlobe,
  IconPulse,
  IconRefresh,
  IconTerminal,
} from "../icons.js";
import {
  ResourcePtyPanel,
  type PtyPendingConfirm,
} from "./ResourcePtyPanel.js";
import "./resource-status.css";

const POPOVER_WIDTH = 440;
const POPOVER_MAX_HEIGHT = 560;
const POPOVER_MARGIN = 8;
/** Poll only while the popover is open; closing immediately stops polling. */
const OPEN_POLL_INTERVAL_MS = 10_000;

export type ResourcePanelTab = "resources" | "ptys";

export interface ResourcePtyAdapter {
  listSessions(): Promise<TerminalSessionListResult>;
  getBindings?(): Promise<Record<string, TerminalBindingState>>;
  killSessions?(request: TerminalKillRequest): Promise<TerminalKillBatchResult>;
  restartDaemon?(): Promise<{ ok: boolean; pid?: number }>;
}

export interface ResourcePtyState {
  available: boolean;
  persistent: boolean;
  sessions: TerminalDaemonSessionInfo[];
  bindings: Record<string, TerminalBindingState> | null;
  loading: boolean;
  fetchError: string | null;
}

export interface ResourceSessionRow {
  key: string;
  kind: "agent" | "terminal" | "browser";
  label: string;
  pid?: number;
  cpuPercent: number | null;
  memoryBytes: number | null;
  unmeasured: boolean;
}

export interface WorkspaceResourceGroup {
  key: string;
  name: string;
  path?: string;
  isUnassigned: boolean;
  items: ResourceSessionRow[];
}

export interface BreakdownSegment {
  key: "haoagent" | "agents" | "terminals" | "browsers" | "other";
  bytes: number;
  percent: number;
}

function resolveDisplayLocale(language: string | undefined): ResolvedLocale {
  return language === "en-US" ? "en-US" : "zh-CN";
}

export function formatCpuPercent(value: number | null, locale: ResolvedLocale): string {
  if (value === null || !Number.isFinite(value)) return "–";
  const formatted = formatNumber(value, locale, {
    minimumFractionDigits: value < 10 ? 1 : 0,
    maximumFractionDigits: 1,
  });
  return `${formatted}%`;
}

export function computeMemoryUsagePercent(usedBytes: number, totalBytes: number): number {
  if (!Number.isFinite(usedBytes) || !Number.isFinite(totalBytes) || totalBytes <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((usedBytes / totalBytes) * 1000) / 10));
}

export function computeBreakdownSegments(snapshot: SystemMetricsSnapshot): BreakdownSegment[] {
  const { breakdown, host } = snapshot;
  const totalBreakdown = breakdown.trackedBytes + breakdown.otherBytes;
  const capacity =
    host.totalMemoryBytes > 0 ? Math.max(host.totalMemoryBytes, totalBreakdown) : totalBreakdown;
  const toPct = (bytes: number) =>
    capacity > 0 && bytes > 0 ? Math.max(0, Math.min(100, (bytes / capacity) * 100)) : 0;

  return [
    { key: "haoagent", bytes: breakdown.haoagentBytes, percent: toPct(breakdown.haoagentBytes) },
    { key: "agents", bytes: breakdown.agentsBytes, percent: toPct(breakdown.agentsBytes) },
    { key: "terminals", bytes: breakdown.terminalsBytes, percent: toPct(breakdown.terminalsBytes) },
    { key: "browsers", bytes: breakdown.browsersBytes, percent: toPct(breakdown.browsersBytes) },
    { key: "other", bytes: breakdown.otherBytes, percent: toPct(breakdown.otherBytes) },
  ];
}

export function groupWorkspaceResources(
  snapshot: SystemMetricsSnapshot,
  unassignedLabel: string
): WorkspaceResourceGroup[] {
  const map = new Map<string, WorkspaceResourceGroup>();

  const addToGroup = (
    ws: { workspaceId?: string; workspaceName?: string; workspacePath?: string },
    row: ResourceSessionRow
  ) => {
    const hasWs = Boolean(ws.workspaceId || ws.workspacePath || ws.workspaceName);
    const key = hasWs
      ? ws.workspaceId || ws.workspacePath || ws.workspaceName || "__unassigned__"
      : "__unassigned__";
    let group = map.get(key);
    if (!group) {
      group = {
        key,
        name: hasWs ? ws.workspaceName || ws.workspacePath || key : unassignedLabel,
        path: ws.workspacePath,
        isUnassigned: !hasWs,
        items: [],
      };
      map.set(key, group);
    }
    group.items.push(row);
  };

  for (const agent of snapshot.agents) {
    addToGroup(agent, {
      key: `agent:${agent.sessionId}`,
      kind: "agent",
      label: agent.label || agent.sessionId,
      pid: agent.pid,
      cpuPercent: agent.cpuPercent,
      memoryBytes: agent.memoryBytes,
      unmeasured: agent.cpuPercent === null && agent.memoryBytes === null,
    });
  }

  for (const term of snapshot.terminals) {
    addToGroup(term, {
      key: `terminal:${term.sessionId}`,
      kind: "terminal",
      label: term.label || term.shell || term.sessionId,
      pid: term.pid,
      cpuPercent: term.cpuPercent,
      memoryBytes: term.memoryBytes,
      unmeasured: term.cpuPercent === null && term.memoryBytes === null,
    });
  }

  return Array.from(map.values()).sort((a, b) => {
    if (a.isUnassigned !== b.isUnassigned) return a.isUnassigned ? 1 : -1;
    return a.name.localeCompare(b.name);
  });
}

function computePopoverPosition(anchorEl: HTMLButtonElement): {
  right: number;
  bottom: number;
  maxHeight: number;
} {
  const rect = anchorEl.getBoundingClientRect();
  const viewportWidth = document.documentElement.clientWidth;
  const viewportHeight = document.documentElement.clientHeight;
  const width = Math.min(POPOVER_WIDTH, viewportWidth - POPOVER_MARGIN * 2);
  const preferredRight = viewportWidth - rect.right;
  const right = Math.max(
    POPOVER_MARGIN,
    Math.min(preferredRight, viewportWidth - width - POPOVER_MARGIN)
  );
  const maxHeight = Math.max(0, Math.min(POPOVER_MAX_HEIGHT, rect.top - POPOVER_MARGIN * 2));
  return { right, bottom: viewportHeight - rect.top + POPOVER_MARGIN, maxHeight };
}

function toneClass(percent: number | null): string {
  if (percent === null || !Number.isFinite(percent)) return "";
  if (percent >= 90) return " is-critical";
  if (percent >= 75) return " is-high";
  return "";
}

export interface ResourcePopoverContentProps {
  data: SystemMetricsSnapshot | null;
  loading: boolean;
  fetchError: string | null;
  activeTab?: ResourcePanelTab;
  onSelectTab?: (tab: ResourcePanelTab) => void;
  onRefresh: () => void;
  onClose: () => void;
  ptyState?: ResourcePtyState;
  ptyPendingConfirm?: PtyPendingConfirm;
  onPtyPendingConfirmChange?: (next: PtyPendingConfirm) => void;
  onKillSessions?: (options: {
    ids: string[];
    requireIdle: boolean;
    force?: boolean;
    expectedStartedAt?: Record<string, number>;
  }) => Promise<TerminalKillBatchResult>;
  onRestartDaemon?: () => Promise<{ ok: boolean; pid?: number }>;
  onGoToTerminal?: (id: string) => void;
}

export const ResourcePopoverContent: React.FC<ResourcePopoverContentProps> = ({
  data,
  loading,
  fetchError,
  activeTab = "resources",
  onSelectTab,
  onRefresh,
  onClose,
  ptyState,
  ptyPendingConfirm = null,
  onPtyPendingConfirmChange,
  onKillSessions,
  onRestartDaemon,
  onGoToTerminal,
}) => {
  const { t, i18n } = useTranslation("resourceManager");
  const locale = resolveDisplayLocale(i18n.resolvedLanguage ?? i18n.language);

  const isUnsupported = data?.errorCode === "unsupported_platform";
  const hasHostData = Boolean(data && !isUnsupported && data.host.totalMemoryBytes > 0);

  const backendErrorText = useMemo(() => {
    if (!data?.error) return null;
    if (data.errorCode === "unsupported_platform") return t("states.errorUnsupported");
    if (hasHostData) return t("states.errorPartial", { detail: data.error });
    return `${t("states.errorPrefix")}: ${data.error}`;
  }, [data, hasHostData, t]);

  const errorMessage = fetchError
    ? `${t("states.errorPrefix")}: ${fetchError}`
    : backendErrorText;

  const segments = useMemo(
    () => (data ? computeBreakdownSegments(data) : []),
    [data]
  );

  const workspaceGroups = useMemo(
    () => (data ? groupWorkspaceResources(data, t("list.ungroupedWorkspace")) : []),
    [data, t]
  );

  const browserRows: ResourceSessionRow[] = useMemo(() => {
    if (!data) return [];
    return data.browsers.map((b, idx) => ({
      key: `browser:${b.webContentsId ?? b.pid ?? idx}`,
      kind: "browser",
      label: b.label,
      pid: b.pid,
      cpuPercent: null,
      memoryBytes: b.memoryBytes,
      unmeasured: b.memoryBytes === null,
    }));
  }, [data]);

  const hasSessions = workspaceGroups.length > 0 || browserRows.length > 0;
  const memPct = data
    ? computeMemoryUsagePercent(data.host.usedMemoryBytes, data.host.totalMemoryBytes)
    : 0;
  const cpuPct = data?.host.cpuPercent ?? null;
  const ptyRunningCount = useMemo(
    () => (ptyState ? ptyState.sessions.filter((s) => s.status === "running").length : 0),
    [ptyState]
  );
  const ptyOrphanCount = useMemo(
    () =>
      ptyState
        ? ptyState.sessions.filter((s) => isOrphanPtySession(s, ptyState.bindings?.[s.id])).length
        : 0,
    [ptyState]
  );

  const renderSessionRow = (row: ResourceSessionRow) => {
    const icon =
      row.kind === "agent" ? (
        <IconBot size={12} />
      ) : row.kind === "terminal" ? (
        <IconTerminal size={12} />
      ) : (
        <IconGlobe size={12} />
      );
    const kindLabel =
      row.kind === "agent"
        ? t("list.kindAgent")
        : row.kind === "terminal"
          ? t("list.kindTerminal")
          : t("list.kindBrowser");

    return (
      <div
        key={row.key}
        className="resource-row"
        data-resource-row={row.kind}
        data-unmeasured={row.unmeasured ? "true" : "false"}
      >
        <span className="resource-row-main">
          <span className="resource-row-icon" aria-hidden="true">
            {icon}
          </span>
          <span
            className="resource-row-name"
            title={row.pid ? `${row.label} (${t("list.pidTitle", { pid: row.pid })})` : row.label}
          >
            {row.label}
          </span>
          <span className="resource-kind-tag">{kindLabel}</span>
        </span>
        <span
          className={`resource-row-metric${row.cpuPercent === null ? " is-unmeasured" : ""}`}
          title={row.cpuPercent === null ? t("list.unmeasured") : undefined}
        >
          {row.cpuPercent !== null
            ? formatCpuPercent(row.cpuPercent, locale)
            : row.kind === "browser"
              ? "–"
              : t("list.unmeasured")}
        </span>
        <span
          className={`resource-row-metric${row.memoryBytes === null ? " is-unmeasured" : ""}`}
          title={row.memoryBytes === null ? t("list.unmeasured") : undefined}
        >
          {row.memoryBytes !== null
            ? formatBytes(row.memoryBytes, locale)
            : t("list.unmeasured")}
        </span>
      </div>
    );
  };

  return (
    <>
      <div className="resource-popover-head">
        <div className="resource-popover-title-wrap">
          <div className="resource-popover-title-row">
            <strong className="resource-popover-title">{t("popoverTitle")}</strong>
            <span className="resource-local-badge" data-local-only="true">
              {t("localOnlyBadge")}
            </span>
          </div>
          <span className="resource-local-hint">{t("localOnlyHint")}</span>
        </div>
        <div className="resource-popover-head-actions">
          <button
            type="button"
            className="resource-icon-btn"
            aria-label={t("refresh")}
            title={t("refresh")}
            disabled={loading}
            onClick={onRefresh}
          >
            <IconRefresh size={13} className={loading ? "is-spinning" : undefined} />
          </button>
          <button
            type="button"
            className="resource-icon-btn"
            aria-label={t("close")}
            title={t("close")}
            onClick={onClose}
          >
            <IconClose size={13} />
          </button>
        </div>
      </div>

      <div
        className="resource-tablist"
        role="tablist"
        aria-label={t("popoverTitle")}
        onKeyDown={(e) => {
          if (!onSelectTab) return;
          if (e.key === "ArrowRight" || e.key === "ArrowLeft" || e.key === "Home" || e.key === "End") {
            e.preventDefault();
            const nextTab: ResourcePanelTab =
              e.key === "Home"
                ? "resources"
                : e.key === "End"
                  ? "ptys"
                  : activeTab === "resources"
                    ? "ptys"
                    : "resources";
            onSelectTab(nextTab);
            const targetId = nextTab === "resources" ? "resource-tab-resources" : "resource-tab-ptys";
            e.currentTarget.ownerDocument.getElementById(targetId)?.focus();
          }
        }}
      >
        <button
          id="resource-tab-resources"
          type="button"
          role="tab"
          aria-selected={activeTab === "resources"}
          aria-controls="resource-tabpanel-resources"
          className={`resource-tab${activeTab === "resources" ? " is-active" : ""}`}
          onClick={() => onSelectTab?.("resources")}
        >
          {t("tabs.resources")}
        </button>
        <button
          id="resource-tab-ptys"
          type="button"
          role="tab"
          aria-selected={activeTab === "ptys"}
          aria-controls="resource-tabpanel-ptys"
          className={`resource-tab${activeTab === "ptys" ? " is-active" : ""}`}
          data-resource-tab="ptys"
          onClick={() => onSelectTab?.("ptys")}
        >
          <span>{t("tabs.ptys")}</span>
          {ptyRunningCount > 0 && (
            <span className="resource-tab-badge">{ptyRunningCount}</span>
          )}
          {ptyOrphanCount > 0 && (
            <span
              className="resource-tab-badge is-orphan"
              data-tab-orphan-count={ptyOrphanCount}
            >
              {ptyOrphanCount}
            </span>
          )}
        </button>
      </div>

      {activeTab === "ptys" ? (
        <div
          id="resource-tabpanel-ptys"
          className="resource-popover-body"
          role="tabpanel"
          aria-labelledby="resource-tab-ptys"
        >
          <ResourcePtyPanel
            available={ptyState?.available ?? false}
            persistent={ptyState?.persistent ?? false}
            sessions={ptyState?.sessions ?? []}
            bindings={ptyState?.bindings ?? null}
            loading={ptyState?.loading ?? false}
            fetchError={ptyState?.fetchError ?? null}
            locale={locale}
            pendingConfirm={ptyPendingConfirm}
            onPendingConfirmChange={(next) => onPtyPendingConfirmChange?.(next)}
            onRefresh={onRefresh}
            onKillSessions={
              onKillSessions ??
              (async () => ({
                ok: false,
                results: [],
                killedCount: 0,
                alreadyExitedCount: 0,
                refusedCount: 0,
                unverifiableCount: 0,
              }))
            }
            onRestartDaemon={onRestartDaemon ?? (async () => ({ ok: false }))}
            onGoToTerminal={onGoToTerminal}
          />
        </div>
      ) : (
      <div
        id="resource-tabpanel-resources"
        className="resource-popover-body"
        role="tabpanel"
        aria-labelledby="resource-tab-resources"
      >
        {ptyOrphanCount > 0 && (
          <div className="resource-banner warning resource-orphan-banner" data-resources-orphan-banner="true">
            <span>{t("pty.orphanBanner", { count: ptyOrphanCount })}</span>
            <button
              type="button"
              className="resource-btn resource-btn-danger"
              onClick={() => onSelectTab?.("ptys")}
            >
              {t("pty.endOrphans")}
            </button>
          </div>
        )}
        {errorMessage && (
          <div
            className={`resource-banner ${!fetchError && hasHostData && !isUnsupported ? "warning" : "error"}`}
            role="alert"
            data-error-code={data?.errorCode ?? (fetchError ? "fetch_error" : "")}
          >
            {errorMessage}
          </div>
        )}

        {loading && !data ? (
          <div className="resource-state-msg" data-resource-state="loading">
            {t("states.loading")}
          </div>
        ) : isUnsupported ? (
          <div className="resource-state-msg" data-resource-state="unsupported">
            {t("states.errorUnsupported")}
          </div>
        ) : !data ? (
          <div className="resource-state-msg" data-resource-state="empty">
            {t("states.emptySessions")}
          </div>
        ) : (
          <>
            <section className="resource-section" data-section="host">
              <div className="resource-section-head">
                <span className="resource-section-title">{t("host.sectionTitle")}</span>
                <span
                  className="resource-section-meta"
                  title={t(`host.memorySource.${data.host.availableMemorySource}`)}
                >
                  {t("host.cpuCores", { count: data.host.cpuCoreCount })}
                  {data.host.loadAverage1m !== null
                    ? ` · ${t("host.loadAvg", {
                        value: formatNumber(data.host.loadAverage1m, locale, {
                          minimumFractionDigits: 2,
                          maximumFractionDigits: 2,
                        }),
                      })}`
                    : ""}
                </span>
              </div>

              <div className="resource-meters">
                <div className="resource-meter-card" data-meter="cpu">
                  <div className="resource-meter-top">
                    <span className="resource-meter-label">{t("host.cpuLabel")}</span>
                    <span className="resource-meter-value">
                      {cpuPct !== null ? formatCpuPercent(cpuPct, locale) : "–"}
                    </span>
                  </div>
                  <div
                    className="resource-bar-track"
                    role="progressbar"
                    aria-label={t("host.cpuLabel")}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={cpuPct ?? undefined}
                  >
                    <div
                      className={`resource-bar-fill cpu${toneClass(cpuPct)}`}
                      style={{ width: `${cpuPct !== null ? Math.min(100, cpuPct) : 0}%` }}
                    />
                  </div>
                  <span className="resource-meter-sub">
                    {cpuPct === null
                      ? t("host.cpuSampling")
                      : t("host.cpuCores", { count: data.host.cpuCoreCount })}
                  </span>
                </div>

                <div className="resource-meter-card" data-meter="memory">
                  <div className="resource-meter-top">
                    <span className="resource-meter-label">{t("host.memoryLabel")}</span>
                    <span className="resource-meter-value">{formatCpuPercent(memPct, locale)}</span>
                  </div>
                  <div
                    className="resource-bar-track"
                    role="progressbar"
                    aria-label={t("host.memoryLabel")}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={memPct}
                  >
                    <div
                      className={`resource-bar-fill memory${toneClass(memPct)}`}
                      style={{ width: `${memPct}%` }}
                    />
                  </div>
                  <span
                    className="resource-meter-sub"
                    title={t(`host.memorySource.${data.host.availableMemorySource}`)}
                  >
                    {t("host.memoryOf", {
                      used: formatBytes(data.host.usedMemoryBytes, locale),
                      total: formatBytes(data.host.totalMemoryBytes, locale),
                    })}
                  </span>
                </div>
              </div>
            </section>

            <section className="resource-section" data-section="breakdown">
              <div className="resource-section-head">
                <span className="resource-section-title">{t("breakdown.sectionTitle")}</span>
                <span className="resource-section-meta">
                  {t("breakdown.trackedOfCapacity", {
                    tracked: formatBytes(data.breakdown.trackedBytes, locale),
                    capacity: formatBytes(data.host.totalMemoryBytes, locale),
                  })}
                </span>
              </div>

              <div className="resource-stacked-bar" data-breakdown-bar="true" aria-hidden="true">
                {segments.map((seg) => (
                  <div
                    key={seg.key}
                    className={`resource-stacked-seg ${seg.key}`}
                    data-segment={seg.key}
                    style={{ width: `${seg.percent}%` }}
                    title={`${t(`breakdown.${seg.key}`)}: ${formatBytes(seg.bytes, locale)}`}
                  />
                ))}
              </div>

              <div className="resource-legend">
                {segments.map((seg) => (
                  <div key={seg.key} className="resource-legend-item" data-legend={seg.key}>
                    <span className={`resource-legend-dot ${seg.key}`} aria-hidden="true" />
                    <span className="resource-legend-name">{t(`breakdown.${seg.key}`)}</span>
                    <span className="resource-legend-val">{formatBytes(seg.bytes, locale)}</span>
                  </div>
                ))}
              </div>

              {data.haoagent.desktopMetricsAvailable === false && (
                <div className="resource-note" data-headless-note="true">
                  {t("breakdown.headlessNote")}
                </div>
              )}
            </section>

            <section className="resource-section" data-section="sessions">
              <div className="resource-section-head">
                <span className="resource-section-title">{t("list.sectionTitle")}</span>
              </div>

              {!hasSessions ? (
                <div className="resource-state-msg" data-resource-state="empty">
                  {t("states.emptySessions")}
                </div>
              ) : (
                <>
                  <div className="resource-table-head">
                    <span>{t("list.colName")}</span>
                    <span className="resource-table-head-num">{t("list.colCpu")}</span>
                    <span className="resource-table-head-num">{t("list.colMemory")}</span>
                  </div>

                  {workspaceGroups.map((group) => (
                    <div
                      key={group.key}
                      className="resource-group"
                      data-workspace-group={group.name}
                    >
                      <div className="resource-group-head" title={group.path || group.name}>
                        <span className="resource-group-icon" aria-hidden="true">
                          <IconFolder size={12} />
                        </span>
                        <span className="resource-group-name">{group.name}</span>
                        <span className="resource-group-count">{group.items.length}</span>
                      </div>
                      <div className="resource-list">
                        {group.items.map(renderSessionRow)}
                      </div>
                    </div>
                  ))}

                  {browserRows.length > 0 && (
                    <div className="resource-group" data-browsers-group="true">
                      <div className="resource-group-head">
                        <span className="resource-group-icon" aria-hidden="true">
                          <IconGlobe size={12} />
                        </span>
                        <span className="resource-group-name">{t("list.browsersGroup")}</span>
                        <span className="resource-group-count">{browserRows.length}</span>
                      </div>
                      <div className="resource-list">
                        {browserRows.map(renderSessionRow)}
                      </div>
                    </div>
                  )}
                </>
              )}

              {(data.unmeasuredTerminalCount > 0 || (data.unmeasuredAgentCount ?? 0) > 0) && (
                <div className="resource-unmeasured-summary" data-unmeasured-summary="true">
                  {data.unmeasuredTerminalCount > 0 && (
                    <span>
                      {t("list.unmeasuredTerminals", { count: data.unmeasuredTerminalCount })}
                    </span>
                  )}
                  {(data.unmeasuredAgentCount ?? 0) > 0 && (
                    <span>
                      {t("list.unmeasuredAgents", { count: data.unmeasuredAgentCount ?? 0 })}
                    </span>
                  )}
                </div>
              )}
            </section>
          </>
        )}
      </div>
      )}
    </>
  );
};

export interface ResourceStatusBarProps {
  /** Optional fetcher override for tests/fixtures. */
  fetchMetrics?: (forceRefresh: boolean) => Promise<SystemMetricsSnapshot>;
  /** Optional PTY bridge adapter override for tests/fixtures. */
  ptyAdapter?: ResourcePtyAdapter | null;
  /** Optional callback to focus a running terminal pane from the PTY tab. */
  onGoToTerminal?: (id: string) => void;
  /** Optional polling interval override for tests (defaults to 10_000 ms). */
  pollIntervalMs?: number;
  /** Optional initial state for SSR/unit tests. */
  defaultOpen?: boolean;
  defaultTab?: ResourcePanelTab;
  initialData?: SystemMetricsSnapshot | null;
}

export const ResourceStatusBar: React.FC<ResourceStatusBarProps> = ({
  fetchMetrics,
  ptyAdapter,
  onGoToTerminal,
  pollIntervalMs = OPEN_POLL_INTERVAL_MS,
  defaultOpen = false,
  defaultTab = "resources",
  initialData = null,
}) => {
  const { t, i18n } = useTranslation("resourceManager");
  const locale = resolveDisplayLocale(i18n.resolvedLanguage ?? i18n.language);

  const [open, setOpen] = useState(defaultOpen);
  const [activeTab, setActiveTab] = useState<ResourcePanelTab>(defaultTab);
  const [data, setData] = useState<SystemMetricsSnapshot | null>(initialData);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [ptyState, setPtyState] = useState<ResourcePtyState>({
    available: false,
    persistent: false,
    sessions: [],
    bindings: null,
    loading: false,
    fetchError: null,
  });
  const [ptyPendingConfirm, setPtyPendingConfirm] = useState<PtyPendingConfirm>(null);
  const [, setResizeTick] = useState(0);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const requestSeqRef = useRef(0);
  const ptySeqRef = useRef(0);
  const isOpenRef = useRef(open);
  isOpenRef.current = open;
  const ptyConfirmRef = useRef<PtyPendingConfirm>(ptyPendingConfirm);
  ptyConfirmRef.current = ptyPendingConfirm;

  const resolvePtyAdapter = useCallback((): ResourcePtyAdapter | null => {
    if (ptyAdapter !== undefined) return ptyAdapter;
    if (typeof window !== "undefined" && window.__HAOAGENT_TERMINAL__) {
      return window.__HAOAGENT_TERMINAL__;
    }
    return null;
  }, [ptyAdapter]);

  const loadPtys = useCallback(async () => {
    const adapter = resolvePtyAdapter();
    if (!adapter) {
      setPtyState({
        available: false,
        persistent: false,
        sessions: [],
        bindings: null,
        loading: false,
        fetchError: null,
      });
      return;
    }
    const seq = ++ptySeqRef.current;
    setPtyState((prev) => ({ ...prev, available: true, loading: true }));
    try {
      const [listRes, bindingsRes] = await Promise.all([
        adapter.listSessions(),
        adapter.getBindings ? adapter.getBindings().catch(() => null) : Promise.resolve(null),
      ]);
      if (seq !== ptySeqRef.current) return;
      setPtyState({
        available: true,
        persistent: listRes.persistent,
        sessions: listRes.sessions,
        bindings: bindingsRes,
        loading: false,
        fetchError: null,
      });
    } catch (err) {
      if (seq !== ptySeqRef.current) return;
      setPtyState((prev) => ({
        ...prev,
        available: true,
        loading: false,
        fetchError: err instanceof Error ? err.message : String(err),
      }));
    }
  }, [resolvePtyAdapter]);

  const load = useCallback(
    async (forceRefresh: boolean) => {
      const seq = ++requestSeqRef.current;
      setLoading(true);
      try {
        const result = fetchMetrics
          ? await fetchMetrics(forceRefresh)
          : await api.getSystemMetrics(forceRefresh);
        if (seq !== requestSeqRef.current) return;
        setData(result);
        setFetchError(null);
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        setFetchError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [fetchMetrics]
  );

  const handleRefreshAll = useCallback(() => {
    void load(true);
    void loadPtys();
  }, [load, loadPtys]);

  const handleKillSessions = useCallback(
    async (options: {
      ids: string[];
      requireIdle: boolean;
      force?: boolean;
      expectedStartedAt?: Record<string, number>;
    }): Promise<TerminalKillBatchResult> => {
      const adapter = resolvePtyAdapter();
      if (!adapter?.killSessions) {
        return {
          ok: false,
          results: options.ids.map((id) => ({
            id,
            outcome: "refused" as const,
            reason: "unsupported" as const,
          })),
          killedCount: 0,
          alreadyExitedCount: 0,
          refusedCount: options.ids.length,
          unverifiableCount: 0,
        };
      }
      const res = await adapter.killSessions(options);
      await loadPtys();
      return res;
    },
    [loadPtys, resolvePtyAdapter]
  );

  const handleRestartDaemon = useCallback(async () => {
    const adapter = resolvePtyAdapter();
    if (!adapter?.restartDaemon) return { ok: false };
    const res = await adapter.restartDaemon();
    await loadPtys();
    return res;
  }, [loadPtys, resolvePtyAdapter]);

  // Open-only polling: fetch on open and poll while open; immediately stop when closed or unmounted.
  useEffect(() => {
    if (!open) {
      // Invalidate any in-flight request started before closing.
      requestSeqRef.current += 1;
      ptySeqRef.current += 1;
      setLoading(false);
      setPtyState((prev) => (prev.loading ? { ...prev, loading: false } : prev));
      setPtyPendingConfirm(null);
      return;
    }
    void load(true);
    void loadPtys();
    const timer = window.setInterval(() => {
      if (!isOpenRef.current) return;
      void load(false);
      void loadPtys();
    }, pollIntervalMs);
    return () => {
      window.clearInterval(timer);
      requestSeqRef.current += 1;
      ptySeqRef.current += 1;
    };
  }, [open, pollIntervalMs, load, loadPtys]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (popoverRef.current?.contains(target)) return;
      if (triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (
        (event.target instanceof Element &&
          event.target.closest("[aria-modal=\"true\"], dialog[open]")) ||
        document.querySelector("[aria-modal=\"true\"], dialog[open]")
      ) {
        return;
      }
      event.preventDefault();
      if (ptyConfirmRef.current) {
        setPtyPendingConfirm(null);
        return;
      }
      setOpen(false);
      triggerRef.current?.focus();
    };
    const onResize = () => setResizeTick((n) => n + 1);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);

  const hasError = Boolean(fetchError || data?.error);
  const isUnsupported = data?.errorCode === "unsupported_platform";
  const memPct =
    data && !isUnsupported && data.host.totalMemoryBytes > 0
      ? computeMemoryUsagePercent(data.host.usedMemoryBytes, data.host.totalMemoryBytes)
      : null;
  const cpuText = data && !isUnsupported ? formatCpuPercent(data.host.cpuPercent, locale) : null;
  const memText = memPct !== null ? formatCpuPercent(memPct, locale) : null;

  const badgeText =
    data && !isUnsupported && memText !== null
      ? data.host.cpuPercent !== null && cpuText !== null
        ? `${cpuText} · ${memText}`
        : memText
      : t("triggerShort");

  const triggerAria =
    cpuText !== null && memText !== null
      ? t("triggerAriaLoaded", { cpu: cpuText, memory: memText })
      : t("triggerAria");

  const triggerTitle = hasError
    ? t("triggerTitleError")
    : cpuText !== null && memText !== null
      ? t("triggerTitleLoaded", { cpu: cpuText, memory: memText })
      : t("triggerTitle");

  const pos = open && triggerRef.current ? computePopoverPosition(triggerRef.current) : null;

  return (
    <div className="resource-status">
      <button
        ref={triggerRef}
        type="button"
        className={`resource-trigger${hasError ? " has-error" : ""}`}
        data-resource-trigger="true"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={triggerAria}
        title={triggerTitle}
        onClick={() => setOpen((v) => !v)}
      >
        <IconPulse size={12} />
        <span className="resource-trigger-label">{badgeText}</span>
      </button>

      {open &&
        pos &&
        createPortal(
          <div
            ref={popoverRef}
            className="resource-popover"
            role="dialog"
            aria-label={t("popoverAria")}
            style={{ right: pos.right, bottom: pos.bottom, maxHeight: pos.maxHeight }}
          >
            <ResourcePopoverContent
              data={data}
              loading={loading || ptyState.loading}
              fetchError={fetchError}
              activeTab={activeTab}
              onSelectTab={(tab) => {
                setActiveTab(tab);
                if (tab !== "ptys") setPtyPendingConfirm(null);
              }}
              onRefresh={handleRefreshAll}
              onClose={() => {
                setOpen(false);
                triggerRef.current?.focus();
              }}
              ptyState={ptyState}
              ptyPendingConfirm={ptyPendingConfirm}
              onPtyPendingConfirmChange={setPtyPendingConfirm}
              onKillSessions={handleKillSessions}
              onRestartDaemon={handleRestartDaemon}
              onGoToTerminal={
                onGoToTerminal
                  ? (id) => {
                      onGoToTerminal(id);
                      setOpen(false);
                    }
                  : undefined
              }
            />
          </div>,
          document.body
        )}
    </div>
  );
};
