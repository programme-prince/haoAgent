import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  HOOK_EVENTS,
  type HookEventName,
  type HookAuditEntry,
  type HookExecutionLogEntry,
  type OfferRecord,
  type StoredHookRule,
  type UserHookRuleWithSource,
} from "@haoagent/shared";
import { api } from "../api.js";
import {
  IconBell,
  IconCheck,
  IconCheckCircle,
  IconChevronRight,
  IconClock,
  IconCopy,
  IconPlus,
  IconRefresh,
  IconShield,
  IconShieldAsk,
  IconTerminal,
  IconTrash,
  IconXCircle,
  IconZap,
} from "../icons.js";
import { formatDateTime, formatNumber, formatRelativeTime, formatTime } from "../i18n/format.js";
import type { ResolvedLocale } from "../i18n/index.js";
import { InspectorCompactSelect } from "./InspectorSelect.js";
import { DecisionPrompt } from "./DecisionPrompt.js";
import { HookOfferDetails } from "./HookOfferDetails.js";
import "./hooks-settings.css";

type ScopeFilter = "all" | "global" | "workspace";

function getBaseName(raw: string): string {
  const trimmed = raw.trim();
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

function normalizeRuntimeName(command: string): { key: string; base: string; label: string } | null {
  const base = getBaseName(command).toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
  if (base === "node" || base === "nodejs") return { key: "node", base, label: "Node.js" };
  if (base === "deno") return { key: "deno", base, label: "Deno" };
  if (base === "bun") return { key: "bun", base, label: "Bun" };
  if (base === "python" || base === "python3" || base === "py") return { key: "python", base, label: "Python" };
  if (base === "bash") return { key: "shell", base, label: "Bash" };
  if (base === "sh") return { key: "shell", base, label: "sh" };
  if (base === "zsh") return { key: "shell", base, label: "zsh" };
  if (base === "pwsh" || base === "powershell") return { key: "shell", base, label: "PowerShell" };
  if (base === "cmd") return { key: "shell", base, label: "cmd" };
  return null;
}

function formatFullCommand(command: string, args?: string[]): string {
  return [command, ...(args ?? [])].filter(Boolean).join(" ");
}

function formatCopyPart(part: string): string {
  return part === "" || /[\s"']/.test(part) ? JSON.stringify(part) : part;
}

function formatCopyCommand(command: string, args?: string[]): string {
  return [command, ...(args ?? [])].map(formatCopyPart).join(" ");
}

function formatTimeoutSeconds(timeoutMs: number, locale: ResolvedLocale): string {
  return formatNumber(timeoutMs / 1000, locale, { maximumFractionDigits: 1 });
}

function describeHookCommand(command: string, args: string[] | undefined, t: TFunction<"settings">): string {
  const argList = args ?? [];
  const runtime = normalizeRuntimeName(command);
  const fullLength = formatFullCommand(command, argList).length;

  if (runtime) {
    if (runtime.key === "node" || runtime.key === "deno" || runtime.key === "bun") {
      for (const arg of argList) {
        if (arg === "--") break;
        if (
          arg === "-e" ||
          arg === "--eval" ||
          arg === "-p" ||
          arg === "--print" ||
          arg.startsWith("--eval=") ||
          arg.startsWith("--print=")
        ) {
          return t("hooks.commandSummary.inlineScript", { runtime: runtime.label, count: fullLength });
        }
        if (!arg.startsWith("-")) {
          return t("hooks.commandSummary.script", { runtime: runtime.label, name: getBaseName(arg) });
        }
      }
    } else if (runtime.key === "python") {
      for (const arg of argList) {
        if (arg === "--") break;
        if (arg === "-c") {
          return t("hooks.commandSummary.inlineScript", { runtime: runtime.label, count: fullLength });
        }
        if (!arg.startsWith("-")) {
          return t("hooks.commandSummary.script", { runtime: runtime.label, name: getBaseName(arg) });
        }
      }
    } else if (runtime.key === "shell") {
      const isCmd = runtime.base === "cmd";
      const isPwsh = runtime.base === "pwsh" || runtime.base === "powershell";
      for (const arg of argList) {
        if (arg === "--") break;
        const lower = arg.toLowerCase();
        const isInline = isCmd
          ? lower === "/c" || lower === "/k"
          : isPwsh
            ? lower === "-c" || lower === "-command" || lower === "-encodedcommand" || lower === "-enc"
            : /^-[a-z]*c[a-z]*$/i.test(arg);
        if (isInline) {
          return t("hooks.commandSummary.inlineShell", { runtime: runtime.label, count: fullLength });
        }
        const isFlag = arg.startsWith("-") || (isCmd && arg.startsWith("/"));
        if (!isFlag) {
          return t("hooks.commandSummary.script", { runtime: runtime.label, name: getBaseName(arg) });
        }
      }
    }
  }

  const base = getBaseName(command);
  if (argList.length > 0) {
    return t("hooks.commandSummary.withArgs", { name: base, count: argList.length });
  }
  return t("hooks.commandSummary.noArgs", { name: base });
}

function renderEventIcon(event: HookEventName) {
  switch (event) {
    case "dispatch.before":
      return <IconShieldAsk size={15} />;
    case "turn.completed":
      return <IconCheckCircle size={15} />;
    case "subsession.completed":
      return <IconZap size={15} />;
    case "worktree.created":
      return <IconTerminal size={15} />;
    case "approval.requested":
      return <IconBell size={15} />;
    case "board.card_moved":
      return <IconClock size={15} />;
    default:
      return <IconTerminal size={15} />;
  }
}

function CommandDetailPanel({
  id,
  command,
  args,
  timeoutMs,
  workspaceRoot,
  exitCode,
  error,
  onCopy,
  copied,
  locale,
  t,
}: {
  id: string;
  command: string;
  args?: string[];
  timeoutMs?: number;
  workspaceRoot?: string;
  exitCode?: number | null;
  error?: string;
  onCopy: (text: string) => void;
  copied: boolean;
  locale: ResolvedLocale;
  t: TFunction<"settings">;
}) {
  const hasCommand = command.length > 0;
  const copyText = hasCommand ? formatCopyCommand(command, args) : "";
  return (
    <div id={id} className="hooks-detail-panel">
      {hasCommand && (
        <div className="hooks-detail-panel-head">
          <span className="hooks-detail-label">{t("hooks.commandField")}</span>
          <button
            type="button"
            className="btn sm"
            onClick={() => onCopy(copyText)}
          >
            {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
            <span>{copied ? t("hooks.copied") : t("hooks.copyCommand")}</span>
          </button>
        </div>
      )}
      <div className="hooks-detail-grid">
        {hasCommand && <code className="hooks-code">{command}</code>}
        {hasCommand && args && args.length > 0 && (
          <div className="hooks-detail-kv">
            <span className="hooks-detail-label">{t("hooks.argsField")}</span>
            <code className="hooks-code">{args.join("\n")}</code>
          </div>
        )}
        {workspaceRoot && (
          <div className="hooks-detail-kv">
            <span className="hooks-detail-label">{t("hooks.workspaceField")}</span>
            <code className="hooks-code">{workspaceRoot}</code>
          </div>
        )}
        {error && (
          <div className="hooks-detail-kv">
            <span className="hooks-detail-label">{t("hooks.errorField")}</span>
            <div className="hooks-item-error">{error}</div>
          </div>
        )}
      </div>
      {(timeoutMs != null || exitCode != null || (hasCommand && (!args || args.length === 0))) && (
        <div className="hooks-detail-meta">
          {timeoutMs != null && (
            <span>{t("hooks.timeoutLabel", { seconds: formatTimeoutSeconds(timeoutMs, locale) })}</span>
          )}
          {exitCode != null && <span>{t("hooks.exitCodeLabel", { code: exitCode })}</span>}
          {hasCommand && (!args || args.length === 0) && <span>{t("hooks.noArgs")}</span>}
        </div>
      )}
    </div>
  );
}

export function HooksSettings(props: { onToast: (msg: string) => void }) {
  const { t, i18n } = useTranslation("settings");
  const locale: ResolvedLocale = i18n.resolvedLanguage?.startsWith("en") ? "en-US" : "zh-CN";
  const fieldIdPrefix = useId();
  const commandId = `${fieldIdPrefix}-command`;
  const timeoutId = `${fieldIdPrefix}-timeout`;
  const argsId = `${fieldIdPrefix}-args`;
  const addPanelId = `${fieldIdPrefix}-add-panel`;
  const auditPanelId = `${fieldIdPrefix}-audit-panel`;
  const logPanelId = `${fieldIdPrefix}-log-panel`;
  const onToastRef = useRef(props.onToast);
  onToastRef.current = props.onToast;
  const loadSeqRef = useRef(0);
  const selectedWsRef = useRef("");
  const trustSavingRef = useRef(false);
  const copyTimerRef = useRef<number | undefined>(undefined);

  const [rules, setRules] = useState<UserHookRuleWithSource[]>([]);
  const [effectiveHooks, setEffectiveHooks] = useState<StoredHookRule[]>([]);
  const [trustedWorkspaces, setTrustedWorkspaces] = useState<string[]>([]);
  const [workspaces, setWorkspaces] = useState<{ root: string; trusted: boolean }[]>([]);
  const [selectedWs, setSelectedWs] = useState("");
  const [loadedWs, setLoadedWs] = useState("");
  const [logs, setLogs] = useState<HookExecutionLogEntry[]>([]);
  const [audit, setAudit] = useState<HookAuditEntry[]>([]);
  const [restoreEntry, setRestoreEntry] = useState<HookAuditEntry>();
  const [pendingOffers, setPendingOffers] = useState<OfferRecord[]>([]);
  const [saving, setSaving] = useState(false);
  const [trustSaving, setTrustSaving] = useState(false);
  const [loading, setLoading] = useState(true);

  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>("all");
  const [addOpen, setAddOpen] = useState(false);
  const [auditOpen, setAuditOpen] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const [expandedDetails, setExpandedDetails] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [newEvent, setNewEvent] = useState<HookEventName>("turn.completed");
  const [newCommand, setNewCommand] = useState("");
  const [newArgs, setNewArgs] = useState("");
  const [newTimeoutSec, setNewTimeoutSec] = useState("30");

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const toggleDetails = (key: string) => {
    setExpandedDetails((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleCopyCommand = async (key: string, text: string) => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedKey(null), 1600);
      onToastRef.current(t("hooks.toasts.copied"));
    } catch {
      onToastRef.current(t("hooks.toasts.copyFailed"));
    }
  };

  const selectWorkspace = useCallback((root: string) => {
    if (root === selectedWsRef.current) return;
    selectedWsRef.current = root;
    loadSeqRef.current++;
    setSelectedWs(root);
  }, []);

  const loadHooks = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const ws = selectedWsRef.current;
    setLoading(true);
    try {
      const [hooks, log, auditResult, offers] = await Promise.allSettled([
        api.listHooks(ws || undefined),
        api.getHooksLog(),
        api.getHooksAudit(100),
        api.listOffers({ status: "pending", allPending: true }),
      ]);
      if (seq !== loadSeqRef.current) return;
      if (hooks.status === "fulfilled") {
        const result = hooks.value;
        const choices = [...result.workspaces].sort((a, b) => a.root.localeCompare(b.root));
        setRules(result.rules);
        setEffectiveHooks(result.hooks ?? []);
        setTrustedWorkspaces(result.trustedWorkspaces);
        setWorkspaces(choices);
        setLoadedWs(ws);
        if (!choices.some(({ root }) => root === ws)) selectWorkspace(choices[0]?.root ?? "");
      }
      if (log.status === "fulfilled") setLogs(log.value.entries);
      if (auditResult.status === "fulfilled") setAudit(auditResult.value.entries);
      if (offers.status === "fulfilled") setPendingOffers(offers.value.offers.filter((offer) => offer.kind === "hook_change"));
      const failed = [hooks, log, auditResult, offers].find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      onToastRef.current(err instanceof Error ? err.message : t("hooks.toasts.loadFailed"));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [selectWorkspace, t]);

  const resolveOffer = async (offer: OfferRecord, decision: "accept" | "reject") => {
    await api.decideOffer(offer.id, decision);
    onToastRef.current(decision === "accept" ? t("hooks.toasts.offerAccepted") : t("hooks.toasts.offerRejected"));
    await loadHooks();
  };

  useEffect(() => {
    void loadHooks();
    const refreshHooks = () => void loadHooks();
    window.addEventListener("haoagent:hooks-changed", refreshHooks);
    return () => window.removeEventListener("haoagent:hooks-changed", refreshHooks);
  }, [loadHooks, selectedWs]);

  const workspaceTrusted = workspaces.some(({ root, trusted }) => root === selectedWs && trusted);
  const workspaceLoaded = loadedWs === selectedWs;
  const workspaceRules = workspaceLoaded ? rules.filter((r) => r.source === "workspace") : [];
  const currentHooks = workspaceLoaded ? effectiveHooks : effectiveHooks.filter((h) => h.scope === "global");
  const globalEffectiveCount = currentHooks.filter((h) => h.scope === "global").length;
  const workspaceEffectiveCount = currentHooks.filter((h) => h.scope === "workspace").length;
  const activeScopeFilter: ScopeFilter = workspaceEffectiveCount > 0 ? scopeFilter : "all";
  const filteredEffectiveHooks = activeScopeFilter === "all"
    ? currentHooks
    : currentHooks.filter((h) => h.scope === activeScopeFilter);

  useEffect(() => {
    if (workspaceEffectiveCount === 0 && scopeFilter !== "all") {
      setScopeFilter("all");
    }
  }, [workspaceEffectiveCount, scopeFilter]);

  const failedLogCount = logs.filter((entry) => !entry.ok).length;

  const latestExecutionFor = (hook: StoredHookRule) => logs.find((entry) =>
    entry.hookId === hook.id && entry.scope === hook.scope &&
    (hook.scope !== "workspace" || entry.workspaceRoot === hook.workspaceRoot),
  );

  const failedEffectiveCount = currentHooks.filter((hook) => {
    const latest = latestExecutionFor(hook);
    return latest != null && !latest.ok;
  }).length;

  const riskLabel = (risk?: string) => risk === "high"
    ? t("hooks.risk.high")
    : risk === "medium"
      ? t("hooks.risk.medium")
      : t("hooks.risk.low");

  const auditActionLabel = (action: HookAuditEntry["action"]) => ({
    create: t("hooks.auditActions.create"),
    update: t("hooks.auditActions.update"),
    delete: t("hooks.auditActions.delete"),
    enable: t("hooks.auditActions.enable"),
    disable: t("hooks.auditActions.disable"),
    migrate: t("hooks.auditActions.migrate"),
    restore: t("hooks.auditActions.restore"),
  })[action];

  const persistGlobal = async (change: () => Promise<unknown>): Promise<boolean> => {
    setSaving(true);
    try {
      await change();
      onToastRef.current(t("hooks.toasts.saved"));
      await loadHooks();
      return true;
    } catch (err) {
      onToastRef.current(err instanceof Error ? err.message : t("hooks.toasts.saveFailed"));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const cmd = newCommand.trim();
    if (!cmd) return;
    const args = newArgs
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const timeoutMs = Math.min(120_000, Math.max(500, Math.round((Number(newTimeoutSec) || 30) * 1000)));
    const ok = await persistGlobal(() => api.createGlobalHook(
      { event: newEvent, command: cmd, ...(args.length ? { args } : {}), timeoutMs, enabled: true },
    ));
    if (ok) {
      setNewCommand("");
      setNewArgs("");
      setNewTimeoutSec("30");
      setAddOpen(false);
    }
  };

  const handleReload = async () => {
    try {
      await api.reloadHooks();
      props.onToast(t("hooks.toasts.reloaded"));
      await loadHooks();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("hooks.toasts.loadFailed"));
    }
  };

  const setWorkspaceTrust = async (workspaceRoot: string, trusted: boolean) => {
    if (!workspaceRoot || trustSavingRef.current) return;
    trustSavingRef.current = true;
    setTrustSaving(true);
    try {
      await api.trustHookWorkspace(workspaceRoot, trusted);
      props.onToast(trusted ? t("hooks.toasts.trusted") : t("hooks.toasts.untrusted"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("hooks.toasts.saveFailed"));
    } finally {
      await loadHooks();
      trustSavingRef.current = false;
      setTrustSaving(false);
    }
  };

  return (
    <div className="settings-section hooks-settings">
      <div className="settings-section-head">
        <div>
          <h3>{t("hooks.title")}</h3>
          <p>{t("hooks.description")}</p>
        </div>
        <button type="button" className="btn sm" onClick={() => void handleReload()}>
          <IconRefresh size={14} />
          <span>{t("hooks.reload")}</span>
        </button>
      </div>

      <div className="hooks-security-note">
        <IconShield size={14} className="hooks-security-icon" />
        <span>{t("hooks.securityHint")}</span>
      </div>

      {/* Pending suggestions: compact bar when empty, DecisionPrompt cards when pending */}
      {pendingOffers.length === 0 ? (
        <div className="hooks-empty-bar">
          <span className="hooks-empty-bar-title">{t("hooks.pendingTitle")}</span>
          <span className="hooks-empty-bar-text">{t("hooks.emptyPending")}</span>
        </div>
      ) : (
        <div className="settings-card highlight">
          <div className="settings-card-head">
            <div>
              <div className="settings-card-title-row">
                <span className="settings-card-title">{t("hooks.pendingTitle")}</span>
                <span className="hooks-count-badge is-accent">{pendingOffers.length}</span>
              </div>
              <p className="settings-card-desc">{t("hooks.pendingDesc")}</p>
            </div>
          </div>
          <div className="hooks-card-body">
            <div className="hooks-offer-list">
              {pendingOffers.map((offer) => (
                <DecisionPrompt
                  key={offer.id}
                  label={t("hooks.pendingTitle")}
                  heading={offer.title}
                  summary={t("hooks.createdBy", { actor: offer.botId })}
                  confirmLabel={t("hooks.accept")}
                  rejectLabel={t("hooks.reject")}
                  onConfirm={() => resolveOffer(offer, "accept")}
                  onReject={() => resolveOffer(offer, "reject")}
                >
                  {offer.summary && <p className="question-detail">{offer.summary}</p>}
                  <HookOfferDetails offer={offer} />
                </DecisionPrompt>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Merged Active Hooks section (global management + workspace overview) */}
      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">{t("hooks.effectiveTitle")}</span>
              {currentHooks.length > 0 && (
                <span className="hooks-count-badge">{currentHooks.length}</span>
              )}
            </div>
            <p className="settings-card-desc">{t("hooks.effectiveDesc")}</p>
            {currentHooks.length > 0 && (
              <div className="hooks-header-stats">
                <span>{t("hooks.globalCount", { count: globalEffectiveCount })}</span>
                <span>·</span>
                <span>{t("hooks.workspaceCount", { count: workspaceEffectiveCount })}</span>
                {failedEffectiveCount > 0 && (
                  <>
                    <span>·</span>
                    <span className="hooks-header-stat-err">
                      {t("hooks.failedCount", { count: failedEffectiveCount })}
                    </span>
                  </>
                )}
              </div>
            )}
          </div>
          <div className="settings-card-actions">
            <button
              type="button"
              className="btn sm"
              aria-expanded={addOpen}
              aria-controls={addPanelId}
              onClick={() => setAddOpen((prev) => !prev)}
            >
              <IconPlus size={14} />
              <span>{t("hooks.addButton")}</span>
            </button>
          </div>
        </div>

        <div className="hooks-card-body">
          {/* Collapsible Add Hook form */}
          {addOpen && (
            <div id={addPanelId} className="hooks-add-panel">
              <div className="hooks-add-panel-head">
                <div>
                  <div className="hooks-add-panel-title">{t("hooks.addPanelTitle")}</div>
                  <p className="hooks-add-panel-desc">{t("hooks.addPanelDesc")}</p>
                </div>
              </div>
              <form className="hooks-form" onSubmit={(e) => void handleAdd(e)}>
                <div className="hooks-form-row">
                  <div className="hooks-field hooks-field-event">
                    <span className="hooks-field-label">{t("hooks.eventLabel")}</span>
                    <InspectorCompactSelect
                      ariaLabel={t("hooks.eventLabel")}
                      value={newEvent}
                      options={HOOK_EVENTS.map((ev) => ({ value: ev, label: t(`hooks.events.${ev}`) }))}
                      onChange={(val) => setNewEvent(val as HookEventName)}
                    />
                  </div>
                  <label className="hooks-field hooks-field-command" htmlFor={commandId}>
                    <span className="hooks-field-label">{t("hooks.commandLabel")}</span>
                    <input
                      id={commandId}
                      type="text"
                      className="input"
                      placeholder={t("hooks.commandPlaceholder")}
                      value={newCommand}
                      onChange={(e) => setNewCommand(e.target.value)}
                    />
                    <span className="hooks-field-help">{t("hooks.commandHelp")}</span>
                  </label>
                  <label className="hooks-field hooks-field-timeout" htmlFor={timeoutId}>
                    <span className="hooks-field-label">{t("hooks.timeoutSecLabel")}</span>
                    <input
                      id={timeoutId}
                      type="number"
                      className="input"
                      min={1}
                      max={120}
                      value={newTimeoutSec}
                      onChange={(e) => setNewTimeoutSec(e.target.value)}
                    />
                  </label>
                </div>
                <div className="hooks-event-preview">{t(`hooks.eventHints.${newEvent}`)}</div>
                <label className="hooks-field" htmlFor={argsId}>
                  <span className="hooks-field-label">{t("hooks.argsLabel")}</span>
                  <textarea
                    id={argsId}
                    rows={3}
                    className="input hooks-args-input"
                    placeholder={t("hooks.argsPlaceholder")}
                    value={newArgs}
                    onChange={(e) => setNewArgs(e.target.value)}
                  />
                  <span className="hooks-field-help">{t("hooks.argsHelp")}</span>
                </label>
                <div className="hooks-form-actions">
                  <button
                    type="button"
                    className="btn sm"
                    disabled={saving}
                    onClick={() => setAddOpen(false)}
                  >
                    {t("hooks.cancel")}
                  </button>
                  <button type="submit" className="btn primary sm" disabled={saving || !newCommand.trim()}>
                    <IconPlus size={14} />
                    <span>{t("hooks.addRule")}</span>
                  </button>
                </div>
              </form>
            </div>
          )}

          {workspaceEffectiveCount > 0 && (
            <div className="hooks-filter-bar" role="group" aria-label={t("hooks.effectiveTitle")}>
              {(["all", "global", "workspace"] as const).map((filter) => (
                <button
                  key={filter}
                  type="button"
                  className={`hooks-filter-btn ${activeScopeFilter === filter ? "is-active" : ""}`}
                  aria-pressed={activeScopeFilter === filter}
                  onClick={() => setScopeFilter(filter)}
                >
                  {filter === "all"
                    ? t("hooks.filterAll")
                    : filter === "global"
                      ? t("hooks.filterGlobal")
                      : t("hooks.filterWorkspace")}
                </button>
              ))}
            </div>
          )}

          {loading && currentHooks.length === 0 ? (
            <div className="hooks-state-text">{t("hooks.loading")}</div>
          ) : currentHooks.length === 0 ? (
            <div className="hooks-state-box">
              <div className="hooks-hint-text">{t("hooks.emptyEffective")}</div>
              {!addOpen && (
                <button type="button" className="btn sm" onClick={() => setAddOpen(true)}>
                  <IconPlus size={14} />
                  <span>{t("hooks.addButton")}</span>
                </button>
              )}
            </div>
          ) : filteredEffectiveHooks.length === 0 ? (
            <div className="hooks-hint-text">{t("hooks.emptyFiltered")}</div>
          ) : (
            <div className="hooks-item-list">
              {filteredEffectiveHooks.map((hook) => {
                const detailKey = `eff:${hook.scope}:${hook.id}`;
                const detailId = `${fieldIdPrefix}-${hook.scope}-${hook.id}-detail`;
                const isExpanded = Boolean(expandedDetails[detailKey]);
                const latest = latestExecutionFor(hook);
                const isGlobal = hook.scope === "global";
                const isBlocking = hook.event === "dispatch.before";
                const cmdSummary = describeHookCommand(hook.command, hook.args, t);

                return (
                  <article
                    key={`${hook.scope}:${hook.id}`}
                    className={`hooks-item ${hook.enabled ? "" : "is-disabled"} ${isBlocking ? "is-blocking" : ""}`.trim()}
                    data-hook-id={hook.id}
                    data-scope={hook.scope}
                  >
                    <div className="hooks-item-top">
                      <div className="hooks-item-heading">
                        <span className={`hooks-event-icon ${isBlocking ? "is-blocking" : ""}`} aria-hidden="true">
                          {renderEventIcon(hook.event)}
                        </span>
                        <div className="hooks-item-title-block">
                          <div className="hooks-item-title-row">
                            <span className="hooks-item-title">{t(`hooks.events.${hook.event}`)}</span>
                            <span className={`status-pill ${hook.enabled ? "ok" : "muted"}`}>
                              {hook.enabled ? t("hooks.enabled") : t("hooks.disabled")}
                            </span>
                          </div>
                          <p className="hooks-item-desc">{t(`hooks.eventHints.${hook.event}`)}</p>
                          <span className="hooks-command-summary" title={cmdSummary}>
                            {cmdSummary}
                          </span>
                        </div>
                      </div>

                      <div className="hooks-item-controls">
                        {isGlobal ? (
                          <>
                            <button
                              type="button"
                              role="switch"
                              aria-checked={hook.enabled}
                              aria-label={hook.enabled ? t("hooks.disableAria") : t("hooks.enableAria")}
                              className={`switch-btn ${hook.enabled ? "on" : ""}`}
                              disabled={saving}
                              onClick={() => void persistGlobal(() => api.setGlobalHookEnabled(hook, !hook.enabled))}
                            >
                              <span className="switch-knob" />
                            </button>
                            <button
                              type="button"
                              className="btn sm hooks-delete-btn"
                              disabled={saving}
                              title={t("hooks.delete")}
                              aria-label={t("hooks.delete")}
                              onClick={() => void persistGlobal(() => api.deleteGlobalHook(hook))}
                            >
                              <IconTrash size={14} />
                            </button>
                          </>
                        ) : (
                          <span className="hooks-readonly-tag">{t("hooks.readOnly")}</span>
                        )}
                      </div>
                    </div>

                    {latest && !latest.ok && latest.error && (
                      <p className="hooks-item-error">{latest.error}</p>
                    )}

                    <div className="hooks-item-footer">
                      <div className="hooks-meta-group">
                        <span className="pill-tag">
                          {isGlobal ? t("hooks.globalScope") : t("hooks.workspaceScope")}
                        </span>
                        <span className={`status-pill hooks-risk-${hook.riskLevel}`}>
                          {riskLabel(hook.riskLevel)}
                        </span>
                        {latest ? (
                          <span
                            className={`hooks-result-pill ${latest.ok ? "is-ok" : "is-error"}`}
                            title={formatDateTime(latest.at, locale)}
                          >
                            {latest.ok ? <IconCheckCircle size={13} /> : <IconXCircle size={13} />}
                            <span>
                              {t("hooks.lastResult", {
                                result: latest.ok ? t("hooks.ok") : t("hooks.failed"),
                                time: formatRelativeTime(latest.at, locale),
                              })}
                            </span>
                          </span>
                        ) : (
                          <span className="hooks-result-pill is-idle">{t("hooks.noResult")}</span>
                        )}
                        <span className="hooks-meta-dot" aria-hidden="true">·</span>
                        <span className="hooks-meta">{t("hooks.createdBy", { actor: hook.createdBy })}</span>
                        <span className="hooks-meta-dot" aria-hidden="true">·</span>
                        <span className="hooks-meta" title={formatDateTime(hook.updatedAt, locale)}>
                          {t("hooks.modifiedAt", { time: formatRelativeTime(hook.updatedAt, locale) })}
                        </span>
                      </div>

                      <button
                        type="button"
                        className="hooks-detail-toggle"
                        aria-expanded={isExpanded}
                        aria-controls={detailId}
                        onClick={() => toggleDetails(detailKey)}
                      >
                        <IconChevronRight
                          size={13}
                          className={`disclosure-chevron ${isExpanded ? "open" : ""}`}
                        />
                        <span>{isExpanded ? t("hooks.hideCommand") : t("hooks.showCommand")}</span>
                      </button>
                    </div>

                    {isExpanded && (
                      <CommandDetailPanel
                        id={detailId}
                        command={hook.command}
                        args={hook.args}
                        timeoutMs={hook.timeoutMs ?? 30_000}
                        workspaceRoot={hook.workspaceRoot}
                        exitCode={latest?.exitCode}
                        error={latest && !latest.ok ? latest.error : undefined}
                        copied={copiedKey === detailKey}
                        onCopy={(text) => void handleCopyCommand(detailKey, text)}
                        locale={locale}
                        t={t}
                      />
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Workspace hooks (trust management & read-only project preview) */}
      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">{t("hooks.workspaceTitle")}</span>
              {workspaces.length > 0 && (
                <span className={`status-pill ${workspaceTrusted ? "ok" : "muted"}`}>
                  {workspaceTrusted ? t("hooks.trustedStatus") : t("hooks.untrustedStatus")}
                </span>
              )}
            </div>
            <p className="settings-card-desc">{t("hooks.workspaceDesc")}</p>
          </div>
        </div>

        <div className="hooks-card-body">
          <div className="hooks-trusted-section" data-testid="hooks-trusted-section">
            <div className="hooks-trusted-head">
              <span className="hooks-trusted-title">{t("hooks.trustedListTitle")}</span>
              <span className="hooks-count-badge">{trustedWorkspaces.length.toLocaleString(locale)}</span>
            </div>
            {trustedWorkspaces.length === 0 ? (
              <p className="hooks-hint-text">{t("hooks.trustedListEmpty")}</p>
            ) : (
              <ul className="hooks-trusted-list">
                {trustedWorkspaces.map((ws) => (
                  <li key={ws} className="hooks-trusted-item" data-workspace-root={ws}>
                    <code className="hooks-trusted-path" title={ws}>{ws}</code>
                    <button
                      type="button"
                      className="btn sm hooks-trusted-untrust-btn"
                      disabled={trustSaving}
                      aria-label={`${t("hooks.untrust")}: ${ws}`}
                      onClick={() => void setWorkspaceTrust(ws, false)}
                    >
                      {t("hooks.untrust")}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <p className="hooks-footnote">{t("hooks.trustedPersistenceHint")}</p>
          </div>

          {workspaces.length === 0 ? (
            <div className="hooks-state-text">{t("hooks.noWorkspaces")}</div>
          ) : (
            <>
              <div className="hooks-workspace-bar">
                <div className="hooks-workspace-select">
                  <InspectorCompactSelect
                    ariaLabel={t("hooks.workspaceTitle")}
                    value={selectedWs}
                    options={workspaces.map(({ root, trusted }) => ({
                      value: root,
                      label: root,
                      badge: trusted
                        ? t("hooks.trustedStatus")
                        : t("hooks.untrustedStatus"),
                    }))}
                    onChange={selectWorkspace}
                  />
                </div>
                {!workspaceTrusted ? (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={trustSaving || !selectedWs}
                    onClick={() => void setWorkspaceTrust(selectedWs, true)}
                  >
                    {t("hooks.trust")}
                  </button>
                ) : (
                  <span className="hooks-readonly-tag">{t("hooks.manageInTrustedList")}</span>
                )}
              </div>
              {!workspaceTrusted ? (
                <div className="hooks-hint-text">{t("hooks.untrustedHint")}</div>
              ) : !workspaceLoaded ? null : workspaceRules.length === 0 ? (
                <div className="hooks-hint-text">{t("hooks.emptyWorkspace")}</div>
              ) : (
                <div className="hooks-item-list">
                  {workspaceRules.map((rule, idx) => {
                    const detailKey = `ws:${selectedWs}:${idx}`;
                    const detailId = `${fieldIdPrefix}-ws-${idx}-detail`;
                    const isExpanded = Boolean(expandedDetails[detailKey]);
                    const isBlocking = rule.event === "dispatch.before";
                    const cmdSummary = describeHookCommand(rule.command, rule.args, t);
                    return (
                      <article key={`${rule.event}-${idx}`} className={`hooks-item ${isBlocking ? "is-blocking" : ""}`.trim()}>
                        <div className="hooks-item-top">
                          <div className="hooks-item-heading">
                            <span className={`hooks-event-icon ${isBlocking ? "is-blocking" : ""}`} aria-hidden="true">
                              {renderEventIcon(rule.event)}
                            </span>
                            <div className="hooks-item-title-block">
                              <div className="hooks-item-title-row">
                                <span className="hooks-item-title">{t(`hooks.events.${rule.event}`)}</span>
                                <span className="pill-tag">{t("hooks.workspaceScope")}</span>
                              </div>
                              <p className="hooks-item-desc">{t(`hooks.eventHints.${rule.event}`)}</p>
                              <span className="hooks-command-summary" title={cmdSummary}>
                                {cmdSummary}
                              </span>
                            </div>
                          </div>
                          <span className="hooks-readonly-tag">{t("hooks.readOnly")}</span>
                        </div>
                        <div className="hooks-item-footer">
                          <div className="hooks-meta-group">
                            {rule.riskLevel && (
                              <span className={`status-pill hooks-risk-${rule.riskLevel}`}>
                                {riskLabel(rule.riskLevel)}
                              </span>
                            )}
                            <span className="hooks-meta">
                              {t("hooks.timeoutLabel", { seconds: formatTimeoutSeconds(rule.timeoutMs ?? 30_000, locale) })}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="hooks-detail-toggle"
                            aria-expanded={isExpanded}
                            aria-controls={detailId}
                            onClick={() => toggleDetails(detailKey)}
                          >
                            <IconChevronRight
                              size={13}
                              className={`disclosure-chevron ${isExpanded ? "open" : ""}`}
                            />
                            <span>{isExpanded ? t("hooks.hideCommand") : t("hooks.showCommand")}</span>
                          </button>
                        </div>
                        {isExpanded && (
                          <CommandDetailPanel
                            id={detailId}
                            command={rule.command}
                            args={rule.args}
                            timeoutMs={rule.timeoutMs ?? 30_000}
                            workspaceRoot={selectedWs}
                            copied={copiedKey === detailKey}
                            onCopy={(text) => void handleCopyCommand(detailKey, text)}
                            locale={locale}
                            t={t}
                          />
                        )}
                      </article>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Audit history (collapsed by default) */}
      <div className="settings-card">
        <div className="hooks-accordion-head">
          <button
            type="button"
            className="hooks-accordion-trigger"
            aria-expanded={auditOpen}
            aria-controls={auditPanelId}
            onClick={() => setAuditOpen((prev) => !prev)}
          >
            <IconChevronRight
              size={14}
              className={`disclosure-chevron hooks-accordion-chevron ${auditOpen ? "open" : ""}`}
            />
            <div className="hooks-accordion-meta">
              <div className="settings-card-title-row">
                <span className="settings-card-title">{t("hooks.auditTitle")}</span>
                <span className="hooks-count-badge">{audit.length}</span>
              </div>
              <p className="settings-card-desc">{t("hooks.auditDesc")}</p>
            </div>
          </button>
        </div>

        {auditOpen && (
          <div id={auditPanelId} className="hooks-card-body">
            {restoreEntry?.before && (
              <DecisionPrompt
                label={t("hooks.restore")}
                heading={t("hooks.restore")}
                summary={t("hooks.restoreDetail")}
                confirmLabel={t("hooks.restore")}
                rejectLabel={t("hooks.cancel")}
                onConfirm={async () => {
                  await api.restoreHook(restoreEntry.id);
                  setRestoreEntry(undefined);
                  await loadHooks();
                }}
                onReject={async () => setRestoreEntry(undefined)}
              >
                <HookOfferDetails offer={{ payload: {
                  action: "restore", scope: restoreEntry.scope, workspaceRoot: restoreEntry.workspaceRoot,
                  rule: restoreEntry.before, riskLevel: restoreEntry.before.riskLevel,
                } }} />
              </DecisionPrompt>
            )}
            {audit.length === 0 ? (
              <div className="hooks-hint-text">{t("hooks.emptyAudit")}</div>
            ) : (
              <div className="hooks-list">
                {audit.slice(0, 50).map((entry) => {
                  const snapshot = entry.after ?? entry.before;
                  const detailKey = `audit:${entry.id}`;
                  const detailId = `${fieldIdPrefix}-audit-${entry.id}-detail`;
                  const hasDetails = Boolean(snapshot?.command || entry.workspaceRoot);
                  const isExpanded = Boolean(expandedDetails[detailKey]);

                  return (
                    <div key={entry.id} className="hooks-row">
                      <div className="hooks-row-header">
                        <div className="hooks-row-line">
                          <span className="pill-tag">{auditActionLabel(entry.action)}</span>
                          <span className="pill-tag">
                            {entry.scope === "workspace" ? t("hooks.workspaceScope") : t("hooks.globalScope")}
                          </span>
                          {snapshot?.event && (
                            <span className="pill-tag hooks-event-pill">{t(`hooks.events.${snapshot.event}`)}</span>
                          )}
                          <span className="hooks-meta">{t("hooks.auditActor", { actor: entry.actor })}</span>
                        </div>
                        <div className="hooks-row-actions">
                          <span className="hooks-log-time" title={formatDateTime(entry.at, locale)}>
                            {formatTime(entry.at, locale)}
                          </span>
                          {hasDetails && (
                            <button
                              type="button"
                              className="hooks-detail-toggle"
                              aria-expanded={isExpanded}
                              aria-controls={detailId}
                              onClick={() => toggleDetails(detailKey)}
                            >
                              <IconChevronRight
                                size={13}
                                className={`disclosure-chevron ${isExpanded ? "open" : ""}`}
                              />
                              <span>{isExpanded ? t("hooks.hideDetails") : t("hooks.showDetails")}</span>
                            </button>
                          )}
                          {entry.before && (
                            <button
                              type="button"
                              className="btn sm"
                              onClick={() => {
                                setAuditOpen(true);
                                setRestoreEntry(entry);
                              }}
                            >
                              {t("hooks.restore")}
                            </button>
                          )}
                        </div>
                      </div>
                      {isExpanded && hasDetails && (
                        <CommandDetailPanel
                          id={detailId}
                          command={snapshot?.command ?? ""}
                          args={snapshot?.args}
                          timeoutMs={snapshot?.timeoutMs}
                          workspaceRoot={entry.workspaceRoot}
                          copied={copiedKey === detailKey}
                          onCopy={(text) => void handleCopyCommand(detailKey, text)}
                          locale={locale}
                          t={t}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Execution log (collapsed by default) */}
      <div className="settings-card">
        <div className="hooks-accordion-head">
          <button
            type="button"
            className="hooks-accordion-trigger"
            aria-expanded={logOpen}
            aria-controls={logPanelId}
            onClick={() => setLogOpen((prev) => !prev)}
          >
            <IconChevronRight
              size={14}
              className={`disclosure-chevron hooks-accordion-chevron ${logOpen ? "open" : ""}`}
            />
            <div className="hooks-accordion-meta">
              <div className="settings-card-title-row">
                <span className="settings-card-title">{t("hooks.logTitle")}</span>
                <span className="hooks-count-badge">{logs.length}</span>
                {failedLogCount > 0 && (
                  <span className="status-pill error">
                    {t("hooks.failedCount", { count: failedLogCount })}
                  </span>
                )}
              </div>
              <p className="settings-card-desc">{t("hooks.logDesc")}</p>
            </div>
          </button>
          <div className="settings-card-actions">
            <button
              type="button"
              className="btn sm"
              title={t("hooks.refreshLog")}
              aria-label={t("hooks.refreshLog")}
              onClick={() => void loadHooks()}
            >
              <IconRefresh size={14} />
            </button>
          </div>
        </div>

        {logOpen && (
          <div id={logPanelId} className="hooks-card-body">
            {logs.length === 0 ? (
              <div className="hooks-hint-text">{t("hooks.emptyLog")}</div>
            ) : (
              <div className="hooks-list">
                {logs.map((entry, idx) => {
                  const detailKey = `log:${entry.at}:${idx}`;
                  const detailId = `${fieldIdPrefix}-log-${idx}-detail`;
                  const isExpanded = Boolean(expandedDetails[detailKey]);
                  const cmdSummary = describeHookCommand(entry.command, entry.commandArgs, t);

                  return (
                    <div key={`${entry.at}-${idx}`} className="hooks-row">
                      <div className="hooks-row-header">
                        <div className="hooks-row-line">
                          <span className={`status-pill ${entry.ok ? "ok" : "error"}`}>
                            {entry.ok ? t("hooks.ok") : t("hooks.failed")}
                          </span>
                          <span className="pill-tag hooks-event-pill" title={entry.event}>
                            {t(`hooks.events.${entry.event}`)}
                          </span>
                          <span className="hooks-command-summary" title={cmdSummary}>{cmdSummary}</span>
                          {entry.error && <span className="hooks-log-error">{entry.error}</span>}
                        </div>
                        <div className="hooks-row-actions">
                          <span className="hooks-log-time" title={formatDateTime(entry.at, locale)}>
                            {formatTime(entry.at, locale)}
                          </span>
                          <button
                            type="button"
                            className="hooks-detail-toggle"
                            aria-expanded={isExpanded}
                            aria-controls={detailId}
                            onClick={() => toggleDetails(detailKey)}
                          >
                            <IconChevronRight
                              size={13}
                              className={`disclosure-chevron ${isExpanded ? "open" : ""}`}
                            />
                            <span>{isExpanded ? t("hooks.hideCommand") : t("hooks.showCommand")}</span>
                          </button>
                        </div>
                      </div>
                      {isExpanded && (
                        <CommandDetailPanel
                          id={detailId}
                          command={entry.command}
                          args={entry.commandArgs}
                          workspaceRoot={entry.workspaceRoot}
                          exitCode={entry.exitCode}
                          error={entry.error}
                          copied={copiedKey === detailKey}
                          onCopy={(text) => void handleCopyCommand(detailKey, text)}
                          locale={locale}
                          t={t}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
