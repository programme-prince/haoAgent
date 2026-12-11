import React, { useEffect, useMemo, useState } from "react";
import type {
  ApprovalPolicy,
  AutomationMode,
  AutomationRecord,
  AutomationRunRecord,
  AutomationTriggerType,
  BotConfig,
  ChannelRecord,
  GlobalMcpServerRecord,
  LocalSkillInfo,
  MemoryCategory,
  MemoryItem,
  ReasoningEffort,
  RuntimeHealthInfo,
  RuntimeType,
  SystemInfoResponse,
  WorkItemRecord,
} from "@haoagent/shared";
import { api } from "../api.js";
import { BotAvatar, GroupAvatar } from "./BotAvatar.js";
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
  IconClose,
  IconCodex,
  IconCopy,
  IconExternalLink,
  IconFile,
  IconFolder,
  IconGroup,
  IconPause,
  IconPlay,
  IconPlug,
  IconPlus,
  IconPulse,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconShieldAsk,
  IconShieldSafe,
  IconShieldZap,
  IconSmile,
  IconSparkles,
  IconTrash,
  IconWrench,
  IconZap,
  RuntimeBrandIcon,
} from "../icons.js";

const RUNTIME_LABELS: Record<string, string> = {
  "claude-sdk": "Claude Code",
  "codex-app": "Codex",
  antigravity: "Antigravity CLI",
  opencode: "OpenCode CLI",
  pi: "Pi",
  acp: "ACP 智能体",
  mock: "Mock 模拟器",
};

const APPROVAL_SHORT: Record<ApprovalPolicy, string> = {
  "ask-all": "请求批准",
  "auto-safe": "替我批准",
  "full-auto": "完全权限",
};

const MEMORY_CATEGORY_LABELS: Record<MemoryCategory, string> = {
  preference: "偏好",
  fact: "事实",
  decision: "决策",
  lesson: "教训",
};

export function formatRelativeTime(iso?: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}小时`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay}天`;
  const diffMonth = Math.floor(diffDay / 30);
  return `${diffMonth}月`;
}

export function compactPathLabel(fullPath: string): string {
  if (!fullPath) return "默认工作区";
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
      props.onToast("已创建工作事项");
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "创建失败");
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
      props.onToast("已提交回复，Bot 将继续推进");
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "回复失败");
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
        status === "done" ? "用户手动标记完成" : "用户取消"
      );
      await props.onReload();
      props.onToast(status === "done" ? "事项已标记完成" : "事项已取消");
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "操作失败");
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
            placeholder="新建事项标题…"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && title.trim()) void handleCreate();
              if (e.key === "Escape") props.onCloseCreate();
            }}
          />
          <input
            className="ins-inline-input sub"
            placeholder="验收标准（可选）"
            value={doneMeans}
            onChange={(e) => setDoneMeans(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && title.trim()) void handleCreate();
              if (e.key === "Escape") props.onCloseCreate();
            }}
          />
          <div className="ins-inline-form-actions">
            <button type="button" className="ins-ghost-btn" onClick={props.onCloseCreate}>
              取消
            </button>
            <button
              type="button"
              className="ins-dark-btn sm"
              disabled={!title.trim() || busyId === "__create__"}
              onClick={() => void handleCreate()}
            >
              创建
            </button>
          </div>
        </div>
      )}

      {/* Active / Needs You */}
      {activeItems.length === 0 ? (
        <div className="ins-quiet-note">
          {props.onlyNeedsYou ? "暂无需要你拍板的事项" : "暂无事项需要你"}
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
                      <div className="ins-item-meta-line">验收：{item.doneMeans}</div>
                    )}
                    {isWaiting && item.waitingNote && (
                      <div className="ins-item-waiting-note">等待：{item.waitingNote}</div>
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
                            placeholder="或输入自定义回复…"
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
                            回复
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
                        <IconCheck size={11} /> 标记完成
                      </button>
                      <button
                        type="button"
                        className="ins-subtle-action muted"
                        disabled={busyId === item.id}
                        onClick={() => void handleClose(item.id, "cancelled")}
                      >
                        取消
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
                  已关闭 <span className="ins-muted-count">{closedItems.length}</span>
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
                      再显示 {hiddenClosedCount} 项
                    </button>
                  )}
                </div>
              )}
            </>
          ) : (
            <>
              <div className="ins-section-label">已关闭</div>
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
                    再显示 {hiddenClosedCount} 项
                  </button>
                )}
                {showAllClosed && closedItems.length > 5 && (
                  <button
                    type="button"
                    className="ins-show-more-btn"
                    onClick={() => setShowAllClosed(false)}
                  >
                    收起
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

/* ── 2. Capabilities Tab (Bot Extensions: MCP + Skills) ─────────────── */

function cleanSkillSummary(desc?: string): string {
  const trimmed = (desc || "").trim();
  if (!trimmed || /^[>|][+-]?\d*$/.test(trimmed)) return "";
  return trimmed;
}

export function InspectorCapabilitiesTab(props: {
  bot: BotConfig;
  mcpServers: GlobalMcpServerRecord[];
  onRefresh: () => Promise<void>;
  onOpenSettings?: (tab: "runtimes" | "mcp" | "bots" | "storage", botId?: string) => void;
  onOpenSkills?: (skillName?: string) => void;
  onOpenFile?: (bot: BotConfig, relPath: string, pin?: boolean) => void;
  onToast: (msg: string) => void;
}) {
  const [skills, setSkills] = useState<LocalSkillInfo[]>([]);
  const [loadingSkills, setLoadingSkills] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [togglingMcpId, setTogglingMcpId] = useState("");
  const [skillQuery, setSkillQuery] = useState("");
  const [skillTypeFilter, setSkillTypeFilter] = useState<"all" | "bot" | "global" | "builtin">("all");
  const [showAllSkills, setShowAllSkills] = useState(false);

  const loadSkills = async () => {
    setLoadingSkills(true);
    try {
      const res = await api.listLocalSkills();
      setSkills(res.skills);
    } catch {
      setSkills([]);
    } finally {
      setLoadingSkills(false);
    }
  };

  useEffect(() => {
    void loadSkills();
  }, [props.bot.id]);

  const botSkills = useMemo(() => {
    const seen = new Set<string>();
    const list: LocalSkillInfo[] = [];
    // Prioritize bot's own skills first, then global/builtin
    const ordered = [
      ...skills.filter((s) => s.sourceType === "bot" && s.botId === props.bot.id),
      ...skills.filter((s) => s.sourceType !== "bot"),
    ];
    for (const s of ordered) {
      const key = s.name.trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      list.push(s);
    }
    return list;
  }, [skills, props.bot.id]);

  const skillCounts = useMemo(
    () => ({
      all: botSkills.length,
      bot: botSkills.filter((s) => s.sourceType === "bot" && s.botId === props.bot.id).length,
      global: botSkills.filter((s) => s.sourceType === "global").length,
      builtin: botSkills.filter((s) => s.sourceType === "builtin").length,
    }),
    [botSkills, props.bot.id]
  );

  const filteredSkills = useMemo(() => {
    const q = skillQuery.trim().toLowerCase();
    return botSkills.filter((s) => {
      if (skillTypeFilter === "bot" && !(s.sourceType === "bot" && s.botId === props.bot.id)) {
        return false;
      }
      if (skillTypeFilter !== "all" && skillTypeFilter !== "bot" && s.sourceType !== skillTypeFilter) {
        return false;
      }
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        cleanSkillSummary(s.description).toLowerCase().includes(q) ||
        s.source.toLowerCase().includes(q)
      );
    });
  }, [botSkills, skillQuery, skillTypeFilter, props.bot.id]);

  const visibleSkills = showAllSkills || skillQuery.trim() ? filteredSkills : filteredSkills.slice(0, 8);
  const hiddenSkillCount = Math.max(0, filteredSkills.length - visibleSkills.length);

  const enabledMcpCount =
    1 +
    props.mcpServers.filter((s) => s.enabled).length +
    props.bot.extraMcpServers.length;
  const totalMcpCount = 1 + props.mcpServers.length + props.bot.extraMcpServers.length;

  const hasExternalMcp =
    props.mcpServers.length > 0 || props.bot.extraMcpServers.length > 0;

  const toggleGlobalMcp = async (srv: GlobalMcpServerRecord) => {
    setTogglingMcpId(srv.id);
    try {
      await api.updateMcpServer(srv.id, { enabled: !srv.enabled });
      await props.onRefresh();
      props.onToast(srv.enabled ? `已停用 ${srv.name}` : `已启用 ${srv.name}`);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "切换失败");
    } finally {
      setTogglingMcpId("");
    }
  };

  const handleSyncSkills = async () => {
    setSyncing(true);
    try {
      const res = await api.syncBotSkills(props.bot.id);
      await loadSkills();
      props.onToast(
        `已同步技能（${res.report.sourceCount} 个来源，链接 ${res.report.linked} 处）`
      );
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "同步失败");
    } finally {
      setSyncing(false);
    }
  };

  const availableTypeFilters: Array<{ key: "all" | "bot" | "global" | "builtin"; label: string; count: number }> = [
    { key: "all", label: "全部", count: skillCounts.all },
    ...(skillCounts.bot > 0 ? [{ key: "bot" as const, label: "专属", count: skillCounts.bot }] : []),
    ...(skillCounts.global > 0 ? [{ key: "global" as const, label: "全局", count: skillCounts.global }] : []),
    ...(skillCounts.builtin > 0 ? [{ key: "builtin" as const, label: "内置", count: skillCounts.builtin }] : []),
  ];

  return (
    <div className="ins-cap-wrap ins-ext-wrap">
      {!hasExternalMcp ? (
        <div className="ins-cap-empty-hero ins-ext-card">
          <div className="ins-cap-badge-row" aria-hidden="true">
            <span className="ins-cap-app-badge">
              <IconPlug size={16} />
            </span>
            <span className="ins-cap-app-badge">
              <IconWrench size={16} />
            </span>
            <span className="ins-cap-app-badge dark">
              <IconSparkles size={16} />
            </span>
            <span className="ins-cap-app-badge">
              <IconZap size={16} />
            </span>
          </div>
          <p className="ins-cap-empty-desc">
            为 {props.bot.name} 挂载外部 MCP 工具，连接浏览器、文档库、GitHub 及更多本机服务
          </p>
          <button
            type="button"
            className="btn primary sm"
            onClick={() => props.onOpenSettings?.("mcp")}
          >
            <IconPlus size={13} /> 添加 MCP 服务
          </button>
          <div className="ins-cap-builtin-hint">已内置挂载：haoagent-hub</div>
        </div>
      ) : (
        <div className="ins-cap-section">
          <div className="ins-ext-head">
            <div className="ins-ext-head-title">
              <span className="ins-section-label">MCP 服务</span>
              <span className="ins-ext-count">
                {enabledMcpCount}/{totalMcpCount}
              </span>
            </div>
            <button
              type="button"
              className="ins-ext-action-btn"
              onClick={() => props.onOpenSettings?.("mcp")}
            >
              <IconPlus size={12} />
              <span>添加</span>
            </button>
          </div>

          <div className="ins-ext-card">
            <div className="ins-ext-mcp-row">
              <span className="ins-ext-icon-well is-accent">
                <IconPlug size={14} />
              </span>
              <div className="ins-ext-row-body">
                <span className="ins-ext-row-title mono">haoagent-hub</span>
                <span className="ins-ext-row-sub">内置协作与记忆中心</span>
              </div>
              <span className="ins-ext-badge is-accent">内置</span>
            </div>

            {props.mcpServers.map((srv) => (
              <div key={srv.id} className={`ins-ext-mcp-row ${srv.enabled ? "" : "is-disabled"}`}>
                <span className={`ins-ext-icon-well ${srv.enabled ? "is-active" : ""}`}>
                  <IconWrench size={14} />
                </span>
                <div className="ins-ext-row-body">
                  <span className="ins-ext-row-title mono">{srv.name}</span>
                  <span className="ins-ext-row-sub">
                    {srv.description || srv.url || srv.command || srv.transport}
                  </span>
                </div>
                <ToggleSwitch
                  checked={srv.enabled}
                  disabled={togglingMcpId === srv.id}
                  ariaLabel={`切换 ${srv.name}`}
                  onChange={() => void toggleGlobalMcp(srv)}
                />
              </div>
            ))}

            {props.bot.extraMcpServers.map((srv) => (
              <div key={`extra-${srv.name}`} className="ins-ext-mcp-row">
                <span className="ins-ext-icon-well is-accent">
                  <IconPlug size={14} />
                </span>
                <div className="ins-ext-row-body">
                  <span className="ins-ext-row-title mono">{srv.name}</span>
                  <span className="ins-ext-row-sub">{srv.url || srv.command || "专属配置"}</span>
                </div>
                <span className="ins-ext-badge is-accent">专属</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Skills Section */}
      <div className="ins-cap-section">
        <div className="ins-ext-head">
          <div className="ins-ext-head-title">
            <span className="ins-section-label">Skills 技能</span>
            {botSkills.length > 0 && <span className="ins-ext-count">{botSkills.length}</span>}
          </div>
          <div className="ins-cap-head-actions">
            <button
              type="button"
              className="ins-ext-icon-btn"
              title="同步 Bot Skills 链接"
              aria-label="同步 Bot Skills 链接"
              disabled={syncing}
              onClick={() => void handleSyncSkills()}
            >
              <IconRefresh size={12} />
            </button>
            {props.onOpenSkills && (
              <button
                type="button"
                className="ins-ext-action-btn"
                onClick={() => props.onOpenSkills?.()}
              >
                <span>技能库</span>
                <IconExternalLink size={11} />
              </button>
            )}
          </div>
        </div>

        {loadingSkills ? (
          <div className="ins-quiet-note">正在读取可用技能…</div>
        ) : botSkills.length === 0 ? (
          <div className="ins-ext-card ins-ext-empty">
            <span>暂无技能，可将 SKILL.md 放入 skills/ 目录后点击同步</span>
          </div>
        ) : (
          <div className="ins-ext-card">
            {botSkills.length > 6 && (
              <div className="ins-ext-skills-controls">
                <div className="ins-ext-search">
                  <IconSearch size={12} />
                  <input
                    value={skillQuery}
                    onChange={(e) => setSkillQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape" && skillQuery) setSkillQuery("");
                    }}
                    placeholder="筛选技能…"
                    aria-label="筛选技能"
                  />
                  {skillQuery && (
                    <button
                      type="button"
                      className="ins-ext-search-clear"
                      aria-label="清空筛选"
                      onClick={() => setSkillQuery("")}
                    >
                      <IconClose size={11} />
                    </button>
                  )}
                </div>
                {availableTypeFilters.length > 2 && (
                  <div className="ins-ext-filter-row" role="tablist" aria-label="技能来源筛选">
                    {availableTypeFilters.map((f) => (
                      <button
                        key={f.key}
                        type="button"
                        role="tab"
                        aria-selected={skillTypeFilter === f.key}
                        className={`ins-ext-filter-chip ${skillTypeFilter === f.key ? "active" : ""}`}
                        onClick={() => {
                          setSkillTypeFilter(f.key);
                          setShowAllSkills(false);
                        }}
                      >
                        <span>{f.label}</span>
                        <span className="ins-ext-filter-count">{f.count}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {visibleSkills.length === 0 ? (
              <div className="ins-ext-empty">
                <span>未找到匹配的技能</span>
              </div>
            ) : (
              <div className="ins-ext-skill-list">
                {visibleSkills.map((skill) => {
                  const isBotOwned = skill.sourceType === "bot" && skill.botId === props.bot.id;
                  const summary = cleanSkillSummary(skill.description);
                  const badgeClass = isBotOwned
                    ? "type-bot"
                    : skill.sourceType === "builtin"
                      ? "type-builtin"
                      : "type-global";
                  const badgeText = isBotOwned
                    ? "专属"
                    : skill.sourceType === "builtin"
                      ? "内置"
                      : "全局";
                  return (
                    <button
                      key={`${skill.sourceType}-${skill.name}`}
                      type="button"
                      className="ins-ext-skill-row"
                      title={summary ? `${skill.name}\n${summary}` : skill.name}
                      onClick={() => {
                        if (isBotOwned) {
                          props.onOpenFile?.(props.bot, `skills/${skill.name}/SKILL.md`, false);
                        } else if (props.onOpenSkills) {
                          props.onOpenSkills(skill.name);
                        }
                      }}
                    >
                      <div className="ins-ext-skill-top">
                        <span className="ins-ext-skill-name">{skill.name}</span>
                        <span className={`ins-ext-skill-badge ${badgeClass}`}>{badgeText}</span>
                        <IconChevronRight size={12} className="ins-ext-skill-arrow" />
                      </div>
                      {summary && <div className="ins-ext-skill-desc">{summary}</div>}
                    </button>
                  );
                })}
              </div>
            )}

            {(hiddenSkillCount > 0 || (showAllSkills && filteredSkills.length > 8)) && (
              <div className="ins-ext-card-foot">
                {hiddenSkillCount > 0 ? (
                  <button
                    type="button"
                    className="ins-ext-foot-btn"
                    onClick={() => setShowAllSkills(true)}
                  >
                    展开其余 {hiddenSkillCount} 项
                  </button>
                ) : (
                  <button
                    type="button"
                    className="ins-ext-foot-btn"
                    onClick={() => setShowAllSkills(false)}
                  >
                    收起列表
                  </button>
                )}
                {props.onOpenSkills && (
                  <button
                    type="button"
                    className="ins-ext-foot-btn is-accent"
                    onClick={() => props.onOpenSkills?.()}
                  >
                    全部技能库 →
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/* ── 3. Memory Drill-Down Subview (← Bot / 记忆) ────────────────────── */

export function InspectorMemorySubview(props: {
  bot: BotConfig;
  items: MemoryItem[];
  onReload: () => Promise<void>;
  onOpenSourceFile: () => void;
  onToast: (msg: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<"all" | MemoryCategory>("all");
  const [deletingId, setDeletingId] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return props.items.filter((m) => {
      if (category !== "all" && m.category !== category) return false;
      if (!q) return true;
      return (
        m.content.toLowerCase().includes(q) ||
        m.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [props.items, query, category]);

  const handleForget = async (id: string) => {
    setDeletingId(id);
    try {
      await api.forgetBotMemory(props.bot.id, id);
      await props.onReload();
      props.onToast("已遗忘该条记忆");
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "遗忘失败");
    } finally {
      setDeletingId("");
    }
  };

  return (
    <div className="ins-subview-body">
      <div className="ins-mem-toolbar">
        <div className="ins-search-pill">
          <IconSearch size={13} />
          <input
            placeholder="搜索长期记忆…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <button
          type="button"
          className="ins-source-btn"
          title="在中间编辑器打开 MEMORY.md"
          onClick={props.onOpenSourceFile}
        >
          <IconFile size={12} /> 源文件
        </button>
      </div>

      <div className="ins-filter-chips">
        {(["all", "preference", "fact", "decision", "lesson"] as const).map((cat) => (
          <button
            key={cat}
            type="button"
            className={`ins-filter-chip ${category === cat ? "active" : ""}`}
            onClick={() => setCategory(cat)}
          >
            {cat === "all" ? `全部 (${props.items.length})` : MEMORY_CATEGORY_LABELS[cat]}
          </button>
        ))}
      </div>

      {filtered.length === 0 ? (
        <div className="ins-quiet-note" style={{ marginTop: 12 }}>
          {props.items.length === 0
            ? "暂无沉淀记忆，对话中 Bot 会自动记录偏好与关键决策。"
            : "没有匹配的记忆条目"}
        </div>
      ) : (
        <div className="ins-mem-cards">
          {filtered.map((item) => (
            <div key={item.id} className="ins-mem-card">
              <div className="ins-mem-card-top">
                <span className={`ins-mem-cat ${item.category}`}>
                  {MEMORY_CATEGORY_LABELS[item.category] ?? item.category}
                </span>
                <span className="ins-mem-date">
                  {formatRelativeTime(item.updatedAt || item.createdAt)}
                </span>
                <button
                  type="button"
                  className="ins-mem-del"
                  title="遗忘该条记忆"
                  disabled={deletingId === item.id}
                  onClick={() => void handleForget(item.id)}
                >
                  <IconTrash size={12} />
                </button>
              </div>
              <div className="ins-mem-content">{item.content}</div>
              {item.tags.length > 0 && (
                <div className="ins-mem-tags">
                  {item.tags.slice(0, 4).map((tag) => (
                    <span key={tag} className="ins-mem-tag">
                      #{tag}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ── 4. Automations Drill-Down Subview (← Name / 自动化) ─────────────── */

const AUTO_RUNTIME_LABELS: Record<string, string> = {
  "claude-sdk": "Claude Code",
  "codex-app": "Codex",
  antigravity: "Antigravity CLI",
  opencode: "OpenCode CLI",
  pi: "Pi",
  acp: "ACP",
  mock: "Mock",
};

const AUTO_INTERACTIVE_RUNTIMES: RuntimeType[] = [
  "codex-app",
  "claude-sdk",
  "antigravity",
  "opencode",
  "pi",
];

const AUTO_EFFORT_OPTIONS: Array<{ value: ReasoningEffort; label: string; sublabel: string }> = [
  { value: "low", label: "Low", sublabel: "快速响应" },
  { value: "medium", label: "Medium", sublabel: "均衡推理" },
  { value: "high", label: "High", sublabel: "深度思考" },
  { value: "xhigh", label: "Extra High", sublabel: "极深推理" },
  { value: "max", label: "Max", sublabel: "满血推理" },
];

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
    if (modelOpt?.reasoningEfforts && modelOpt.reasoningEfforts.length > 0) {
      return AUTO_EFFORT_OPTIONS.filter((o) => modelOpt.reasoningEfforts!.includes(o.value));
    }
    return AUTO_EFFORT_OPTIONS;
  }, [availableModels, selectedModel]);

  const describeSchedule = (a: AutomationRecord) => {
    if (a.triggerType === "once") {
      return `一次性 · ${a.runAt ? new Date(a.runAt).toLocaleString() : "-"}`;
    }
    if (a.triggerType === "interval") {
      return a.intervalSec >= 60
        ? `每 ${Math.round(a.intervalSec / 60)} 分钟`
        : `每 ${a.intervalSec} 秒`;
    }
    return `Cron ${a.cronExpr}`;
  };

  const describeBinding = (a: AutomationRecord) => {
    const bot = botMap.get(a.botId);
    const rt = a.runtimeType || bot?.runtimeType;
    const parts: string[] = [bot?.name || a.botId];
    if (rt) parts.push(AUTO_RUNTIME_LABELS[rt] || rt);
    if (a.model) parts.push(a.model);
    if (a.reasoningEffort) parts.push(a.reasoningEffort.toUpperCase());
    parts.push(a.sessionStrategy === "reuse_channel" ? "复用会话" : "新建会话");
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
    const channelId =
      props.activeChannel?.id || (targetBotId ? `ch_dm_${targetBotId}` : "");
    if (!targetBotId || !channelId) {
      props.onToast("缺少目标 Bot 或会话");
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
      props.onToast("已创建自动化任务（每次触发新建独立会话）");
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "创建失败");
    } finally {
      setBusyId("");
    }
  };

  const handleToggle = async (auto: AutomationRecord) => {
    setBusyId(auto.id);
    try {
      await api.updateAutomation(auto.id, { enabled: !auto.enabled });
      await props.onReload();
      props.onToast(auto.enabled ? "已暂停自动化" : "已启用自动化");
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "操作失败");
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
          ? "巡检完成：无新发现，会话已自动归档"
          : `已在新会话执行完成 (${res.run.status})`
      );
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "运行失败");
    } finally {
      setBusyId("");
    }
  };

  const handleDelete = async (auto: AutomationRecord) => {
    setBusyId(auto.id);
    try {
      await api.deleteAutomation(auto.id);
      await props.onReload();
      props.onToast("已删除自动化");
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "删除失败");
    } finally {
      setBusyId("");
    }
  };

  return (
    <div className="ins-subview-body">
      <div className="ins-cap-head">
        <span className="ins-section-label">
          定时与巡检 ({props.automations.length})
        </span>
        <button
          type="button"
          className="ins-text-action"
          onClick={() => setShowCreate((v) => !v)}
        >
          {showCreate ? "收起" : "+ 新建"}
        </button>
      </div>

      {showCreate && (
        <div className="ins-inline-form">
          <input
            className="ins-inline-input"
            placeholder="任务名称（如：每日晨报巡检）"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <div className="ins-inline-row-2">
            <InspectorCompactSelect
              value={selectedBotId}
              popoverTitle="执行智能体"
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
              popoverTitle="执行运行时"
              options={[
                {
                  value: "",
                  label: `默认 (${AUTO_RUNTIME_LABELS[selectedBot?.runtimeType ?? ""] || selectedBot?.runtimeType || "Bot"})`,
                  sublabel: "跟随所选 Bot 默认运行时",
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
              popoverTitle="执行模型"
              options={[
                { value: "", label: "默认模型", sublabel: "跟随运行时默认" },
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
              value={selectedEffort}
              popoverTitle="思考强度"
              options={[
                { value: "", label: "默认强度", sublabel: "跟随模型默认" },
                ...availableEfforts,
              ]}
              onChange={setSelectedEffort}
            />
          </div>
          <div className="ins-inline-row-2">
            <InspectorCompactSelect
              value={triggerType}
              popoverTitle="触发方式"
              options={[
                { value: "interval", label: "固定间隔", sublabel: "每隔 N 分钟执行" },
                { value: "cron", label: "Cron 定时", sublabel: "按 Cron 表达式触发" },
                { value: "once", label: "一次性提醒", sublabel: "指定时间执行一次" },
              ]}
              onChange={(v) => setTriggerType(v as AutomationTriggerType)}
            />
            <InspectorCompactSelect
              value={mode}
              popoverTitle="执行模式"
              options={[
                { value: "look_around", label: "只读巡检", sublabel: "仅观察与汇报，不改文件" },
                { value: "standard", label: "标准模式", sublabel: "按 Bot 权限正常执行" },
              ]}
              onChange={(v) => setMode(v as AutomationMode)}
            />
          </div>
          {triggerType === "interval" && (
            <input
              className="ins-inline-input sub"
              type="number"
              min={1}
              placeholder="间隔分钟数"
              value={intervalMin}
              onChange={(e) => setIntervalMin(e.target.value)}
            />
          )}
          {triggerType === "cron" && (
            <input
              className="ins-inline-input sub mono"
              placeholder="0 9 * * 1-5"
              value={cronExpr}
              onChange={(e) => setCronExpr(e.target.value)}
            />
          )}
          {triggerType === "once" && (
            <input
              className="ins-inline-input sub mono"
              placeholder="ISO 时间，如 2026-12-09T09:00:00+08:00"
              value={runAt}
              onChange={(e) => setRunAt(e.target.value)}
            />
          )}
          <textarea
            className="ins-inline-textarea"
            rows={3}
            placeholder="触发时给 Bot 的指令（无需打扰时可要求回复 NO_REPLY）"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
          <div className="ins-quiet-note">
            每次触发自动新建独立会话执行；无新发现（NO_REPLY）时自动归档。
          </div>
          <div className="ins-inline-form-actions">
            <button type="button" className="ins-ghost-btn" onClick={() => setShowCreate(false)}>
              取消
            </button>
            <button
              type="button"
              className="ins-dark-btn sm"
              disabled={!name.trim() || !prompt.trim() || busyId === "__create__"}
              onClick={() => void handleCreate()}
            >
              创建
            </button>
          </div>
        </div>
      )}

      {props.automations.length === 0 ? (
        <div className="ins-quiet-note">
          暂无自动化任务。点击右上角「+ 新建」或在对话中让 Bot 创建定时巡检。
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
                      {auto.mode === "look_around" ? "巡检" : "标准"}
                    </span>
                  </div>
                  <ToggleSwitch
                    checked={auto.enabled}
                    disabled={busyId === auto.id}
                    ariaLabel={`切换 ${auto.name}`}
                    onChange={() => void handleToggle(auto)}
                  />
                </div>
                <div className="ins-auto-meta">{describeBinding(auto)}</div>
                <div className="ins-auto-meta">
                  {describeSchedule(auto)} · 已跑 {auto.runCount} 次
                </div>
                {auto.prompt && <div className="ins-auto-prompt">{auto.prompt}</div>}
                <div className="ins-auto-actions">
                  <button
                    type="button"
                    className="ins-subtle-action"
                    disabled={busyId === auto.id}
                    onClick={() => void handleTrigger(auto)}
                  >
                    <IconPlay size={10} /> 立即运行
                  </button>
                  <button
                    type="button"
                    className="ins-subtle-action"
                    disabled={busyId === auto.id}
                    onClick={() => void handleToggleRuns(auto.id)}
                  >
                    <IconClock size={10} /> {runsOpen ? "收起记录" : "运行记录"}
                  </button>
                  <button
                    type="button"
                    className="ins-subtle-action muted"
                    disabled={busyId === auto.id}
                    onClick={() => void handleDelete(auto)}
                  >
                    <IconTrash size={11} /> 删除
                  </button>
                </div>
                {runsOpen && (
                  <div className="ins-auto-runs">
                    {runs.length === 0 ? (
                      <div className="ins-quiet-note">暂无运行记录</div>
                    ) : (
                      runs.slice(0, 5).map((run) => (
                        <div key={run.id} className="ins-auto-run-row">
                          <div className="ins-auto-run-meta">
                            <span className="ins-mini-tag">
                              {run.status === "completed"
                                ? "完成"
                                : run.status === "suppressed"
                                  ? "已归档"
                                  : run.status === "error"
                                    ? "失败"
                                    : "运行中"}
                            </span>
                            <span>{new Date(run.startedAt).toLocaleString()}</span>
                          </div>
                          {run.channelId && run.status !== "suppressed" && props.onOpenChannel && (
                            <button
                              type="button"
                              className="ins-text-action"
                              onClick={() => props.onOpenChannel?.(run.channelId!)}
                            >
                              打开会话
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

/* ── 5. Bot In-Panel Settings Subview (← Bot / 设置) ────────────────── */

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
  const [editingWorkspace, setEditingWorkspace] = useState(false);
  const [workspaceDraft, setWorkspaceDraft] = useState(props.bot.workspaceRoot);
  const [editingModel, setEditingModel] = useState(false);
  const [modelDraft, setModelDraft] = useState(props.bot.runtimeConfig.model ?? "");
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    setWorkspaceDraft(props.bot.workspaceRoot);
    setModelDraft(props.bot.runtimeConfig.model ?? "");
    setEditingWorkspace(false);
    setEditingModel(false);
    setConfirmDelete(false);
  }, [props.bot.id, props.bot.workspaceRoot, props.bot.runtimeConfig.model]);

  const effectiveWorkspace =
    props.bot.workspaceRoot ||
    props.systemInfo?.settings.defaultWorkspaceRoot ||
    (props.systemInfo?.botsDir
      ? `${props.systemInfo.botsDir}\\${props.bot.id}\\workspace`
      : "默认工作区");

  const activeRuntime = props.activeChannel?.session?.runtimeType ?? props.bot.runtimeType;
  const activePolicy = props.activeChannel?.session?.approvalPolicy ?? props.bot.approvalPolicy;
  const currentRuntimeHealth = props.runtimes.find((r) => r.type === activeRuntime);
  const modelOptions = currentRuntimeHealth?.models ?? [];

  const runtimeSelectOptions: InspectorSelectOption[] = [
    {
      value: "claude-sdk",
      label: "Claude Code",
      sublabel: "Anthropic Claude Code CLI",
      icon: <RuntimeBrandIcon type="claude-sdk" size={14} />,
    },
    {
      value: "codex-app",
      label: "Codex",
      sublabel: "OpenAI Codex App Server",
      icon: <RuntimeBrandIcon type="codex-app" size={14} />,
    },
    {
      value: "antigravity",
      label: "Antigravity CLI",
      sublabel: "Google Antigravity 终端智能体（agy）",
      icon: <RuntimeBrandIcon type="antigravity" size={14} />,
    },
    {
      value: "opencode",
      label: "OpenCode CLI",
      sublabel: "开源多模型终端智能体（opencode）",
      icon: <RuntimeBrandIcon type="opencode" size={14} />,
    },
    {
      value: "pi",
      label: "Pi",
      sublabel: "极简终端编程智能体（pi.dev）",
      icon: <RuntimeBrandIcon type="pi" size={14} />,
    },
    {
      value: "acp",
      label: "ACP 智能体",
      sublabel: "自定义 ACP 兼容代理",
      icon: <RuntimeBrandIcon type="acp" size={14} />,
    },
  ];

  const policySelectOptions: InspectorSelectOption[] = [
    {
      value: "ask-all",
      label: "请求批准",
      sublabel: "写入文件或执行命令前弹窗确认",
      icon: <IconShieldAsk size={14} />,
    },
    {
      value: "auto-safe",
      label: "替我批准",
      sublabel: "安全操作自动放行，高危仍询问",
      icon: <IconShieldSafe size={14} />,
    },
    {
      value: "full-auto",
      label: "完全权限",
      sublabel: "免确认直接修改文件与运行命令",
      icon: <IconShieldZap size={14} />,
    },
  ];

  const modelSelectOptions = useMemo<InspectorSelectOption[]>(() => {
    const items: InspectorSelectOption[] = [
      {
        value: "",
        label: "CLI 默认",
        sublabel: "跟随本机 CLI 默认模型配置",
      },
    ];
    for (const m of modelOptions) {
      const raw = (m.label || m.id).trim();
      const parts = raw.split(/\s+·\s+/);
      const title = parts[0] || raw;
      const provider = parts.length > 1 ? parts.slice(1).join(" · ") : undefined;
      items.push({
        value: m.id,
        label: title,
        sublabel: provider || (m.id !== title ? m.id : undefined),
        keywords: `${m.id} ${raw}`,
      });
    }
    return items;
  }, [modelOptions]);

  const currentModelDisplay = useMemo(() => {
    const cur = props.bot.runtimeConfig.model ?? "";
    if (!cur) return "CLI 默认";
    const found = modelSelectOptions.find((o) => o.value === cur);
    return found ? found.label : cur;
  }, [props.bot.runtimeConfig.model, modelSelectOptions]);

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
      props.onToast(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSaving(false);
    }
  };

  const handleRuntimeChange = async (nextRuntime: RuntimeType) => {
    setSaving(true);
    try {
      await api.updateBot(props.bot.id, { runtimeType: nextRuntime });
      if (
        props.activeChannel?.type === "dm" &&
        (nextRuntime === "claude-sdk" ||
          nextRuntime === "codex-app" ||
          nextRuntime === "antigravity" ||
          nextRuntime === "opencode" ||
          nextRuntime === "pi")
      ) {
        await api.updateSessionConfig(props.activeChannel.id, {
          runtimeType: nextRuntime,
        });
      }
      await props.onRefresh();
      props.onToast(`已切换智能体为 ${RUNTIME_LABELS[nextRuntime] || nextRuntime}`);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "切换智能体失败");
    } finally {
      setSaving(false);
    }
  };

  const handleApprovalChange = async (nextPolicy: ApprovalPolicy) => {
    setSaving(true);
    try {
      await api.updateBot(props.bot.id, { approvalPolicy: nextPolicy });
      if (props.activeChannel?.type === "dm") {
        await api.updateSessionPermissions(props.activeChannel.id, nextPolicy);
      }
      await props.onRefresh();
      props.onToast(`权限策略已设为「${APPROVAL_SHORT[nextPolicy]}」`);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "更新权限失败");
    } finally {
      setSaving(false);
    }
  };

  const handleModelSave = async (val: string) => {
    const trimmed = val.trim();
    setSaving(true);
    try {
      await api.updateBot(props.bot.id, {
        runtimeConfig: {
          ...props.bot.runtimeConfig,
          model: trimmed || undefined,
        },
      });
      if (props.activeChannel?.type === "dm") {
        await api.updateSessionConfig(props.activeChannel.id, {
          model: trimmed || null,
        });
      }
      setEditingModel(false);
      await props.onRefresh();
      props.onToast(trimmed ? `默认模型已设为 ${trimmed}` : "已恢复 CLI 默认模型");
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "更新模型失败");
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
      props.onToast(`已删除 Bot：${props.bot.name}`);
      props.onBack();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "删除失败");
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
          title="在完整设置页编辑名称与头像"
          onClick={props.onOpenFullSettings}
        >
          <IconExternalLink size={13} />
        </button>
      </div>

      {/* Group 1: 智能体 */}
      <div className="ins-settings-group">
        <div className="ins-section-label">智能体</div>
        <div className="ins-group-box">
          <InspectorSelectRow
            icon={<IconBot size={14} />}
            label="智能体"
            value={activeRuntime}
            displayIcon={runtimeIcon}
            displayValue={RUNTIME_LABELS[activeRuntime] || activeRuntime}
            options={runtimeSelectOptions}
            popoverTitle="选择智能体引擎"
            popoverWidth={248}
            disabled={saving}
            onChange={(val) => void handleRuntimeChange(val as RuntimeType)}
          />

          {modelOptions.length > 0 && !editingModel ? (
            <InspectorSelectRow
              icon={<IconSparkles size={14} />}
              label="模型"
              value={props.bot.runtimeConfig.model ?? ""}
              displayValue={currentModelDisplay}
              options={modelSelectOptions}
              popoverTitle="选择默认模型"
              popoverWidth={276}
              searchable={modelOptions.length >= 6}
              searchPlaceholder="搜索模型或来源..."
              disabled={saving}
              footerAction={{
                label: "手动输入模型 ID...",
                onClick: () => setEditingModel(true),
              }}
              onChange={(val) => void handleModelSave(val)}
            />
          ) : (
            <button
              type="button"
              className="ins-group-row"
              onClick={() => setEditingModel((v) => !v)}
            >
              <span className="ins-group-row-icon">
                <IconSparkles size={14} />
              </span>
              <span className="ins-group-row-label">模型</span>
              <span className="ins-row-value mono" title={props.bot.runtimeConfig.model || "CLI 默认"}>
                {props.bot.runtimeConfig.model || "CLI 默认"}
              </span>
              <IconChevronRight size={13} className="ins-row-chevron" />
            </button>
          )}

          {editingModel && (
            <div className="ins-group-inline-edit">
              <input
                className="ins-inline-input sm mono"
                placeholder="留空使用 CLI 默认模型"
                value={modelDraft}
                onChange={(e) => setModelDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleModelSave(modelDraft);
                }}
              />
              <button
                type="button"
                className="ins-dark-btn xs"
                disabled={saving}
                onClick={() => void handleModelSave(modelDraft)}
              >
                保存
              </button>
            </div>
          )}

          <InspectorSelectRow
            icon={<IconShieldSafe size={14} />}
            label="权限"
            value={activePolicy}
            displayValue={APPROVAL_SHORT[activePolicy]}
            options={policySelectOptions}
            popoverTitle="默认权限策略"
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
            <span className="ins-group-row-label">工作区</span>
            <span className="ins-row-value mono" title={effectiveWorkspace}>
              {compactPathLabel(effectiveWorkspace)}
            </span>
            <IconChevronRight size={13} className="ins-row-chevron" />
          </button>

          {editingWorkspace && (
            <div className="ins-group-inline-edit">
              <input
                className="ins-inline-input sm mono"
                placeholder="留空使用默认 Bot 工作区"
                value={workspaceDraft}
                onChange={(e) => setWorkspaceDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    void patchBot({ workspaceRoot: workspaceDraft.trim() }, "工作区路径已更新");
                    setEditingWorkspace(false);
                  }
                }}
              />
              <button
                type="button"
                className="ins-dark-btn xs"
                disabled={saving}
                onClick={() => {
                  void patchBot({ workspaceRoot: workspaceDraft.trim() }, "工作区路径已更新");
                  setEditingWorkspace(false);
                }}
              >
                保存
              </button>
            </div>
          )}

          <div className="ins-group-row static">
            <span className="ins-group-row-icon">
              <IconPulse size={14} />
            </span>
            <span className="ins-group-row-label">已启用</span>
            <ToggleSwitch
              checked={props.bot.enabled}
              disabled={saving}
              ariaLabel="启用或停用 Bot"
              onChange={() =>
                void patchBot(
                  { enabled: !props.bot.enabled },
                  props.bot.enabled ? "已停用 Bot" : "已启用 Bot"
                )
              }
            />
          </div>
        </div>
      </div>

      {/* Group 2: 灵魂与记忆 */}
      <div className="ins-settings-group">
        <div className="ins-section-label">灵魂与记忆</div>
        <div className="ins-group-box">
          <button
            type="button"
            className="ins-group-row"
            onClick={() => props.onOpenFile("SOUL.md")}
          >
            <span className="ins-group-row-icon">
              <IconSmile size={14} />
            </span>
            <span className="ins-group-row-label">灵魂</span>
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
            <span className="ins-group-row-label">规则</span>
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
            <span className="ins-group-row-label">记忆</span>
            <span className="ins-row-value">{props.memoryCount} 条</span>
            <IconChevronRight size={13} className="ins-row-chevron" />
          </button>
        </div>
      </div>

      {/* Group 3: 操作 */}
      <div className="ins-settings-group">
        <div className="ins-section-label">更多</div>
        <div className="ins-group-box">
          <button
            type="button"
            className="ins-group-row"
            onClick={props.onOpenFullSettings}
          >
            <span className="ins-group-row-icon">
              <IconSettings size={14} />
            </span>
            <span className="ins-group-row-label">在完整设置中编辑</span>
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
              <span className="ins-group-row-label">重置当前会话</span>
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
              {confirmDelete ? "再次点击确认删除此 Bot" : "删除此 Bot"}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}

/* ── 6. Group In-Panel Settings Subview (← 群名 / 设置) ─────────────── */

export function InspectorGroupSettingsSubview(props: {
  channel: ChannelRecord;
  bots: BotConfig[];
  systemInfo: SystemInfoResponse | null;
  onRefresh: () => Promise<void>;
  onOpenManageMembers: () => void;
  onOpenChannelFile: (relPath: string) => void;
  onResetSession: () => Promise<void>;
  onChannelDeleted: (channelId: string) => void;
  onBack: () => void;
  onToast: (msg: string) => void;
}) {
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
      : "群共享工作区");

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
      props.onToast(err instanceof Error ? err.message : "保存失败");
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
      props.onToast("已删除该协作群聊");
      props.onBack();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "删除失败");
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
            协作群聊 · {props.channel.memberBotIds.length} 名成员
          </div>
        </div>
      </div>

      {/* Group 1: 群聊配置 */}
      <div className="ins-settings-group">
        <div className="ins-section-label">群聊配置</div>
        <div className="ins-group-box">
          <button
            type="button"
            className="ins-group-row"
            onClick={() => setEditingName((v) => !v)}
          >
            <span className="ins-group-row-icon">
              <IconGroup size={14} />
            </span>
            <span className="ins-group-row-label">群名称</span>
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
                    void patchChannel({ name: nameDraft.trim() }, "群名称已更新");
                    setEditingName(false);
                  }
                }}
              />
              <button
                type="button"
                className="ins-dark-btn xs"
                disabled={saving || !nameDraft.trim()}
                onClick={() => {
                  void patchChannel({ name: nameDraft.trim() }, "群名称已更新");
                  setEditingName(false);
                }}
              >
                保存
              </button>
            </div>
          )}

          <InspectorSelectRow
            icon={<IconBot size={14} />}
            label="主控协调"
            value={props.channel.masterBotId ?? ""}
            displayValue={
              memberBots.find((b) => b.id === props.channel.masterBotId)?.name || "未指定"
            }
            options={[
              {
                value: "",
                label: "未指定",
                sublabel: "不使用固定主控，按 @ 提及响应",
              },
              ...memberBots.map((b) => ({
                value: b.id,
                label: b.name,
                sublabel: `@${b.id}`,
                icon: <BotAvatar value={b.avatar} size="xs" />,
              })),
            ]}
            popoverTitle="主控协调 Bot"
            popoverWidth={248}
            disabled={saving}
            onChange={(val) =>
              void patchChannel({ masterBotId: val || null }, "主控协调 Bot 已更新")
            }
          />

          <button
            type="button"
            className="ins-group-row"
            onClick={() => setEditingWorkspace((v) => !v)}
          >
            <span className="ins-group-row-icon">
              <IconFolder size={14} />
            </span>
            <span className="ins-group-row-label">共享工作区</span>
            <span className="ins-row-value mono" title={effectiveWorkspace}>
              {compactPathLabel(effectiveWorkspace)}
            </span>
            <IconChevronRight size={13} className="ins-row-chevron" />
          </button>

          {editingWorkspace && (
            <div className="ins-group-inline-edit">
              <input
                className="ins-inline-input sm mono"
                placeholder="留空自动使用群专属工作区"
                value={workspaceDraft}
                onChange={(e) => setWorkspaceDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    void patchChannel(
                      { workspaceRoot: workspaceDraft.trim() },
                      "群共享工作区已更新"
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
                    "群共享工作区已更新"
                  );
                  setEditingWorkspace(false);
                }}
              >
                保存
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Group 2: 成员 */}
      <div className="ins-settings-group">
        <div className="ins-section-label">成员</div>
        <div className="ins-group-box">
          <button
            type="button"
            className="ins-group-row"
            onClick={props.onOpenManageMembers}
          >
            <span className="ins-group-row-icon">
              <IconGroup size={14} />
            </span>
            <span className="ins-group-row-label">管理成员</span>
            <span className="ins-row-value">{props.channel.memberBotIds.length} 名成员</span>
            <IconChevronRight size={13} className="ins-row-chevron" />
          </button>
        </div>
      </div>

      {/* Group 3: 群记录 */}
      <div className="ins-settings-group">
        <div className="ins-section-label">群记录与配置</div>
        <div className="ins-group-box">
          {["README.md", "group.json", "transcript.jsonl"].map((file) => (
            <button
              key={file}
              type="button"
              className="ins-group-row"
              onClick={() => props.onOpenChannelFile(file)}
            >
              <span className="ins-group-row-icon">
                <IconFile size={14} />
              </span>
              <span className="ins-group-row-label mono">{file}</span>
              <IconChevronRight size={13} className="ins-row-chevron" />
            </button>
          ))}
        </div>
      </div>

      {/* Group 4: 更多 */}
      <div className="ins-settings-group">
        <div className="ins-section-label">更多</div>
        <div className="ins-group-box">
          <button
            type="button"
            className="ins-group-row"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(effectiveWorkspace);
                props.onToast("已复制群共享工作区路径");
              } catch {
                props.onToast("复制失败");
              }
            }}
          >
            <span className="ins-group-row-icon">
              <IconCopy size={14} />
            </span>
            <span className="ins-group-row-label">复制共享工作区路径</span>
          </button>

          <button
            type="button"
            className="ins-group-row"
            onClick={() => void props.onResetSession()}
          >
            <span className="ins-group-row-icon">
              <IconRefresh size={14} />
            </span>
            <span className="ins-group-row-label">重置群会话</span>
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
              {confirmDelete ? "再次点击确认删除群组" : "删除群组"}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
