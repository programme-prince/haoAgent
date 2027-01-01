import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { ListeningPortEntry, ListeningPortsResponse } from "@haoagent/shared";
import { api } from "../api.js";
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconCopy,
  IconExternalLink,
  IconFolder,
  IconPlug,
  IconRefresh,
} from "../icons.js";
import "./ports-status.css";

const POPOVER_WIDTH = 392;
const POPOVER_MAX_HEIGHT = 520;
const POPOVER_MARGIN = 8;
/** Poll only while the popover is open to avoid background subprocess churn. */
const OPEN_POLL_INTERVAL_MS = 10_000;
const INITIAL_FETCH_DELAY_MS = 1500;

export interface WorkspacePortGroup {
  key: string;
  name: string;
  path?: string;
  ports: ListeningPortEntry[];
}

export interface GroupedListeningPorts {
  workspaceGroups: WorkspacePortGroup[];
  externalPorts: ListeningPortEntry[];
}

export function formatPortBindAddress(entry: Pick<ListeningPortEntry, "address" | "port" | "family">): string {
  const addr = entry.address.trim();
  if (entry.family === "ipv6" && addr && !addr.startsWith("[")) {
    return `[${addr}]:${entry.port}`;
  }
  return `${addr}:${entry.port}`;
}

export function buildPortUrl(entry: Pick<ListeningPortEntry, "address" | "port" | "family">): string {
  const raw = entry.address.trim();
  if (!raw || raw === "0.0.0.0" || raw === "*" || raw === "::" || raw === "[::]") {
    return `http://127.0.0.1:${entry.port}`;
  }
  if (entry.family === "ipv6" || raw.includes(":")) {
    const unwrapped = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
    const encoded =
      unwrapped.includes("%") && !unwrapped.includes("%25")
        ? unwrapped.replaceAll("%", "%25")
        : unwrapped;
    return `http://[${encoded}]:${entry.port}`;
  }
  const zoneIdx = raw.indexOf("%");
  const host = zoneIdx > 0 ? raw.slice(0, zoneIdx) : raw;
  return `http://${host}:${entry.port}`;
}

export function groupListeningPorts(ports: ListeningPortEntry[]): GroupedListeningPorts {
  const groupsMap = new Map<string, WorkspacePortGroup>();
  const externalPorts: ListeningPortEntry[] = [];

  for (const entry of ports) {
    if (entry.external) {
      externalPorts.push(entry);
      continue;
    }
    const key = entry.workspaceId || entry.workspacePath || entry.workspaceName || "workspace";
    const existing = groupsMap.get(key);
    if (existing) {
      existing.ports.push(entry);
    } else {
      groupsMap.set(key, {
        key,
        name: entry.workspaceName || entry.workspacePath || key,
        path: entry.workspacePath,
        ports: [entry],
      });
    }
  }

  const workspaceGroups = Array.from(groupsMap.values()).sort((a, b) => a.name.localeCompare(b.name));
  return { workspaceGroups, externalPorts };
}

function computePopoverPosition(anchorEl: HTMLButtonElement): { right: number; bottom: number; maxHeight: number } {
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

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below.
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export interface PortsPopoverContentProps {
  data: ListeningPortsResponse | null;
  loading: boolean;
  fetchError: string | null;
  externalExpanded: boolean;
  copiedKey: string | null;
  onToggleExternal: () => void;
  onRefresh: () => void;
  onClose: () => void;
  onCopyUrl: (entry: ListeningPortEntry, rowKey: string) => void;
  onOpenUrl?: (url: string) => void;
}

export const PortsPopoverContent: React.FC<PortsPopoverContentProps> = ({
  data,
  loading,
  fetchError,
  externalExpanded,
  copiedKey,
  onToggleExternal,
  onRefresh,
  onClose,
  onCopyUrl,
  onOpenUrl,
}) => {
  const { t } = useTranslation("misc");
  const ports = data?.ports ?? [];
  const { workspaceGroups, externalPorts } = useMemo(() => groupListeningPorts(ports), [ports]);
  const workspaceCount = data?.counts.workspace ?? 0;
  const externalCount = data?.counts.external ?? 0;
  const hasAnyPorts = ports.length > 0;

  const backendErrorText = useMemo(() => {
    if (!data?.error) return null;
    if (data.errorCode === "unsupported_platform") return t("ports.errorUnsupported");
    if (hasAnyPorts) return t("ports.errorPartial", { detail: data.error });
    return `${t("ports.errorPrefix")}: ${data.error}`;
  }, [data, hasAnyPorts, t]);

  const errorMessage = fetchError
    ? `${t("ports.errorPrefix")}: ${fetchError}`
    : backendErrorText;

  const renderPortRow = (entry: ListeningPortEntry) => {
    const rowKey = `${entry.family}|${entry.address}|${entry.port}|${entry.pid}`;
    const bindAddr = formatPortBindAddress(entry);
    const url = buildPortUrl(entry);
    const copied = copiedKey === rowKey;
    return (
      <div
        key={rowKey}
        className={`ports-row${entry.external ? " is-external" : ""}`}
        data-port={entry.port}
        data-external={entry.external ? "true" : "false"}
      >
        <span className="ports-row-port">{entry.port}</span>
        <span className="ports-row-proc-wrap">
          <span
            className="ports-row-proc"
            title={`${entry.processName} (${t("ports.pidTitle", { pid: entry.pid })})`}
          >
            {entry.processName}
          </span>
          {entry.external && (
            <span className="ports-external-badge">{t("ports.externalBadge")}</span>
          )}
        </span>
        <span className="ports-row-addr" title={bindAddr}>{bindAddr}</span>
        <span className="ports-row-actions">
          <button
            type="button"
            className="ports-row-action-btn"
            aria-label={t("ports.copyAddress")}
            title={`${t("ports.copyAddress")}: ${url}`}
            onClick={() => onCopyUrl(entry, rowKey)}
          >
            {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
          </button>
          {onOpenUrl && (
            <button
              type="button"
              className="ports-row-action-btn"
              aria-label={t("ports.openInBrowser")}
              title={`${t("ports.openInBrowser")}: ${url}`}
              onClick={() => onOpenUrl(url)}
            >
              <IconExternalLink size={12} />
            </button>
          )}
        </span>
      </div>
    );
  };

  return (
    <>
      <div className="ports-popover-head">
        <div className="ports-popover-title-wrap">
          <strong className="ports-popover-title">{t("ports.popoverTitle")}</strong>
          <span className="ports-popover-summary">
            {data
              ? t("ports.summary", { workspace: workspaceCount, external: externalCount })
              : t("ports.summaryLoading")}
          </span>
        </div>
        <div className="ports-popover-head-actions">
          <button
            type="button"
            className="ports-icon-btn"
            aria-label={t("ports.refresh")}
            title={t("ports.refresh")}
            disabled={loading}
            onClick={onRefresh}
          >
            <IconRefresh size={13} className={loading ? "is-spinning" : undefined} />
          </button>
          <button
            type="button"
            className="ports-icon-btn"
            aria-label={t("ports.close")}
            title={t("ports.close")}
            onClick={onClose}
          >
            <IconClose size={13} />
          </button>
        </div>
      </div>

      <div className="ports-popover-body">
        {errorMessage && (
          <div
            className={`ports-banner ${hasAnyPorts ? "warning" : "error"}`}
            role="alert"
          >
            {errorMessage}
          </div>
        )}

        {loading && !data ? (
          <div className="ports-state-msg">{t("ports.loading")}</div>
        ) : !hasAnyPorts && !errorMessage ? (
          <div className="ports-state-msg">{t("ports.emptyAll")}</div>
        ) : (
          <>
            {workspaceGroups.length > 0 ? (
              workspaceGroups.map((group) => (
                <section
                  key={group.key}
                  className="ports-group"
                  data-workspace-group={group.name}
                >
                  <div className="ports-group-head" title={group.path || group.name}>
                    <span className="ports-group-head-icon" aria-hidden="true">
                      <IconFolder size={12} />
                    </span>
                    <span className="ports-group-name">{group.name}</span>
                    <span className="ports-group-count">{group.ports.length}</span>
                  </div>
                  <div className="ports-list">
                    {group.ports.map(renderPortRow)}
                  </div>
                </section>
              ))
            ) : (
              hasAnyPorts && (
                <div className="ports-empty-hint">{t("ports.emptyWorkspace")}</div>
              )
            )}

            {externalPorts.length > 0 && (
              <section className="ports-external-section" data-external-section="true">
                <button
                  type="button"
                  className="ports-external-toggle"
                  aria-expanded={externalExpanded}
                  onClick={onToggleExternal}
                >
                  <span className="ports-group-head-icon" aria-hidden="true">
                    {externalExpanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                  </span>
                  <span className="ports-group-name">{t("ports.externalGroup")}</span>
                  <span className="ports-group-count">{externalPorts.length}</span>
                </button>
                {externalExpanded && (
                  <div className="ports-list">
                    {externalPorts.map(renderPortRow)}
                  </div>
                )}
              </section>
            )}
          </>
        )}
      </div>
    </>
  );
};

export interface PortsStatusBarProps {
  onOpenUrl?: (url: string) => void;
  onToast?: (message: string) => void;
  /** Optional fetcher override for tests/fixtures. */
  fetchPorts?: (forceRefresh: boolean) => Promise<ListeningPortsResponse>;
  /** Optional initial state for SSR/unit tests. */
  defaultOpen?: boolean;
  defaultExternalExpanded?: boolean;
  initialData?: ListeningPortsResponse | null;
}

export const PortsStatusBar: React.FC<PortsStatusBarProps> = ({
  onOpenUrl,
  onToast,
  fetchPorts,
  defaultOpen = false,
  defaultExternalExpanded = false,
  initialData = null,
}) => {
  const { t } = useTranslation("misc");
  const [open, setOpen] = useState(defaultOpen);
  const [externalExpanded, setExternalExpanded] = useState(defaultExternalExpanded);
  const [data, setData] = useState<ListeningPortsResponse | null>(initialData);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [, setResizeTick] = useState(0);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const requestSeqRef = useRef(0);
  const copiedTimerRef = useRef<number | null>(null);
  const initialTimerRef = useRef<number | null>(null);

  const load = useCallback(async (forceRefresh: boolean) => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    try {
      const result = fetchPorts
        ? await fetchPorts(forceRefresh)
        : await api.getSystemPorts(forceRefresh);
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
  }, [fetchPorts]);

  // One lightweight deferred fetch on mount so the badge displays the live workspace count.
  useEffect(() => {
    if (initialData !== null) return;
    initialTimerRef.current = window.setTimeout(() => {
      initialTimerRef.current = null;
      void load(false);
    }, INITIAL_FETCH_DELAY_MS);
    return () => {
      if (initialTimerRef.current !== null) {
        window.clearTimeout(initialTimerRef.current);
        initialTimerRef.current = null;
      }
    };
  }, [initialData, load]);

  // Poll only while the popover is open.
  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => {
      void load(false);
    }, OPEN_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [open, load]);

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
      if (event.target instanceof Element && event.target.closest("[aria-modal=\"true\"], dialog[open]")) {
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

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const handleToggle = () => {
    const next = !open;
    setOpen(next);
    if (next) {
      if (initialTimerRef.current !== null) {
        window.clearTimeout(initialTimerRef.current);
        initialTimerRef.current = null;
      }
      void load(true);
    }
  };

  const handleCopyUrl = useCallback(async (entry: ListeningPortEntry, rowKey: string) => {
    const url = buildPortUrl(entry);
    const ok = await copyText(url);
    if (ok) {
      setCopiedKey(rowKey);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => setCopiedKey(null), 1500);
      onToast?.(t("ports.copied", { url }));
    } else {
      onToast?.(t("ports.copyFailed"));
    }
  }, [onToast, t]);

  const handleOpenUrl = useCallback((url: string) => {
    setOpen(false);
    onOpenUrl?.(url);
  }, [onOpenUrl]);

  const hasError = Boolean(fetchError || data?.error);
  const workspaceCount = data ? data.counts.workspace : null;
  const externalCount = data ? data.counts.external : null;
  const triggerAria =
    workspaceCount !== null
      ? t("ports.triggerAria", { workspace: workspaceCount })
      : t("ports.triggerAriaUnknown");
  const triggerTitle = hasError
    ? t("ports.triggerTitleError")
    : workspaceCount !== null && externalCount !== null
      ? t("ports.triggerTitle", { workspace: workspaceCount, external: externalCount })
      : t("ports.triggerTitleUnknown");

  const pos = open && triggerRef.current ? computePopoverPosition(triggerRef.current) : null;

  return (
    <div className="ports-status">
      <button
        ref={triggerRef}
        type="button"
        className={`ports-trigger${hasError ? " has-error" : ""}`}
        data-ports-trigger="true"
        data-workspace-count={workspaceCount ?? ""}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={triggerAria}
        title={triggerTitle}
        onClick={handleToggle}
      >
        <IconPlug size={12} />
        <span className="ports-trigger-count">{workspaceCount ?? "–"}</span>
      </button>

      {open && pos && createPortal(
        <div
          ref={popoverRef}
          className="ports-popover"
          role="dialog"
          aria-label={t("ports.popoverAria")}
          style={{ right: pos.right, bottom: pos.bottom, maxHeight: pos.maxHeight }}
        >
          <PortsPopoverContent
            data={data}
            loading={loading}
            fetchError={fetchError}
            externalExpanded={externalExpanded}
            copiedKey={copiedKey}
            onToggleExternal={() => setExternalExpanded((v) => !v)}
            onRefresh={() => void load(true)}
            onClose={() => {
              setOpen(false);
              triggerRef.current?.focus();
            }}
            onCopyUrl={(entry, rowKey) => void handleCopyUrl(entry, rowKey)}
            onOpenUrl={onOpenUrl ? handleOpenUrl : undefined}
          />
        </div>,
        document.body
      )}
    </div>
  );
};
