import React, { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime, i18n, useLocale } from "../i18n/index.js";
import {
  getModelReasoningEffortOptions,
  getReasoningEffortMeta,
  getRuntimeCapabilities,
  INTERACTIVE_RUNTIME_TYPES,
  normalizeRuntimeApprovalPolicy,
  RUNTIME_SHORT_LABELS,
  GROUP_SCAFFOLD_FILES,
  supportsRuntimeApprovalPolicy,
  type ApprovalPolicy,
  type AutomationMode,
  type AutomationRecord,
  type AutomationRunRecord,
  type AutomationTriggerType,
  type BotConfig,
  type ChannelRecord,
  type ProjectRecord,
  type ReasoningEffort,
  type RuntimeHealthInfo,
  type RuntimeType,
  type SystemInfoResponse,
  type WorkItemRecord,
} from "@haoagent/shared";
import { isRemoteCli, remoteChoices, remoteRuntimePatch } from "../remote-cli.js";
import { api } from "../api.js";
import { confirmDialog } from "../app-dialog.js";
import { MemoryPanel } from "./MemoryPanel.js";
import { BotAvatar, GroupAvatar } from "./BotAvatar.js";
import { FileTypeIcon } from "./FileTypeIcon.js";
import {
  InspectorCompactSelect,
  InspectorSelectRow,
  type InspectorSelectOption,
} from "./InspectorSelect.js";
import {
  IconAlertCircle,
  IconBot,
  IconBrain,
  IconCheck,
  IconCheckCircle,
  IconChevronDown,
  IconChevronRight,
  IconClaude,
  IconClock,
  IconCodex,
  IconCopy,
  IconExternalLink,
  IconFile,
  IconFolder,
  IconGroup,
  IconPause,
  IconPlay,
  IconPulse,
  IconRefresh,
  IconSettings,
  IconShieldAsk,
  IconShieldSafe,
  IconShieldZap,
  IconSmile,
  IconTrash,
  RuntimeBrandIcon,
} from "../icons.js";

const RUNTIME_LABEL_KEYS = {
  acp: "subviews.runtimeLabels.acp",
  mock: "subviews.runtimeLabels.mock",
} as const;

const RUNTIME_SHORT_MAP: Record<string, string> = RUNTIME_SHORT_LABELS;

function runtimeLabel(type: string): string {
  if (type === "acp") return i18n.t("inspector:subviews.runtimeLabels.acp");
  if (type === "mock") return i18n.t("inspector:subviews.runtimeLabels.mock");
  return RUNTIME_SHORT_MAP[type] || type;
}

const APPROVAL_SHORT_KEYS = {
  "ask-all": "subviews.approvalShort.ask-all",
  "auto-safe": "subviews.approvalShort.auto-safe",
  "full-auto": "subviews.approvalShort.full-auto",
} as const satisfies Record<ApprovalPolicy, string>;

export function formatRelativeTime(iso?: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return i18n.t("inspector:subviews.relativeTime.justNow");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return i18n.t("inspector:subviews.relativeTime.minutes", { count: diffMin });
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return i18n.t("inspector:subviews.relativeTime.hours", { count: diffHour });
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return i18n.t("inspector:subviews.relativeTime.days", { count: diffDay });
  const diffMonth = Math.floor(diffDay / 30);
  return i18n.t("inspector:subviews.relativeTime.months", { count: diffMonth });
}

export function compactPathLabel(fullPath: string): string {
  if (!fullPath) return i18n.t("inspector:subviews.defaultWorkspace");
  const normalized = fullPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 2) return fullPath;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

function ToggleSwitch(props: {
  checked: boolean;
  disabled?: boolean;
  ariaLabel: string;
  onChange: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      aria-label={props.ariaLabel}
      disabled={props.disabled}
      className={`ins-switch ${props.checked ? "on" : ""}`}
      onClick={(e) => {
        e.stopPropagation();
        props.onChange();
      }}
    >
      <span className="ins-switch-thumb" />
    </button>
  );
}

/* ── 1. Action-First Work Items Section ──────────────────────────────── */

export function InspectorWorkItemsSection(props: {
  items: WorkItemRecord[];
  activeChannel: ChannelRecord | null;
  bots: BotConfig[];
  isGroup: boolean;
  filterBotId: string;
  onlyNeedsYou: boolean;
  showCreate: boolean;
  onCloseCreate: () => void;
  onReload: () => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation("inspector");
  const [title, setTitle] = useState("");
  const [doneMeans, setDoneMeans] = useState("");
  const [answerDrafts, setAnswerDrafts] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState("");
  const [expandedItemId, setExpandedItemId] = useState<string | null>(null);
  const [showAllClosed, setShowAllClosed] = useState(false);
  const [groupClosedExpanded, setGroupClosedExpanded] = useState(false);

  const botMap = useMemo(() => new Map(props.bots.map((b) => [b.id, b])), [props.bots]);

  const filtered = useMemo(() => {
    return props.items.filter((item) => {
      if (props.filterBotId && item.ownerBotId !== props.filterBotId) return false;
      if (props.onlyNeedsYou && item.status !== "needs_you") return false;
      return true;
    });
  }, [props.items, props.filterBotId, props.onlyNeedsYou]);

  const activeItems = useMemo(() => {
    const rank = { needs_you: 0, in_progress: 1, waiting: 2 };
    return filtered
      .filter((i) => i.status === "needs_you" || i.status === "in_progress" || i.status === "waiting")
      .sort((a, b) => {
        const ra = rank[a.status as keyof typeof rank] ?? 9;
        const rb = rank[b.status as keyof typeof rank] ?? 9;
        if (ra !== rb) return ra - rb;
        return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
      });
  }, [filtered]);

  const closedItems = useMemo(() => {
    return filtered
      .filter((i) => i.status === "done" || i.status === "cancelled")
      .sort((a, b) => Date.parse(b.closedAt || b.updatedAt) - Date.parse(a.closedAt || a.updatedAt));
  }, [filtered]);

  // Stable descending index for closed items (like #12, #11...)
  const itemNumberMap = useMemo(() => {
    const asc = [...props.items].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    const map = new Map<string, number>();
    asc.forEach((item, idx) => map.set(item.id, idx + 1));
    return map;
  }, [props.items]);

  const handleCreate = async () => {
    if (!props.activeChannel || !title.trim()) return;
    setBusyId("__create__");
    try {
      await api.createItem({
        channelId: props.activeChannel.id,
        ownerBotId:
          props.filterBotId ||
          props.activeChannel.masterBotId ||
          props.activeChannel.memberBotIds[0] ||
          null,
        title: title.trim(),
        doneMeans: doneMeans.trim(),
        description: "",
        linkedUrls: [],
      });
      setTitle("");
      setDoneMeans("");
      props.onCloseCreate();
      await props.onReload();
      props.onToast(t("subviews.workItems.created"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("subviews.workItems.createFailed"));
    } finally {
      setBusyId("");
    }
  };

  const handleAnswer = async (itemId: string, answer: string, questionId?: string) => {
    if (!answer.trim()) return;
    setBusyId(itemId);
    try {
      await api.answerItem(itemId, answer.trim(), questionId);
      setAnswerDrafts((prev) => ({ ...prev, [itemId]: "" }));
      await props.onReload();
      props.onToast(t("subviews.workItems.replied"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("subviews.workItems.replyFailed"));
    } finally {
      setBusyId("");
    }
  };

  const handleClose = async (itemId: string, status: "done" | "cancelled") => {
    setBusyId(itemId);
    try {
      await api.closeItem(
        itemId,
        status,
        status === "done" ? t("subviews.workItems.manualDone") : t("subviews.workItems.manualCancel")
      );
      await props.onReload();
      props.onToast(status === "done" ? t("subviews.workItems.markedDone") : t("subviews.workItems.cancelled"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("subviews.workItems.opFailed"));
    } finally {
      setBusyId("");
    }
  };

  const visibleClosed = showAllClosed ? closedItems : closedItems.slice(0, 5);
  const hiddenClosedCount = Math.max(0, closedItems.length - visibleClosed.length);

  return (
    <div className="ins-items-wrap">
      {props.showCreate && (
        <div className="ins-inline-form">
          <input
            className="ins-inline-input"
            autoFocus
            placeholder={t("subviews.workItems.titlePlaceholder")}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && title.trim()) void handleCreate();
              if (e.key === "Escape") props.onCloseCreate();
            }}
          />
          <input
            className="ins-inline-input sub"
            placeholder={t("subviews.workItems.doneMeansPlaceholder")}
            value={doneMeans}
            onChange={(e) => setDoneMeans(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && title.trim()) void handleCreate();
              if (e.key === "Escape") props.onCloseCreate();
            }}
          />
          <div className="ins-inline-form-actions">
            <button type="button" className="ins-ghost-btn" onClick={props.onCloseCreate}>
              {t("subviews.workItems.cancel")}
            </button>
            <button
              type="button"
              className="ins-dark-btn sm"
              disabled={!title.trim() || busyId === "__create__"}
              onClick={() => void handleCreate()}
            >
              {t("subviews.workItems.create")}
            </button>
          </div>
        </div>
      )}

      {/* Active / Needs You */}
      {activeItems.length === 0 ? (
        <div className="ins-quiet-note">
          {props.onlyNeedsYou ? t("subviews.workItems.emptyNeedsYou") : t("subviews.workItems.emptyAll")}
        </div>
      ) : (
        <div className="ins-item-list">
          {activeItems.map((item) => {
            const unanswered = item.questions.filter((q) => !q.answer);
            const isNeedsYou = item.status === "needs_you";
            const isWaiting = item.status === "waiting";
            const isExpanded = expandedItemId === item.id || isNeedsYou;
            const owner = item.ownerBotId ? botMap.get(item.ownerBotId) : null;
            const num = itemNumberMap.get(item.id);
            return (
              <div
                key={item.id}
                className={`ins-item-block ${isNeedsYou ? "needs-you" : ""}`}
              >
                <div
                  className="ins-item-row"
                  onClick={() =>
                    setExpandedItemId((cur) => (cur === item.id ? null : item.id))
                  }
                >
                  <span className={`ins-item-status-icon ${item.status}`}>
                    {isNeedsYou ? (
                      <IconAlertCircle size={14} />
                    ) : isWaiting ? (
                      <IconClock size={14} />
                    ) : (
                      <span className="ins-item-live-dot" />
                    )}
                  </span>
                  {num !== undefined && <span className="ins-item-num">#{num}</span>}
                  <span className="ins-item-title" title={item.title}>
                    {item.title}
                  </span>
                  {props.isGroup && owner && (
                    <span className="ins-item-owner" title={owner.name}>
                      <BotAvatar value={owner.avatar} size="xs" />
                    </span>
                  )}
                  <span className="ins-item-time">
                    {formatRelativeTime(item.updatedAt)}
                  </span>
                </div>

                {isExpanded && (
                  <div className="ins-item-detail">
                    {item.doneMeans && (
                      <div className="ins-item-meta-line">{t("subviews.workItems.doneMeansLine", { text: item.doneMeans })}</div>
                    )}
                    {isWaiting && item.waitingNote && (
                      <div className="ins-item-waiting-note">{t("subviews.workItems.waitingLine", { text: item.waitingNote })}</div>
                    )}
                    {unanswered.length > 0 && (
                      <div className="ins-item-decision">
                        {unanswered.map((q) => (
                          <div key={q.id} className="ins-item-q">
                            <div className="ins-item-q-prompt">{q.prompt}</div>
                            {q.options.length > 0 && (
                              <div className="ins-item-q-options">
                                {q.options.map((opt, idx) => (
                                  <button
                                    key={opt}
                                    type="button"
                                    className={`ins-q-opt ${
                                      idx === q.recommendedIndex ? "recommended" : ""
                                    }`}
                                    disabled={busyId === item.id}
                                    onClick={() => void handleAnswer(item.id, opt, q.id)}
                                  >
                                    {opt}
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                        <div className="ins-item-reply-row">
                          <input
                            className="ins-inline-input sm"
                            placeholder={t("subviews.workItems.replyPlaceholder")}
                            value={answerDrafts[item.id] ?? ""}
                            onChange={(e) =>
                              setAnswerDrafts((prev) => ({
                                ...prev,
                                [item.id]: e.target.value,
                              }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                void handleAnswer(item.id, answerDrafts[item.id] ?? "");
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="ins-dark-btn xs"
                            disabled={
                              busyId === item.id || !(answerDrafts[item.id] ?? "").trim()
                            }
                            onClick={() =>
                              void handleAnswer(item.id, answerDrafts[item.id] ?? "")
                            }
                          >
                            {t("subviews.workItems.reply")}
                          </button>
                        </div>
                      </div>
                    )}
                    <div className="ins-item-actions">
                      <button
                        type="button"
                        className="ins-subtle-action"
                        disabled={busyId === item.id}
                        onClick={() => void handleClose(item.id, "done")}
                      >
                        <IconCheck size={11} /> {t("subviews.workItems.markDone")}
                      </button>
                      <button
                        type="button"
                        className="ins-subtle-action muted"
                        disabled={busyId === item.id}
                        onClick={() => void handleClose(item.id, "cancelled")}
                      >
                        {t("subviews.workItems.cancel")}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Closed Items */}
      {!props.onlyNeedsYou && closedItems.length > 0 && (
        <div className="ins-closed-section">
          {props.isGroup ? (
            <>
              <button
                type="button"
                className="ins-drill-row compact"
                onClick={() => setGroupClosedExpanded((v) => !v)}
              >
                <span>
                  {t("subviews.workItems.closed")} <span className="ins-muted-count">{closedItems.length}</span>
                </span>
                {groupClosedExpanded ? (
                  <IconChevronDown size={13} />
                ) : (
                  <IconChevronRight size={13} />
                )}
              </button>
              {groupClosedExpanded && (
                <div className="ins-item-list closed">
                  {visibleClosed.map((item) => {
                    const num = itemNumberMap.get(item.id);
                    const owner = item.ownerBotId ? botMap.get(item.ownerBotId) : null;
                    return (
                      <div key={item.id} className="ins-item-row closed" title={item.title}>
                        <span className={`ins-item-status-icon ${item.status}`}>
                          <IconCheckCircle size={14} />
                        </span>
                        {num !== undefined && <span className="ins-item-num">#{num}</span>}
                        <span className="ins-item-title">{item.title}</span>
                        {owner && (
                          <span className="ins-item-owner" title={owner.name}>
                            <BotAvatar value={owner.avatar} size="xs" />
                          </span>
                        )}
                        <span className="ins-item-time">
                          {formatRelativeTime(item.closedAt || item.updatedAt)}
                        </span>
                      </div>
                    );
                  })}
                  {hiddenClosedCount > 0 && (
                    <button
                      type="button"
                      className="ins-show-more-btn"
                      onClick={() => setShowAllClosed(true)}
                    >
                      {t("subviews.workItems.showMore", { count: hiddenClosedCount })}
                    </button>
                  )}
                </div>
              )}
            </>
          ) : (
            <>
              <div className="ins-section-label">{t("subviews.workItems.closed")}</div>
              <div className="ins-item-list closed">
                {visibleClosed.map((item) => {
                  const num = itemNumberMap.get(item.id);
                  return (
                    <div key={item.id} className="ins-item-row closed" title={item.title}>
                      <span className={`ins-item-status-icon ${item.status}`}>
                        <IconCheckCircle size={14} />
                      </span>
                      {num !== undefined && <span className="ins-item-num">#{num}</span>}
                      <span className="ins-item-title">{item.title}</span>
                      <span className="ins-item-time">
                        {formatRelativeTime(item.closedAt || item.updatedAt)}
                      </span>
                    </div>
                  );
                })}
                {hiddenClosedCount > 0 && (
                  <button
                    type="button"
                    className="ins-show-more-btn"
                    onClick={() => setShowAllClosed(true)}
                  >
                    {t("subviews.workItems.showMore", { count: hiddenClosedCount })}
                  </button>
                )}
                {showAllClosed && closedItems.length > 5 && (
                  <button
                    type="button"
                    className="ins-show-more-btn"
                    onClick={() => setShowAllClosed(false)}
                  >
                    {t("subviews.workItems.collapse")}
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/* ── 2. Memory Drill-Down Subview (← 长期记忆，默认全局个人记忆) ─────── */

export function InspectorMemorySubview(props: {
  bot: BotConfig | null;
  bots?: BotConfig[];
  onSelectBot?: (botId: string) => void;
  channelId?: string | null;
  dismissedHints?: readonly string[];
  onDismissHint?: (hintId: string) => void;
  onFeatureExplored?: () => void;
  onReload: () => Promise<void>;
  onToast: (msg: string) => void;
}) {
  return (
    <div className="ins-subview-body mem-subview-wrap">
      <MemoryPanel
        bot={props.bot}
        bots={props.bots}
        onSelectBot={props.onSelectBot}
        channelId={props.channelId}
        dismissedHints={props.dismissedHints}
        onDismissHint={props.onDismissHint}
        onFeatureExplored={props.onFeatureExplored}
        onChanged={() => void props.onReload()}
        onToast={props.onToast}
      />
    </div>
  );
}

/* ── 3. Automations Drill-Down Subview (← Name / 自动化) ─────────────── */

const AUTO_RUNTIME_LABELS: Record<string, string> = RUNTIME_SHORT_LABELS;

const AUTO_INTERACTIVE_RUNTIMES: readonly RuntimeType[] = INTERACTIVE_RUNTIME_TYPES;

export function InspectorAutomationsSubview(props: {
  automations: AutomationRecord[];
  activeChannel: ChannelRecord | null;
  bots: BotConfig[];
  runtimes: RuntimeHealthInfo[];
  defaultBotId: string;
  onOpenChannel?: (channelId: string) => void;
  onReload: () => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation("inspector");
  const locale = useLocale();
  const enabledBots = useMemo(
    () => props.bots.filter((b) => b.enabled),
    [props.bots]
  );
  const botMap = useMemo(() => new Map(props.bots.map((b) => [b.id, b])), [props.bots]);

  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState("");
  const [selectedBotId, setSelectedBotId] = useState(props.defaultBotId || enabledBots[0]?.id || "");
  const [selectedRuntime, setSelectedRuntime] = useState<string>("");
  const [selectedModel, setSelectedModel] = useState<string>("");
  const [selectedEffort, setSelectedEffort] = useState<string>("");
  const [triggerType, setTriggerType] = useState<AutomationTriggerType>("interval");
  const [intervalMin, setIntervalMin] = useState("60");
  const [cronExpr, setCronExpr] = useState("0 9 * * 1-5");
  const [runAt, setRunAt] = useState("");
  const [mode, setMode] = useState<AutomationMode>("look_around");
  const [prompt, setPrompt] = useState("");
  const [busyId, setBusyId] = useState("");
  const [expandedRunsId, setExpandedRunsId] = useState<string | null>(null);
  const [runsByAutoId, setRunsByAutoId] = useState<Record<string, AutomationRunRecord[]>>({});

  useEffect(() => {
    if (!selectedBotId && (props.defaultBotId || enabledBots[0]?.id)) {
      setSelectedBotId(props.defaultBotId || enabledBots[0]?.id || "");
    }
  }, [props.defaultBotId, enabledBots, selectedBotId]);

  const selectedBot = botMap.get(selectedBotId) ?? enabledBots[0] ?? props.bots[0];
  const effectiveRuntime = (selectedRuntime || selectedBot?.runtimeType || "claude-sdk") as RuntimeType;

  const availableModels = useMemo(() => {
    const rtInfo = props.runtimes.find((r) => r.type === effectiveRuntime);
    return rtInfo?.models ?? [];
  }, [props.runtimes, effectiveRuntime]);

  const availableEfforts = useMemo(() => {
    const modelOpt =
      availableModels.find((m) => m.id === selectedModel) ??
      availableModels.find((m) => m.isDefault);
    const opts = getModelReasoningEffortOptions(modelOpt, effectiveRuntime);
    return opts.map((opt, idx) => {
      const meta = getReasoningEffortMeta(opt.id, opt, { index: idx, total: opts.length });
      return { value: opt.id, label: meta.label, sublabel: meta.desc };
    });
  }, [availableModels, selectedModel, effectiveRuntime]);

  const describeSchedule = (a: AutomationRecord) => {
    if (a.triggerType === "once") {
      return t("subviews.automations.onceSchedule", { time: a.runAt ? formatDateTime(a.runAt, locale) : "-" });
    }
    if (a.triggerType === "interval") {
      return a.intervalSec >= 60
        ? t("subviews.automations.intervalMin", { count: Math.round(a.intervalSec / 60) })
        : t("subviews.automations.intervalSec", { count: a.intervalSec });
    }
    return t("subviews.automations.cronSchedule", { expr: a.cronExpr });
  };

  const describeBinding = (a: AutomationRecord) => {
    const bot = botMap.get(a.botId);
    const rt = a.runtimeType || bot?.runtimeType;
    const parts: string[] = [bot?.name || a.botId];
    if (rt) parts.push(AUTO_RUNTIME_LABELS[rt] || rt);
    if (a.model) parts.push(a.model);
    if (a.reasoningEffort) parts.push(a.reasoningEffort.toUpperCase());
    parts.push(t(a.sessionStrategy === "reuse_channel" ? "subviews.automations.reuseSession" : "subviews.automations.newSession"));
    return parts.join(" · ");
  };

  const loadRuns = async (automationId: string) => {
    try {
      const res = await api.listAutomationRuns(automationId);
      setRunsByAutoId((prev) => ({ ...prev, [automationId]: res.runs }));
    } catch {
      // ignore transient error
    }
  };

  const handleToggleRuns = async (automationId: string) => {
    if (expandedRunsId === automationId) {
      setExpandedRunsId(null);
      return;
    }
    setExpandedRunsId(automationId);
    await loadRuns(automationId);
  };

  const handleCreate = async () => {
    if (!name.trim() || !prompt.trim()) return;
    const targetBotId = selectedBotId || props.defaultBotId;
    const channelId = props.activeChannel?.id;
    if (!targetBotId) {
      props.onToast(t("subviews.automations.missingTarget"));
      return;
    }
    setBusyId("__create__");
    try {
      await api.createAutomation({
        name: name.trim(),
        botId: targetBotId,
        channelId,
        ...(selectedRuntime ? { runtimeType: selectedRuntime as RuntimeType } : {}),
        ...(selectedModel ? { model: selectedModel } : {}),
        ...(selectedEffort ? { reasoningEffort: selectedEffort as ReasoningEffort } : {}),
        sessionStrategy: "new_session",
        workspaceRoot: props.activeChannel?.workspaceRoot || selectedBot?.workspaceRoot || "",
        triggerType,
        runAt: triggerType === "once" ? runAt.trim() : "",
        intervalSec: triggerType === "interval" ? Math.max(60, Number(intervalMin) * 60) : 0,
        cronExpr: triggerType === "cron" ? cronExpr.trim() : "",
        eventFilter: {},
        prompt: prompt.trim(),
        mode,
        enabled: true,
      });
      setName("");
      setPrompt("");
      setSelectedModel("");
      setSelectedEffort("");
      setShowCreate(false);
      await props.onReload();
      props.onToast(t("subviews.automations.created"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("subviews.automations.createFailed"));
    } finally {
      setBusyId("");
    }
  };

  const handleToggle = async (auto: AutomationRecord) => {
    setBusyId(auto.id);
    try {
      await api.updateAutomation(auto.id, { enabled: !auto.enabled });
      await props.onReload();
      props.onToast(t(auto.enabled ? "subviews.automations.paused" : "subviews.automations.enabled"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("subviews.automations.opFailed"));
    } finally {
      setBusyId("");
    }
  };

  const handleTrigger = async (auto: AutomationRecord) => {
    setBusyId(auto.id);
    try {
      const res = await api.triggerAutomation(auto.id);
      await props.onReload();
      if (expandedRunsId === auto.id) {
        await loadRuns(auto.id);
      }
      props.onToast(
        res.run.status === "suppressed"
          ? t("subviews.automations.suppressed")
          : t("subviews.automations.triggered", { status: res.run.status })
      );
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("subviews.automations.triggerFailed"));
    } finally {
      setBusyId("");
    }
  };

  const handleDelete = async (auto: AutomationRecord) => {
    const ok = await confirmDialog(t("subviews.automations.deleteConfirm", { name: auto.name }), {
      title: t("subviews.automations.deleteTitle"),
      confirmLabel: t("subviews.automations.deleteAction"),
      danger: true,
    });
    if (!ok) return;
    setBusyId(auto.id);
    try {
      await api.deleteAutomation(auto.id);
      await props.onReload();
      props.onToast(t("subviews.automations.deleted"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("subviews.automations.deleteFailed"));
    } finally {
      setBusyId("");
    }
  };

  return (
    <div className="ins-subview-body">
      <div className="ins-subview-head">
        <span className="ins-section-label">
          {t("subviews.automations.heading")}
          <span className="ins-count">{props.automations.length}</span>
        </span>
        <button
          type="button"
          className="ins-text-action"
          onClick={() => setShowCreate((v) => !v)}
        >
          {showCreate ? t("subviews.automations.collapse") : t("subviews.automations.createBtn")}
        </button>
      </div>

      {showCreate && (
        <div className="ins-inline-form">
          <input
            className="ins-inline-input"
            placeholder={t("subviews.automations.namePlaceholder")}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <div className="ins-inline-row-2">
            <InspectorCompactSelect
              value={selectedBotId}
              popoverTitle={t("subviews.automations.botPopover")}
              options={(enabledBots.length > 0 ? enabledBots : props.bots).map((b) => ({
                value: b.id,
                label: b.name,
                sublabel: AUTO_RUNTIME_LABELS[b.runtimeType] || b.runtimeType,
              }))}
              onChange={(v) => {
                setSelectedBotId(v);
                setSelectedRuntime("");
                setSelectedModel("");
                setSelectedEffort("");
              }}
            />
            <InspectorCompactSelect
              value={selectedRuntime}
              popoverTitle={t("subviews.automations.runtimePopover")}
              options={[
                {
                  value: "",
                  label: t("subviews.automations.defaultRuntimeLabel", {
                    label: AUTO_RUNTIME_LABELS[selectedBot?.runtimeType ?? ""] || selectedBot?.runtimeType || "Bot",
                  }),
                  sublabel: t("subviews.automations.defaultRuntimeSublabel"),
                },
                ...AUTO_INTERACTIVE_RUNTIMES.map((rt) => ({
                  value: rt,
                  label: AUTO_RUNTIME_LABELS[rt] || rt,
                })),
              ]}
              onChange={(v) => {
                setSelectedRuntime(v);
                setSelectedModel("");
                setSelectedEffort("");
              }}
            />
          </div>
          <div className="ins-inline-row-2">
            <InspectorCompactSelect
              value={selectedModel}
              popoverTitle={t("subviews.automations.modelPopover")}
              options={[
                { value: "", label: t("subviews.automations.defaultModel"), sublabel: t("subviews.automations.defaultModelSublabel") },
                ...availableModels.map((m) => ({
                  value: m.id,
                  label: m.label || m.id,
                  sublabel: m.description,
                })),
              ]}
              onChange={(v) => {
                setSelectedModel(v);
                setSelectedEffort("");
              }}
            />
            <InspectorCompactSelect
              value={availableEfforts.length === 0 ? "" : selectedEffort}
              popoverTitle={t("subviews.automations.effortPopover")}
              options={
                availableEfforts.length === 0
                  ? [{ value: "", label: t("subviews.automations.unsupportedEffort"), sublabel: t("subviews.automations.unsupportedEffortSublabel") }]
                  : [
                      { value: "", label: t("subviews.automations.defaultEffort"), sublabel: t("subviews.automations.defaultEffortSublabel") },
                      ...availableEfforts,
                    ]
              }
              onChange={(v) => setSelectedEffort(availableEfforts.length === 0 ? "" : v)}
            />
          </div>
          <div className="ins-inline-row-2">
            <InspectorCompactSelect
              value={triggerType}
              popoverTitle={t("subviews.automations.triggerPopover")}
              options={[
                { value: "interval", label: t("subviews.automations.triggerInterval"), sublabel: t("subviews.automations.triggerIntervalSub") },
                { value: "cron", label: t("subviews.automations.triggerCron"), sublabel: t("subviews.automations.triggerCronSub") },
                { value: "once", label: t("subviews.automations.triggerOnce"), sublabel: t("subviews.automations.triggerOnceSub") },
              ]}
              onChange={(v) => setTriggerType(v as AutomationTriggerType)}
            />
            <InspectorCompactSelect
              value={mode}
              popoverTitle={t("subviews.automations.modePopover")}
              options={[
                { value: "look_around", label: t("subviews.automations.modeLookAround"), sublabel: t("subviews.automations.modeLookAroundSub") },
                { value: "standard", label: t("subviews.automations.modeStandard"), sublabel: t("subviews.automations.modeStandardSub") },
              ]}
              onChange={(v) => setMode(v as AutomationMode)}
            />
          </div>
          {triggerType === "interval" && (
            <input
              className="ins-inline-input sub"
              type="number"
              min={1}
              placeholder={t("subviews.automations.intervalPlaceholder")}
              value={intervalMin}
              onChange={(e) => setIntervalMin(e.target.value)}
            />
          )}
          {triggerType === "cron" && (
            <input
              className="ins-inline-input sub mono"
              placeholder={t("subviews.automations.cronPlaceholder")}
              value={cronExpr}
              onChange={(e) => setCronExpr(e.target.value)}
            />
          )}
          {triggerType === "once" && (
            <input
              className="ins-inline-input sub mono"
              placeholder={t("subviews.automations.oncePlaceholder")}
              value={runAt}
              onChange={(e) => setRunAt(e.target.value)}
            />
          )}
          <textarea
            className="ins-inline-textarea"
            rows={3}
            placeholder={t("subviews.automations.promptPlaceholder")}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
          <div className="ins-quiet-note">
            {t("subviews.automations.newSessionHint")}
          </div>
          <div className="ins-inline-form-actions">
            <button type="button" className="ins-ghost-btn" onClick={() => setShowCreate(false)}>
              {t("subviews.automations.cancel")}
            </button>
            <button
              type="button"
              className="ins-dark-btn sm"
              disabled={!name.trim() || !prompt.trim() || busyId === "__create__"}
              onClick={() => void handleCreate()}
            >
              {t("subviews.automations.create")}
            </button>
          </div>
        </div>
      )}

      {props.automations.length === 0 ? (
        <div className="ins-quiet-note">
          {t("subviews.automations.empty")}
        </div>
      ) : (
        <div className="ins-auto-list">
          {props.automations.map((auto) => {
            const runsOpen = expandedRunsId === auto.id;
            const runs = runsByAutoId[auto.id] ?? [];
            return (
              <div key={auto.id} className={`ins-auto-card ${auto.enabled ? "" : "paused"}`}>
                <div className="ins-auto-top">
                  <div className="ins-auto-title-wrap">
                    <span className="ins-auto-name">{auto.name}</span>
                    <span className="ins-mini-tag">
                      {t(auto.mode === "look_around" ? "subviews.automations.modeTagLookAround" : "subviews.automations.modeTagStandard")}
                    </span>
                  </div>
                  <ToggleSwitch
                    checked={auto.enabled}
                    disabled={busyId === auto.id}
                    ariaLabel={t("subviews.automations.toggleAria", { name: auto.name })}
                    onChange={() => void handleToggle(auto)}
                  />
                </div>
                <div className="ins-auto-meta">{describeBinding(auto)}</div>
                <div className="ins-auto-meta ins-auto-schedule">
                  <span>{describeSchedule(auto)}</span>
                  <span className="ins-auto-sep">·</span>
                  <span>{t("subviews.automations.runCount", { count: auto.runCount })}</span>
                </div>
                {auto.prompt && <div className="ins-auto-prompt">{auto.prompt}</div>}
                <div className="ins-auto-actions">
                  <button
                    type="button"
                    className="ins-subtle-action primary"
                    disabled={busyId === auto.id}
                    onClick={() => void handleTrigger(auto)}
                  >
                    <IconPlay size={12} /> {t("subviews.automations.runNow")}
                  </button>
                  <button
                    type="button"
                    className="ins-subtle-action"
                    disabled={busyId === auto.id}
                    onClick={() => void handleToggleRuns(auto.id)}
                  >
                    <IconClock size={12} /> {runsOpen ? t("subviews.automations.hideRuns") : t("subviews.automations.showRuns")}
                  </button>
                  <button
                    type="button"
                    className="ins-subtle-action muted"
                    disabled={busyId === auto.id}
                    onClick={() => void handleDelete(auto)}
                  >
                    <IconTrash size={12} /> {t("subviews.automations.delete")}
                  </button>
                </div>
                {runsOpen && (
                  <div className="ins-auto-runs">
                    {runs.length === 0 ? (
                      <div className="ins-quiet-note">{t("subviews.automations.noRuns")}</div>
                    ) : (
                      runs.slice(0, 5).map((run) => (
                        <div key={run.id} className="ins-auto-run-row">
                          <div className="ins-auto-run-meta">
                            <span className="ins-mini-tag">
                              {run.status === "completed"
                                ? t("subviews.automations.statusCompleted")
                                : run.status === "suppressed"
                                  ? t("subviews.automations.statusSuppressed")
                                  : run.status === "error"
                                    ? t("subviews.automations.statusError")
                                    : t("subviews.automations.statusRunning")}
                            </span>
                            <span>{formatDateTime(run.startedAt, locale)}</span>
                          </div>
                          {run.channelId && run.status !== "suppressed" && props.onOpenChannel && (
                            <button
                              type="button"
                              className="ins-text-action"
                              onClick={() => props.onOpenChannel?.(run.channelId!)}
                            >
                              {t("subviews.automations.openSession")}
                            </button>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ── 4. Bot In-Panel Settings Subview (← Bot / 设置) ────────────────── */

export function InspectorBotSettingsSubview(props: {
  bot: BotConfig;
  activeChannel: ChannelRecord | null;
  runtimes: RuntimeHealthInfo[];
  systemInfo: SystemInfoResponse | null;
  memoryCount: number;
  onRefresh: () => Promise<void>;
  onOpenMemory: () => void;
  onOpenFile: (relPath: string) => void;
  onOpenFullSettings: () => void;
  onResetSession: () => Promise<void>;
  onBotDeleted: (botId: string) => void;
  onBack: () => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation("inspector");
  const [editingWorkspace, setEditingWorkspace] = useState(false);
  const [workspaceDraft, setWorkspaceDraft] = useState(props.bot.workspaceRoot);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    setWorkspaceDraft(props.bot.workspaceRoot);
    setEditingWorkspace(false);
    setConfirmDelete(false);
  }, [props.bot.id, props.bot.workspaceRoot]);

  const effectiveWorkspace =
    props.bot.workspaceRoot ||
    props.systemInfo?.settings.defaultWorkspaceRoot ||
    (props.systemInfo?.botsDir
      ? `${props.systemInfo.botsDir}\\${props.bot.id}\\workspace`
      : t("subviews.defaultWorkspace"));

  const activeRuntime = props.activeChannel?.session?.runtimeType ?? props.bot.runtimeType;
  const remoteCli = isRemoteCli(props.activeChannel);
  const availableRemote = remoteChoices(props.runtimes);
  const activeRuntimeCaps = getRuntimeCapabilities(activeRuntime);
  const activePolicy = normalizeRuntimeApprovalPolicy(
    props.activeChannel?.session?.approvalPolicy ?? props.bot.approvalPolicy,
    activeRuntime,
    activeRuntimeCaps
  );

  const runtimeSelectOptions: InspectorSelectOption[] = [
    {
      value: "claude-sdk",
      label: t("subviews.botSettings.runtimeOptions.claude-sdk.label"),
      sublabel: t("subviews.botSettings.runtimeOptions.claude-sdk.sublabel"),
      icon: <RuntimeBrandIcon type="claude-sdk" size={14} />,
    },
    {
      value: "codex-app",
      label: t("subviews.botSettings.runtimeOptions.codex-app.label"),
      sublabel: t("subviews.botSettings.runtimeOptions.codex-app.sublabel"),
      icon: <RuntimeBrandIcon type="codex-app" size={14} />,
    },
    {
      value: "antigravity",
      label: t("subviews.botSettings.runtimeOptions.antigravity.label"),
      sublabel: t("subviews.botSettings.runtimeOptions.antigravity.sublabel"),
      icon: <RuntimeBrandIcon type="antigravity" size={14} />,
    },
    {
      value: "opencode",
      label: t("subviews.botSettings.runtimeOptions.opencode.label"),
      sublabel: t("subviews.botSettings.runtimeOptions.opencode.sublabel"),
      icon: <RuntimeBrandIcon type="opencode" size={14} />,
    },
    {
      value: "pi",
      label: t("subviews.botSettings.runtimeOptions.pi.label"),
      sublabel: t("subviews.botSettings.runtimeOptions.pi.sublabel"),
      icon: <RuntimeBrandIcon type="pi" size={14} />,
    },
    {
      value: "dsh",
      label: t("subviews.botSettings.runtimeOptions.dsh.label"),
      sublabel: t("subviews.botSettings.runtimeOptions.dsh.sublabel"),
      icon: <RuntimeBrandIcon type="dsh" size={14} />,
    },
    {
      value: "acp",
      label: t("subviews.botSettings.runtimeOptions.acp.label"),
      sublabel: t("subviews.botSettings.runtimeOptions.acp.sublabel"),
      icon: <RuntimeBrandIcon type="acp" size={14} />,
    },
  ];

  const policyUnavailableReason = (policy: ApprovalPolicy): string | undefined => {
    if (!supportsRuntimeApprovalPolicy(activeRuntime, policy, activeRuntimeCaps)) {
      if (policy === "ask-all") return t("subviews.botSettings.policyOptions.unsupportedAskAll");
      if (policy === "auto-safe") return t("subviews.botSettings.policyOptions.unsupportedAutoSafe");
      return t("subviews.botSettings.policyOptions.unsupportedFullAuto");
    }
    if (policy === "auto-safe" && !activeRuntimeCaps?.nativeAutoApproval) {
      return t("subviews.botSettings.policyOptions.unsupportedAutoSafe");
    }
    return undefined;
  };
  const policySelectOptions: InspectorSelectOption[] = (["ask-all", "auto-safe", "full-auto"] as const).map(
    (policy) => {
      const unavailableReason = policyUnavailableReason(policy);
      const icons = {
        "ask-all": IconShieldAsk,
        "auto-safe": IconShieldSafe,
        "full-auto": IconShieldZap,
      } as const;
      const Icon = icons[policy];
      return {
        value: policy,
        label: t(`subviews.botSettings.policyOptions.${policy}.label`),
        sublabel: unavailableReason ?? t(`subviews.botSettings.policyOptions.${policy}.sublabel`),
        icon: <Icon size={14} />,
        disabled: Boolean(unavailableReason),
      };
    }
  );

  const runtimeIcon = <RuntimeBrandIcon type={activeRuntime} size={14} />;

  const patchBot = async (
    patch: Parameters<typeof api.updateBot>[1],
    toastMsg: string
  ) => {
    setSaving(true);
    try {
      await api.updateBot(props.bot.id, patch);
      await props.onRefresh();
      props.onToast(toastMsg);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("subviews.botSettings.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleRuntimeChange = async (nextRuntime: RuntimeType) => {
    setSaving(true);
    try {
      if (remoteCli && props.activeChannel) {
        const choice = availableRemote.find(r => r.type === nextRuntime);
        if (!choice || nextRuntime === activeRuntime) return;
        await api.updateSessionConfig(props.activeChannel.id, remoteRuntimePatch(choice.type));
        await props.onRefresh();
        props.onToast(t("subviews.botSettings.remoteSwitched", { label: choice.label }));
        return;
      }
      await api.updateBot(props.bot.id, { runtimeType: nextRuntime });
      if (
        props.activeChannel?.type === "dm" &&
        (nextRuntime === "claude-sdk" ||
          nextRuntime === "codex-app" ||
          nextRuntime === "antigravity" ||
          nextRuntime === "opencode" ||
          nextRuntime === "pi" ||
          nextRuntime === "dsh")
      ) {
        await api.updateSessionConfig(props.activeChannel.id, {
          runtimeType: nextRuntime,
        });
      }
      await props.onRefresh();
      props.onToast(t("subviews.botSettings.runtimeSwitched", { label: runtimeLabel(nextRuntime) }));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("subviews.botSettings.runtimeSwitchFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleApprovalChange = async (nextPolicy: ApprovalPolicy) => {
    setSaving(true);
    try {
      if (!remoteCli) await api.updateBot(props.bot.id, { approvalPolicy: nextPolicy });
      if (props.activeChannel?.type === "dm") {
        await api.updateSessionPermissions(props.activeChannel.id, nextPolicy);
      }
      await props.onRefresh();
      props.onToast(t("subviews.botSettings.policyUpdated", { label: t(APPROVAL_SHORT_KEYS[nextPolicy]) }));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("subviews.botSettings.policyUpdateFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteBot = async () => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setSaving(true);
    try {
      const id = props.bot.id;
      await api.deleteBot(id);
      props.onBotDeleted(id);
      await props.onRefresh();
      props.onToast(t("subviews.botSettings.deleted", { name: props.bot.name }));
      props.onBack();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("subviews.botSettings.deleteFailed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="ins-settings-body">
      {/* Identity Header Card */}
      <div className="ins-settings-hero">
        <BotAvatar value={props.bot.avatar} size="md" />
        <div className="ins-settings-hero-meta">
          <div className="ins-settings-hero-name">{props.bot.name}</div>
          <div className="ins-settings-hero-sub mono">@{props.bot.id}</div>
        </div>
        <button
          type="button"
          className="ins-icon-btn sm"
          title={t("subviews.botSettings.editFullSettingsTitle")}
          onClick={props.onOpenFullSettings}
        >
          <IconExternalLink size={13} />
        </button>
      </div>

      {/* Group 1: Agent */}
      <div className="ins-settings-group">
        <div className="ins-section-label">{t("subviews.botSettings.sectionAgent")}</div>
        <div className="ins-group-box">
          <InspectorSelectRow
            icon={<IconBot size={14} />}
            label={t("subviews.botSettings.labelAgent")}
            value={activeRuntime}
            displayIcon={runtimeIcon}
            displayValue={runtimeLabel(activeRuntime)}
            options={remoteCli
              ? runtimeSelectOptions.filter(o => availableRemote.some(r => r.type === o.value))
              : runtimeSelectOptions}
            popoverTitle={remoteCli ? t("subviews.botSettings.popoverRemote") : t("subviews.botSettings.popoverLocal")}
            popoverWidth={248}
            disabled={saving || (remoteCli && !availableRemote.length)}
            onChange={(val) => void handleRuntimeChange(val as RuntimeType)}
          />

          <InspectorSelectRow
            icon={<IconShieldSafe size={14} />}
            label={t("subviews.botSettings.labelPermission")}
            value={activePolicy}
            displayValue={t(APPROVAL_SHORT_KEYS[activePolicy])}
            options={policySelectOptions}
            popoverTitle={t("subviews.botSettings.popoverPermission")}
            popoverWidth={256}
            disabled={saving}
            onChange={(val) => void handleApprovalChange(val as ApprovalPolicy)}
          />

          <button
            type="button"
            className="ins-group-row"
            onClick={() => setEditingWorkspace((v) => !v)}
          >
            <span className="ins-group-row-icon">
              <IconFolder size={14} />
            </span>
            <span className="ins-group-row-label">{t("subviews.botSettings.labelWorkspace")}</span>
            <span className="ins-row-value mono" title={effectiveWorkspace}>
              {compactPathLabel(effectiveWorkspace)}
            </span>
            <IconChevronRight size={13} className="ins-row-chevron" />
          </button>

          {editingWorkspace && (
            <div className="ins-group-inline-edit">
              <input
                className="ins-inline-input sm mono"
                placeholder={t("subviews.botSettings.workspacePlaceholder")}
                value={workspaceDraft}
                onChange={(e) => setWorkspaceDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    void patchBot({ workspaceRoot: workspaceDraft.trim() }, t("subviews.botSettings.workspaceUpdated"));
                    setEditingWorkspace(false);
                  }
                }}
              />
              <button
                type="button"
                className="ins-dark-btn xs"
                disabled={saving}
                onClick={() => {
                  void patchBot({ workspaceRoot: workspaceDraft.trim() }, t("subviews.botSettings.workspaceUpdated"));
                  setEditingWorkspace(false);
                }}
              >
                {t("subviews.botSettings.save")}
              </button>
            </div>
          )}

          <div className="ins-group-row static">
            <span className="ins-group-row-icon">
              <IconPulse size={14} />
            </span>
            <span className="ins-group-row-label">{t("subviews.botSettings.labelEnabled")}</span>
            <ToggleSwitch
              checked={props.bot.enabled}
              disabled={saving}
              ariaLabel={t("subviews.botSettings.toggleAria")}
              onChange={() =>
                void patchBot(
                  { enabled: !props.bot.enabled },
                  t(props.bot.enabled ? "subviews.botSettings.disabledToast" : "subviews.botSettings.enabledToast")
                )
              }
            />
          </div>
        </div>
      </div>

      {/* Group 2: Soul & Memory */}
      <div className="ins-settings-group">
        <div className="ins-section-label">{t("subviews.botSettings.sectionSoulMemory")}</div>
        <div className="ins-group-box">
          <button
            type="button"
            className="ins-group-row"
            onClick={() => props.onOpenFile("SOUL.md")}
          >
            <span className="ins-group-row-icon">
              <IconSmile size={14} />
            </span>
            <span className="ins-group-row-label">{t("subviews.botSettings.labelSoul")}</span>
            <span className="ins-row-value mono">SOUL.md</span>
            <IconChevronRight size={13} className="ins-row-chevron" />
          </button>

          <button
            type="button"
            className="ins-group-row"
            onClick={() => props.onOpenFile("AGENTS.md")}
          >
            <span className="ins-group-row-icon">
              <IconFile size={14} />
            </span>
            <span className="ins-group-row-label">{t("subviews.botSettings.labelRules")}</span>
            <span className="ins-row-value mono">AGENTS.md</span>
            <IconChevronRight size={13} className="ins-row-chevron" />
          </button>

          <button
            type="button"
            className="ins-group-row"
            onClick={props.onOpenMemory}
          >
            <span className="ins-group-row-icon">
              <IconBrain size={14} />
            </span>
            <span className="ins-group-row-label">{t("subviews.botSettings.labelMemory")}</span>
            <span className="ins-row-value">{t("subviews.botSettings.memoryCount", { count: props.memoryCount })}</span>
            <IconChevronRight size={13} className="ins-row-chevron" />
          </button>
        </div>
      </div>

      {/* Group 3: Actions */}
      <div className="ins-settings-group">
        <div className="ins-section-label">{t("subviews.botSettings.sectionMore")}</div>
        <div className="ins-group-box">
          <button
            type="button"
            className="ins-group-row"
            onClick={props.onOpenFullSettings}
          >
            <span className="ins-group-row-icon">
              <IconSettings size={14} />
            </span>
            <span className="ins-group-row-label">{t("subviews.botSettings.editInFullSettings")}</span>
            <IconChevronRight size={13} className="ins-row-chevron" />
          </button>

          {props.activeChannel && (
            <button
              type="button"
              className="ins-group-row"
              onClick={() => void props.onResetSession()}
            >
              <span className="ins-group-row-icon">
                <IconRefresh size={14} />
              </span>
              <span className="ins-group-row-label">{t("subviews.botSettings.resetSession")}</span>
            </button>
          )}

          <button
            type="button"
            className="ins-group-row danger"
            disabled={saving}
            onClick={() => void handleDeleteBot()}
          >
            <span className="ins-group-row-icon">
              <IconTrash size={14} />
            </span>
            <span className="ins-group-row-label">
              {t(confirmDelete ? "subviews.botSettings.confirmDeleteBot" : "subviews.botSettings.deleteBot")}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}

/* ── 5. Group In-Panel Settings Subview (← 群名 / 设置) ─────────────── */

export function InspectorGroupSettingsSubview(props: {
  channel: ChannelRecord;
  bots: BotConfig[];
  projects?: ProjectRecord[];
  systemInfo: SystemInfoResponse | null;
  onRefresh: () => Promise<void>;
  onOpenManageMembers: () => void;
  onOpenChannelFile: (relPath: string) => void;
  onResetSession: () => Promise<void>;
  onChannelDeleted: (channelId: string) => void;
  onBack: () => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation("inspector");
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(props.channel.name);
  const [editingWorkspace, setEditingWorkspace] = useState(false);
  const [workspaceDraft, setWorkspaceDraft] = useState(props.channel.workspaceRoot);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    setNameDraft(props.channel.name);
    setWorkspaceDraft(props.channel.workspaceRoot);
    setEditingName(false);
    setEditingWorkspace(false);
    setConfirmDelete(false);
  }, [props.channel.id, props.channel.name, props.channel.workspaceRoot]);

  const botMap = useMemo(() => new Map(props.bots.map((b) => [b.id, b])), [props.bots]);
  const memberBots = useMemo(
    () =>
      props.channel.memberBotIds
        .map((id) => botMap.get(id))
        .filter((b): b is BotConfig => Boolean(b)),
    [props.channel.memberBotIds, botMap]
  );

  const effectiveWorkspace =
    props.channel.workspaceRoot ||
    (props.systemInfo?.groupsDir
      ? `${props.systemInfo.groupsDir}\\${props.channel.id}\\workspace`
      : t("subviews.groupWorkspace"));

  const patchChannel = async (
    patch: Parameters<typeof api.updateChannel>[1],
    toastMsg: string
  ) => {
    setSaving(true);
    try {
      await api.updateChannel(props.channel.id, patch);
      await props.onRefresh();
      props.onToast(toastMsg);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("subviews.groupSettings.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteGroup = async () => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setSaving(true);
    try {
      const id = props.channel.id;
      await api.deleteChannel(id);
      props.onChannelDeleted(id);
      await props.onRefresh();
      props.onToast(t("subviews.groupSettings.deleted"));
      props.onBack();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("subviews.groupSettings.deleteFailed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="ins-settings-body">
      <div className="ins-settings-hero">
        <GroupAvatar
          members={props.channel.memberBotIds.map((id) => botMap.get(id) ?? { id, name: id })}
          size="md"
        />
        <div className="ins-settings-hero-meta">
          <div className="ins-settings-hero-name">{props.channel.name}</div>
          <div className="ins-settings-hero-sub">
            {t("subviews.groupSettings.subtitle", { count: props.channel.memberBotIds.length })}
          </div>
        </div>
      </div>

      {/* Group 1: Group Chat Config */}
      <div className="ins-settings-group">
        <div className="ins-section-label">{t("subviews.groupSettings.sectionConfig")}</div>
        <div className="ins-group-box">
          <button
            type="button"
            className="ins-group-row"
            onClick={() => setEditingName((v) => !v)}
          >
            <span className="ins-group-row-icon">
              <IconGroup size={14} />
            </span>
            <span className="ins-group-row-label">{t("subviews.groupSettings.labelName")}</span>
            <span className="ins-row-value">{props.channel.name}</span>
            <IconChevronRight size={13} className="ins-row-chevron" />
          </button>

          {editingName && (
            <div className="ins-group-inline-edit">
              <input
                className="ins-inline-input sm"
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && nameDraft.trim()) {
                    void patchChannel({ name: nameDraft.trim() }, t("subviews.groupSettings.nameUpdated"));
                    setEditingName(false);
                  }
                }}
              />
              <button
                type="button"
                className="ins-dark-btn xs"
                disabled={saving || !nameDraft.trim()}
                onClick={() => {
                  void patchChannel({ name: nameDraft.trim() }, t("subviews.groupSettings.nameUpdated"));
                  setEditingName(false);
                }}
              >
                {t("subviews.groupSettings.save")}
              </button>
            </div>
          )}

          <InspectorSelectRow
            icon={<IconBot size={14} />}
            label={t("subviews.groupSettings.labelMaster")}
            value={props.channel.masterBotId ?? ""}
            displayValue={
              memberBots.find((b) => b.id === props.channel.masterBotId)?.name || t("subviews.groupSettings.unassigned")
            }
            options={[
              {
                value: "",
                label: t("subviews.groupSettings.unassigned"),
                sublabel: t("subviews.groupSettings.unassignedSub"),
              },
              ...memberBots.map((b) => ({
                value: b.id,
                label: b.name,
                sublabel: `@${b.id}`,
                icon: <BotAvatar value={b.avatar} size="xs" />,
              })),
            ]}
            popoverTitle={t("subviews.groupSettings.popoverMaster")}
            popoverWidth={248}
            disabled={saving}
            onChange={(val) =>
              void patchChannel({ masterBotId: val || null }, t("subviews.groupSettings.masterUpdated"))
            }
          />

          <InspectorSelectRow
            icon={<IconFolder size={14} />}
            label={t("subviews.groupSettings.labelProject")}
            value={props.channel.projectId ?? ""}
            displayValue={
              props.projects?.find((p) => p.id === props.channel.projectId)?.name || t("subviews.groupSettings.unbound")
            }
            options={[
              {
                value: "",
                label: t("subviews.groupSettings.unboundOption"),
                sublabel: t("subviews.groupSettings.unboundSub"),
              },
              ...(props.projects ?? []).map((p) => ({
                value: p.id,
                label: p.name,
                sublabel: p.root,
              })),
            ]}
            popoverTitle={t("subviews.groupSettings.popoverProject")}
            popoverWidth={268}
            disabled={saving}
            onChange={(val) =>
              void patchChannel(
                { projectId: val || null },
                t(val ? "subviews.groupSettings.projectBound" : "subviews.groupSettings.projectUnbound")
              )
            }
          />

          <InspectorSelectRow
            icon={<IconGroup size={14} />}
            label={t("subviews.groupSettings.labelMaxHops")}
            value={String(props.channel.maxHops)}
            displayValue={t("subviews.groupSettings.hopsValue", { count: props.channel.maxHops })}
            options={[4, 6, 8, 12].map((hops) => ({
              value: String(hops),
              label: t("subviews.groupSettings.hopsValue", { count: hops }),
              sublabel: hops === 4 ? t("subviews.groupSettings.hopsSubDefault") : hops >= 8 ? t("subviews.groupSettings.hopsSubHigh") : t("subviews.groupSettings.hopsSubMedium"),
            }))}
            popoverTitle={t("subviews.groupSettings.popoverMaxHops")}
            popoverWidth={236}
            disabled={saving}
            onChange={(val) =>
              void patchChannel({ maxHops: Number(val) }, t("subviews.groupSettings.maxHopsUpdated", { count: val }))
            }
          />

          {!props.channel.projectId && (
            <>
              <button
                type="button"
                className="ins-group-row"
                onClick={() => setEditingWorkspace((v) => !v)}
              >
                <span className="ins-group-row-icon">
                  <IconFolder size={14} />
                </span>
                <span className="ins-group-row-label">{t("subviews.groupSettings.labelWorkspace")}</span>
                <span className="ins-row-value mono" title={effectiveWorkspace}>
                  {compactPathLabel(effectiveWorkspace)}
                </span>
                <IconChevronRight size={13} className="ins-row-chevron" />
              </button>

              {editingWorkspace && (
                <div className="ins-group-inline-edit">
                  <input
                    className="ins-inline-input sm mono"
                    placeholder={t("subviews.groupSettings.workspacePlaceholder")}
                    value={workspaceDraft}
                    onChange={(e) => setWorkspaceDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        void patchChannel(
                          { workspaceRoot: workspaceDraft.trim() },
                          t("subviews.groupSettings.workspaceUpdated")
                        );
                        setEditingWorkspace(false);
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="ins-dark-btn xs"
                    disabled={saving}
                    onClick={() => {
                      void patchChannel(
                        { workspaceRoot: workspaceDraft.trim() },
                        t("subviews.groupSettings.workspaceUpdated")
                      );
                      setEditingWorkspace(false);
                    }}
                  >
                    {t("subviews.groupSettings.save")}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Group 2: Members */}
      <div className="ins-settings-group">
        <div className="ins-section-label">{t("subviews.groupSettings.sectionMembers")}</div>
        <div className="ins-group-box">
          <button
            type="button"
            className="ins-group-row"
            onClick={props.onOpenManageMembers}
          >
            <span className="ins-group-row-icon">
              <IconGroup size={14} />
            </span>
            <span className="ins-group-row-label">{t("subviews.groupSettings.manageMembers")}</span>
            <span className="ins-row-value">{t("subviews.groupSettings.memberCount", { count: props.channel.memberBotIds.length })}</span>
            <IconChevronRight size={13} className="ins-row-chevron" />
          </button>
        </div>
      </div>

      {/* Group 3: Group History */}
      <div className="ins-settings-group">
        <div className="ins-section-label">{t("subviews.groupSettings.sectionFiles")}</div>
        <div className="ins-group-box">
          {GROUP_SCAFFOLD_FILES.map((file) => (
            <button
              key={file}
              type="button"
              className="ins-group-row"
              onClick={() => props.onOpenChannelFile(file)}
            >
              <span className="ins-group-row-icon">
                <FileTypeIcon name={file} size={14} />
              </span>
              <span className="ins-group-row-label mono">{file}</span>
              <IconChevronRight size={13} className="ins-row-chevron" />
            </button>
          ))}
        </div>
      </div>

      {/* Group 4: More */}
      <div className="ins-settings-group">
        <div className="ins-section-label">{t("subviews.groupSettings.sectionMore")}</div>
        <div className="ins-group-box">
          <button
            type="button"
            className="ins-group-row"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(effectiveWorkspace);
                props.onToast(t("subviews.groupSettings.workspaceCopied"));
              } catch {
                props.onToast(t("subviews.groupSettings.copyFailed"));
              }
            }}
          >
            <span className="ins-group-row-icon">
              <IconCopy size={14} />
            </span>
            <span className="ins-group-row-label">{t("subviews.groupSettings.copyWorkspacePath")}</span>
          </button>

          <button
            type="button"
            className="ins-group-row"
            onClick={() => void props.onResetSession()}
          >
            <span className="ins-group-row-icon">
              <IconRefresh size={14} />
            </span>
            <span className="ins-group-row-label">{t("subviews.groupSettings.resetSession")}</span>
          </button>

          <button
            type="button"
            className="ins-group-row danger"
            disabled={saving}
            onClick={() => void handleDeleteGroup()}
          >
            <span className="ins-group-row-icon">
              <IconTrash size={14} />
            </span>
            <span className="ins-group-row-label">
              {t(confirmDelete ? "subviews.groupSettings.confirmDeleteGroup" : "subviews.groupSettings.deleteGroup")}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
