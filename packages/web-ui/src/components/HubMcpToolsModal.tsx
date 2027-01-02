import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  HUB_MCP_TOOL_CATEGORY_ORDER,
  type HubMcpBuiltinCategory,
  type HubMcpToolCategory,
  type HubMcpToolInfo,
  type HubMcpToolsResponse,
} from "@haoagent/shared";
import { api } from "../api.js";
import {
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconRefresh,
  IconSearch,
} from "../icons.js";
import "./hub-mcp-tools-modal.css";

export interface HubMcpToolsModalProps {
  onClose: () => void;
  /** Optional loader override for tests; defaults to daemon read-only API. */
  loadTools?: (locale: "zh-CN" | "en-US", signal?: AbortSignal) => Promise<HubMcpToolsResponse>;
}

type CategoryFilter = "all" | HubMcpToolCategory;

const BUILTIN_CATEGORY_SET = new Set<string>(HUB_MCP_TOOL_CATEGORY_ORDER);
const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function normalizeBuiltinCategory(category: string): HubMcpBuiltinCategory {
  return BUILTIN_CATEGORY_SET.has(category) ? (category as HubMcpBuiltinCategory) : "other";
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hasAttribute("hidden") && el.getClientRects().length > 0
  );
}

function normalizeUiLocale(language: string | undefined): "zh-CN" | "en-US" {
  return language === "en-US" || language?.startsWith("en") ? "en-US" : "zh-CN";
}

function matchesSearch(tool: HubMcpToolInfo, normQuery: string): boolean {
  if (!normQuery) return true;
  if (tool.name.toLowerCase().includes(normQuery)) return true;
  if (tool.title && tool.title.toLowerCase().includes(normQuery)) return true;
  return (tool.description ?? "").toLowerCase().includes(normQuery);
}

function formatDefaultValue(value: string | number | boolean | null): string {
  if (value === null) return "null";
  if (typeof value === "string") return `"${value}"`;
  return String(value);
}

export function HubMcpToolsModal({ onClose, loadTools }: HubMcpToolsModalProps) {
  const { t, i18n } = useTranslation("settings");
  const titleId = useId();
  const locale = normalizeUiLocale(i18n.language);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const dialogRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const requestSeqRef = useRef(0);

  const [data, setData] = useState<HubMcpToolsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("all");
  const [expandedNames, setExpandedNames] = useState<Set<string>>(() => new Set());
  const [reloadNonce, setReloadNonce] = useState(0);

  // Capture triggering element on mount and restore focus on unmount.
  useEffect(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement) {
      restoreFocusRef.current = active;
    }
    searchInputRef.current?.focus({ preventScroll: true });
    return () => {
      const prev = restoreFocusRef.current;
      if (prev && prev.isConnected) {
        prev.focus({ preventScroll: true });
      }
    };
  }, []);

  // Close on Escape without letting global listeners act on the same keypress,
  // and trap Tab/Shift+Tab focus inside the modal dialog.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = getFocusableElements(dialog);
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.focus({ preventScroll: true });
        return;
      }
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement;
      if (
        !(active instanceof HTMLElement) ||
        !dialog.contains(active) ||
        active === dialog
      ) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus({ preventScroll: true });
        return;
      }
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus({ preventScroll: true });
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, []);

  // Fetch tools from daemon (re-runs when language changes or user retries).
  useEffect(() => {
    const seq = ++requestSeqRef.current;
    const controller = new AbortController();
    setLoading(true);
    setError(null);

    const fetcher =
      loadTools ??
      ((targetLocale: "zh-CN" | "en-US", signal?: AbortSignal) =>
        api.listHubMcpTools(targetLocale, { signal }));

    Promise.resolve()
      .then(() => fetcher(locale, controller.signal))
      .then((res) => {
        if (seq !== requestSeqRef.current || controller.signal.aborted) return;
        setData(res);
        setLoading(false);
      })
      .catch((err) => {
        if (seq !== requestSeqRef.current || controller.signal.aborted) return;
        const message = err instanceof Error && err.message ? err.message : t("mcp.hubTools.loadErrorFallback");
        setError(message);
        setLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [locale, loadTools, reloadNonce, t]);

  const handleRetry = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  const toggleExpanded = useCallback((toolName: string) => {
    setExpandedNames((prev) => {
      const next = new Set(prev);
      if (next.has(toolName)) next.delete(toolName);
      else next.add(toolName);
      return next;
    });
  }, []);

  const normQuery = query.trim().toLowerCase();

  const builtinTools = data?.tools ?? [];
  const remoteTools = data?.remoteWorkspaceTools ?? [];

  const availableCategories = useMemo(() => {
    const counts = new Map<HubMcpBuiltinCategory, number>();
    for (const tool of builtinTools) {
      const cat = normalizeBuiltinCategory(tool.category);
      counts.set(cat, (counts.get(cat) ?? 0) + 1);
    }
    const items: Array<{ id: HubMcpToolCategory; count: number }> = [];
    for (const cat of HUB_MCP_TOOL_CATEGORY_ORDER) {
      const count = counts.get(cat) ?? 0;
      if (count > 0) items.push({ id: cat, count });
    }
    if (remoteTools.length > 0) {
      items.push({ id: "remoteWorkspace", count: remoteTools.length });
    }
    return items;
  }, [builtinTools, remoteTools]);

  const filteredBuiltinGroups = useMemo(() => {
    if (categoryFilter === "remoteWorkspace") return [];
    const byCat = new Map<HubMcpBuiltinCategory, HubMcpToolInfo[]>();
    for (const tool of builtinTools) {
      const cat = normalizeBuiltinCategory(tool.category);
      if (categoryFilter !== "all" && cat !== categoryFilter) continue;
      if (!matchesSearch(tool, normQuery)) continue;
      const list = byCat.get(cat);
      if (list) list.push(tool);
      else byCat.set(cat, [tool]);
    }
    return HUB_MCP_TOOL_CATEGORY_ORDER
      .filter((cat) => byCat.has(cat))
      .map((cat) => ({
        id: cat,
        items: byCat.get(cat)!,
      }));
  }, [builtinTools, categoryFilter, normQuery]);

  const filteredRemoteTools = useMemo(() => {
    if (categoryFilter !== "all" && categoryFilter !== "remoteWorkspace") return [];
    return remoteTools.filter((tool) => matchesSearch(tool, normQuery));
  }, [remoteTools, categoryFilter, normQuery]);

  const matchedBuiltinCount = useMemo(
    () => filteredBuiltinGroups.reduce((sum, g) => sum + g.items.length, 0),
    [filteredBuiltinGroups]
  );
  const matchedTotal = matchedBuiltinCount + filteredRemoteTools.length;
  const overallTotal = builtinTools.length + remoteTools.length;

  const renderToolCard = (tool: HubMcpToolInfo, isRemote: boolean) => {
    const expanded = expandedNames.has(tool.name);
    const paramCount = tool.params.length;
    const panelId = `hub-mcp-params-${tool.name}`;

    return (
      <div
        key={tool.name}
        className={`hub-mcp-tool-card ${isRemote ? "is-remote" : ""}`}
        data-tool-name={tool.name}
      >
        <button
          type="button"
          className="hub-mcp-tool-toggle"
          aria-expanded={expanded}
          aria-controls={panelId}
          onClick={() => toggleExpanded(tool.name)}
        >
          <div className="hub-mcp-tool-main">
            <div className="hub-mcp-tool-name-row">
              <code className="hub-mcp-tool-name">{tool.name}</code>
              {tool.title && tool.title !== tool.name && (
                <span className="hub-mcp-tool-title-meta">{tool.title}</span>
              )}
              <span className="hub-mcp-tool-param-pill">
                {paramCount === 0
                  ? t("mcp.hubTools.noParams")
                  : t("mcp.hubTools.paramCount", { count: paramCount })}
              </span>
            </div>
            <p className="hub-mcp-tool-desc">{tool.description}</p>
          </div>
          <span className="hub-mcp-tool-chevron" aria-hidden="true">
            {expanded ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
          </span>
        </button>

        {expanded && (
          <div id={panelId} className="hub-mcp-tool-params">
            {paramCount === 0 ? (
              <p className="hub-mcp-tool-params-empty">{t("mcp.hubTools.noParams")}</p>
            ) : (
              tool.params.map((param) => (
                <div key={param.name} className="hub-mcp-param-row">
                  <div className="hub-mcp-param-head">
                    <code className="hub-mcp-param-name">{param.name}</code>
                    <span
                      className={`hub-mcp-param-badge ${param.required ? "is-required" : "is-optional"}`}
                    >
                      {param.required
                        ? t("mcp.hubTools.paramRequired")
                        : t("mcp.hubTools.paramOptional")}
                    </span>
                    <span className="hub-mcp-param-type">{param.type}</span>
                  </div>
                  {param.description && (
                    <p className="hub-mcp-param-desc">{param.description}</p>
                  )}
                  {(param.enumValues?.length || param.defaultValue !== undefined) && (
                    <div className="hub-mcp-param-meta">
                      {param.enumValues && param.enumValues.length > 0 && (
                        <span>
                          {t("mcp.hubTools.paramEnum", {
                            values: param.enumValues.join(" | "),
                          })}
                        </span>
                      )}
                      {param.defaultValue !== undefined && (
                        <span>
                          {t("mcp.hubTools.paramDefault", {
                            value: formatDefaultValue(param.defaultValue),
                          })}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="modal mcp-catalog-modal hub-mcp-tools-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header hub-mcp-tools-header">
          <div className="hub-mcp-tools-heading">
            <div className="hub-mcp-tools-title-row">
              <h3 id={titleId}>{t("mcp.hubTools.title")}</h3>
              {data && (
                <span className="hub-mcp-tools-count-badge">
                  {normQuery || categoryFilter !== "all"
                    ? t("mcp.hubTools.filteredCount", {
                        matched: matchedTotal,
                        total: overallTotal,
                      })
                    : t("mcp.hubTools.totalCount", { count: overallTotal })}
                </span>
              )}
            </div>
            {data && (
              <p className="hub-mcp-tools-subtitle">
                {t("mcp.hubTools.subtitle", {
                  builtin: builtinTools.length,
                  remote: remoteTools.length,
                })}
              </p>
            )}
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label={t("mcp.hubTools.close")}
          >
            <IconClose size={15} />
          </button>
        </div>

        <div className="hub-mcp-tools-body">
          <div className="hub-mcp-tools-controls">
            <div className="mcp-search-box hub-mcp-tools-search-box">
              <IconSearch size={14} className="mcp-search-icon" />
              <input
                ref={searchInputRef}
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("mcp.hubTools.searchPlaceholder")}
                aria-label={t("mcp.hubTools.searchAria")}
              />
              {query && (
                <button
                  type="button"
                  className="hub-mcp-tools-clear-btn"
                  onClick={() => {
                    setQuery("");
                    searchInputRef.current?.focus({ preventScroll: true });
                  }}
                  aria-label={t("mcp.hubTools.clearSearch")}
                >
                  <IconClose size={12} />
                </button>
              )}
            </div>

            {data && availableCategories.length > 0 && (
              <div
                className="mcp-category-pills hub-mcp-tools-pills"
                role="tablist"
                aria-label={t("mcp.hubTools.categoriesAria")}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={categoryFilter === "all"}
                  className={`mcp-cat-pill ${categoryFilter === "all" ? "active" : ""}`}
                  onClick={() => setCategoryFilter("all")}
                >
                  {t("mcp.hubTools.categories.all")} ({overallTotal})
                </button>
                {availableCategories.map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    role="tab"
                    aria-selected={categoryFilter === cat.id}
                    className={`mcp-cat-pill ${categoryFilter === cat.id ? "active" : ""}`}
                    onClick={() => setCategoryFilter(cat.id)}
                  >
                    {t(`mcp.hubTools.categories.${cat.id}`)} ({cat.count})
                  </button>
                ))}
              </div>
            )}
          </div>

          {loading ? (
            <div className="hub-mcp-tools-state" role="status">
              {t("mcp.hubTools.loading")}
            </div>
          ) : error ? (
            <div className="hub-mcp-tools-state is-error" role="alert">
              <div>{t("mcp.hubTools.loadErrorTitle")}</div>
              <p className="hub-mcp-tools-error-detail">{error}</p>
              <button type="button" className="btn sm" onClick={handleRetry}>
                <IconRefresh size={13} /> {t("mcp.hubTools.retry")}
              </button>
            </div>
          ) : matchedTotal === 0 ? (
            <div className="hub-mcp-tools-state" role="status">
              <div>{t("mcp.hubTools.emptySearch")}</div>
              {(query || categoryFilter !== "all") && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    setQuery("");
                    setCategoryFilter("all");
                    searchInputRef.current?.focus({ preventScroll: true });
                  }}
                >
                  {t("mcp.hubTools.clearFilters")}
                </button>
              )}
            </div>
          ) : (
            <div className="hub-mcp-tools-list">
              {filteredBuiltinGroups.map((group) => (
                <section key={group.id} className="hub-mcp-tools-group">
                  <div className="hub-mcp-tools-group-head">
                    <span className="hub-mcp-tools-group-title">
                      {t(`mcp.hubTools.categories.${group.id}`)}
                    </span>
                    <span className="mcp-catalog-count">{group.items.length}</span>
                  </div>
                  <div className="hub-mcp-tools-items">
                    {group.items.map((tool) => renderToolCard(tool, false))}
                  </div>
                </section>
              ))}

              {filteredRemoteTools.length > 0 && (
                <section
                  className="hub-mcp-tools-group"
                  data-section="remote-workspace"
                >
                  <div className="hub-mcp-tools-group-head">
                    <span className="hub-mcp-tools-group-title">
                      {t("mcp.hubTools.categories.remoteWorkspace")}
                    </span>
                    <span className="mcp-catalog-count">{filteredRemoteTools.length}</span>
                    <span className="hub-mcp-tools-scope-note">
                      {t("mcp.hubTools.remoteOnlyNote")}
                    </span>
                  </div>
                  <div className="hub-mcp-tools-items">
                    {filteredRemoteTools.map((tool) => renderToolCard(tool, true))}
                  </div>
                </section>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
