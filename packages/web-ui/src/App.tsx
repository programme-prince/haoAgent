import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  ApprovalRecord,
  BotConfig,
  ChannelRecord,
  MessageRecord,
  RuntimeHealthInfo,
  WsServerEnvelope,
} from "@haoagent/shared";
import { api, connectDaemonWs } from "./api.js";
import { Inspector, type InspectorTab } from "./components/Inspector.js";
import { CreateBotModal, CreateGroupModal } from "./components/Modals.js";
import {
  IconArrowUp,
  IconAt,
  IconBell,
  IconBot,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconFolder,
  IconGroup,
  IconHash,
  IconPlug,
  IconPlus,
  IconSearch,
  IconSettings,
  IconSidebarLeft,
  IconSidebarRight,
  IconStop,
} from "./icons.js";

export function App() {
  const [wsConnected, setWsConnected] = useState(false);
  const [runtimes, setRuntimes] = useState<RuntimeHealthInfo[]>([]);
  const [bots, setBots] = useState<BotConfig[]>([]);
  const [channels, setChannels] = useState<ChannelRecord[]>([]);
  const [openTabIds, setOpenTabIds] = useState<string[]>([]);
  const [activeChannelId, setActiveChannelId] = useState<string>("");
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRecord[]>([]);
  const [draft, setDraft] = useState("");
  const [searchQuery, setSearchQuery] = useState("");

  // 布局折叠与弹窗状态
  const [showSidebar, setShowSidebar] = useState(true);
  const [showInspector, setShowInspector] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("overview");
  const [botsOpen, setBotsOpen] = useState(true);
  const [groupsOpen, setGroupsOpen] = useState(true);
  const [showCreateBot, setShowCreateBot] = useState(false);
  const [showCreateGroup, setShowCreateGroup] = useState(false);
  const [showMentionMenu, setShowMentionMenu] = useState(false);
  const [toast, setToast] = useState("");
  const [daemonError, setDaemonError] = useState("");

  const activeChannelRef = useRef(activeChannelId);
  activeChannelRef.current = activeChannelId;
  const bottomRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const botMap = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const channelMap = useMemo(() => new Map(channels.map((c) => [c.id, c])), [channels]);
  const activeChannel = activeChannelId ? channelMap.get(activeChannelId) ?? null : null;

  const showToastMsg = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? "" : cur)), 2600);
  };

  const openChannelTab = (channelId: string) => {
    setOpenTabIds((prev) => (prev.includes(channelId) ? prev : [...prev, channelId]));
    setActiveChannelId(channelId);
  };

  const closeChannelTab = (channelId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setOpenTabIds((prev) => {
      const next = prev.filter((id) => id !== channelId);
      if (activeChannelId === channelId) {
        setActiveChannelId(next[next.length - 1] ?? "");
      }
      return next;
    });
  };

  const refreshCore = async () => {
    try {
      const [bRes, cRes, rRes, aRes] = await Promise.all([
        api.listBots(),
        api.listChannels(),
        api.getRuntimesHealth(),
        api.listPendingApprovals(),
      ]);
      setBots(bRes.bots);
      setChannels(cRes.channels);
      setRuntimes(rRes.runtimes);
      setApprovals(aRes.approvals);
      setDaemonError("");

      // 清理已不存在的标签页
      const validIds = new Set(cRes.channels.map((c) => c.id));
      setOpenTabIds((prev) => prev.filter((id) => validIds.has(id)));
      if (activeChannelRef.current && !validIds.has(activeChannelRef.current)) {
        setActiveChannelId("");
      }
    } catch (err) {
      setDaemonError(
        `无法连接 haoAgent Daemon (${err instanceof Error ? err.message : String(err)})`
      );
    }
  };

  useEffect(() => {
    void refreshCore();
    const disconnect = connectDaemonWs((env: WsServerEnvelope) => {
      const ev = env.event;
      if (ev.type === "bot.status") {
        setBots((prev) =>
          prev.map((b) => (b.id === ev.botId ? { ...b, status: ev.status } : b))
        );
      } else if (ev.type === "approval.requested") {
        setApprovals((prev) => [ev.approval, ...prev.filter((a) => a.id !== ev.approval.id)]);
      } else if (ev.type === "approval.resolved") {
        setApprovals((prev) => prev.filter((a) => a.id !== ev.approvalId));
      }

      if (env.channelId !== activeChannelRef.current) return;

      if (ev.type === "message.created") {
        setMessages((prev) =>
          prev.some((m) => m.id === ev.message.id) ? prev : [...prev, ev.message]
        );
      } else if (ev.type === "message.delta") {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === ev.messageId ? { ...m, content: m.content + ev.delta } : m
          )
        );
      } else if (ev.type === "message.thought") {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === ev.messageId ? { ...m, thought: m.thought + ev.delta } : m
          )
        );
      } else if (ev.type === "message.tool") {
        setMessages((prev) =>
          prev.map((m) => {
            if (m.id !== ev.messageId) return m;
            const others = m.toolCalls.filter((t) => t.callId !== ev.toolCall.callId);
            return { ...m, toolCalls: [...others, ev.toolCall] };
          })
        );
      } else if (ev.type === "message.done") {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === ev.messageId
              ? { ...m, status: ev.status, content: ev.finalContent ?? m.content }
              : m
          )
        );
      }
    }, setWsConnected);
    return disconnect;
  }, []);

  useEffect(() => {
    if (!activeChannelId) {
      setMessages([]);
      return;
    }
    api
      .listMessages(activeChannelId)
      .then((res) => setMessages(res.messages))
      .catch(() => {});
  }, [activeChannelId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length]);

  const handleSend = async () => {
    const text = draft.trim();
    if (!text || !activeChannelId) return;
    setDraft("");
    setShowMentionMenu(false);
    try {
      await api.sendMessage(activeChannelId, text);
    } catch (err) {
      showToastMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const insertMention = (botId: string) => {
    setDraft((prev) => {
      const cleaned = prev.endsWith("@") ? prev.slice(0, -1) : prev;
      return `${cleaned}${cleaned && !cleaned.endsWith(" ") ? " " : ""}@${botId} `;
    });
    setShowMentionMenu(false);
    textareaRef.current?.focus();
  };

  const q = searchQuery.trim().toLowerCase();
  const dmChannels = channels.filter((c) => c.type === "dm");
  const filteredBots = bots.filter(
    (b) => !q || b.name.toLowerCase().includes(q) || b.role.toLowerCase().includes(q)
  );
  const filteredGroups = channels.filter(
    (c) => c.type === "group" && (!q || c.name.toLowerCase().includes(q))
  );

  const isStreaming = messages.some((m) => m.status === "streaming");
  const activeDmBot =
    activeChannel?.type === "dm" ? botMap.get(activeChannel.memberBotIds[0]) ?? null : null;
  const activeGroupBots =
    activeChannel?.type === "group"
      ? activeChannel.memberBotIds
          .map((id) => botMap.get(id))
          .filter((b): b is BotConfig => Boolean(b))
      : [];

  const availableRuntimeNames = runtimes
    .filter((r) => r.available && r.type !== "mock")
    .map((r) => (r.type === "claude-sdk" ? "Claude ✓" : r.type === "codex-app" ? "Codex ✓" : `${r.type} ✓`));

  return (
    <div className="shell">
      {/* 1. Top Title & Tabs Bar */}
      <header className="topbar">
        <div className="topbar-left">
          <button
            className={`icon-btn ${showSidebar ? "active" : ""}`}
            onClick={() => setShowSidebar((v) => !v)}
            title="切换左侧栏"
          >
            <IconSidebarLeft size={15} />
          </button>
        </div>

        <div className="tabs-strip">
          {openTabIds.map((id) => {
            const ch = channelMap.get(id);
            if (!ch) return null;
            const dmBot = ch.type === "dm" ? botMap.get(ch.memberBotIds[0]) : null;
            const title = dmBot?.name || ch.name;
            const active = activeChannelId === id;
            return (
              <div
                key={id}
                role="tab"
                tabIndex={0}
                className={`tab-item ${active ? "active" : ""}`}
                onClick={() => setActiveChannelId(id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") setActiveChannelId(id);
                }}
              >
                {ch.type === "group" ? (
                  <IconHash size={13} />
                ) : (
                  <span className="avatar xs">{title.slice(0, 1).toUpperCase()}</span>
                )}
                <span className="tab-label">{title}</span>
                <span className="tab-close" onClick={(e) => closeChannelTab(id, e)}>
                  <IconClose size={11} />
                </span>
              </div>
            );
          })}
          <button
            className="tab-add"
            title="创建新 Bot"
            onClick={() => setShowCreateBot(true)}
          >
            <IconPlus size={14} />
          </button>
        </div>

        <div className="topbar-right">
          <button
            className={`icon-btn ${showInspector ? "active" : ""}`}
            onClick={() => setShowInspector((v) => !v)}
            title="切换右侧检查器"
          >
            <IconSidebarRight size={15} />
          </button>
        </div>
      </header>

      {/* 2. Middle 4-Column Body */}
      <div className="workspace-body">
        {/* Far-Left Activity Rail */}
        <nav className="rail">
          <div className="rail-top">
            <button
              className="rail-btn active"
              title="haoAgent 工作台"
              onClick={() => setShowSidebar(true)}
            >
              <IconBot size={17} />
            </button>
            <button
              className="rail-btn"
              title="新建协作群聊"
              onClick={() => setShowCreateGroup(true)}
            >
              <IconGroup size={16} />
            </button>
            <button
              className="rail-btn"
              title={`待处理审批 (${approvals.length})`}
              onClick={() => {
                if (approvals.length === 0) showToastMsg("当前没有待处理的权限审批");
              }}
            >
              <IconBell size={16} />
              {approvals.length > 0 && <span className="rail-badge" />}
            </button>
            <button
              className="rail-btn"
              title="本机智能体与连接器"
              onClick={() => {
                setShowInspector(true);
                setInspectorTab("connectors");
              }}
            >
              <IconPlug size={16} />
            </button>
          </div>
          <div className="rail-bottom">
            <button
              className="rail-btn"
              title="Bot / 群聊设置"
              onClick={() => {
                setShowInspector(true);
                setInspectorTab("overview");
              }}
            >
              <IconSettings size={16} />
            </button>
            <span className="user-badge" title="haoAgent">
              H
            </span>
          </div>
        </nav>

        {/* Left Sidebar */}
        {showSidebar && (
          <aside className="sidebar">
            <div className="sidebar-search-wrap">
              <div className="sidebar-search">
                <IconSearch size={13} />
                <input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索"
                />
              </div>
            </div>

            <div className="sidebar-scroll">
              {/* Bots Section */}
              <div className="sec-header">
                <button className="sec-toggle" onClick={() => setBotsOpen((v) => !v)}>
                  <span>Bots</span>
                  {botsOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                </button>
                <div className="sec-actions">
                  <button
                    className="icon-btn"
                    title="创建 Bot"
                    onClick={() => setShowCreateBot(true)}
                  >
                    <IconPlus size={14} />
                  </button>
                </div>
              </div>

              {botsOpen && (
                <>
                  {filteredBots.length === 0 ? (
                    <div className="side-empty">
                      <span>{bots.length === 0 ? "还没有创建任何 Bot" : "无匹配 Bot"}</span>
                      {bots.length === 0 && (
                        <button
                          className="btn primary xs"
                          onClick={() => setShowCreateBot(true)}
                        >
                          <IconPlus size={12} /> 创建 Bot
                        </button>
                      )}
                    </div>
                  ) : (
                    filteredBots.map((bot) => {
                      const dm = dmChannels.find((c) => c.memberBotIds[0] === bot.id);
                      const dmId = dm?.id || `ch_dm_${bot.id}`;
                      const isActive = activeChannelId === dmId;
                      return (
                        <button
                          key={bot.id}
                          className={`bot-row ${isActive ? "active" : ""}`}
                          onClick={() => openChannelTab(dmId)}
                        >
                          <span className="avatar">{bot.name.slice(0, 1).toUpperCase()}</span>
                          <div className="bot-row-info">
                            <div className="bot-row-top">
                              <span className="bot-row-name">{bot.name}</span>
                              <span className="pill-tag">
                                {bot.status === "busy" ? "运行中" : bot.runtimeType}
                              </span>
                            </div>
                            <div className="bot-row-sub">{bot.role}</div>
                          </div>
                        </button>
                      );
                    })
                  )}
                </>
              )}

              <div className="sec-divider" />

              {/* Collaboration Groups Section */}
              <div className="sec-header">
                <button className="sec-toggle" onClick={() => setGroupsOpen((v) => !v)}>
                  <span>协作群聊</span>
                  {groupsOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                </button>
                <div className="sec-actions">
                  <button
                    className="icon-btn"
                    title="新建协作群聊"
                    onClick={() => setShowCreateGroup(true)}
                  >
                    <IconPlus size={14} />
                  </button>
                </div>
              </div>

              {groupsOpen && (
                <>
                  {filteredGroups.length === 0 ? (
                    <div className="side-empty">
                      <span>新建群聊，把多个 Bot 拉进来协作</span>
                      <button
                        className="btn xs"
                        onClick={() => setShowCreateGroup(true)}
                      >
                        <IconPlus size={12} /> 新建群聊
                      </button>
                    </div>
                  ) : (
                    filteredGroups.map((ch) => {
                      const isActive = activeChannelId === ch.id;
                      return (
                        <button
                          key={ch.id}
                          className={`bot-row ${isActive ? "active" : ""}`}
                          onClick={() => openChannelTab(ch.id)}
                        >
                          <span className="avatar group">
                            <IconHash size={14} />
                          </span>
                          <div className="bot-row-info">
                            <div className="bot-row-top">
                              <span className="bot-row-name">{ch.name}</span>
                              <span className="pill-tag">{ch.memberBotIds.length} Bots</span>
                            </div>
                            <div className="bot-row-sub">
                              {ch.memberBotIds
                                .map((id) => botMap.get(id)?.name || id)
                                .join(" · ")}
                            </div>
                          </div>
                        </button>
                      );
                    })
                  )}
                </>
              )}
            </div>
          </aside>
        )}

        {/* Center Main White Canvas */}
        <main className="canvas">
          {daemonError && (
            <div className="approval-strip" style={{ background: "#fef2f2", borderColor: "#fecaca" }}>
              <div className="approval-row">
                <span style={{ color: "var(--red)" }}>{daemonError}</span>
                <button className="btn xs" onClick={() => void refreshCore()}>
                  重试连接
                </button>
              </div>
            </div>
          )}

          {approvals.length > 0 && (
            <div className="approval-strip">
              {approvals.map((apr) => {
                const b = botMap.get(apr.botId);
                const opts = Array.isArray(apr.detail.options) ? (apr.detail.options as string[]) : [];
                return (
                  <div key={apr.id} className="approval-row">
                    <div>
                      <strong>{b?.name || apr.botId}</strong> 请求确认：{apr.summary}
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      {opts.length > 0 ? (
                        opts.map((opt) => (
                          <button
                            key={opt}
                            className="btn primary xs"
                            onClick={() => void api.decideApproval(apr.id, "allow", opt)}
                          >
                            {opt}
                          </button>
                        ))
                      ) : (
                        <>
                          <button
                            className="btn primary xs"
                            onClick={() => void api.decideApproval(apr.id, "allow")}
                          >
                            允许
                          </button>
                          <button
                            className="btn danger xs"
                            onClick={() => void api.decideApproval(apr.id, "deny")}
                          >
                            拒绝
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {!activeChannel ? (
            <div className="welcome-center">
              <div className="avatar lg">H</div>
              <h2 className="welcome-title">欢迎使用 haoAgent</h2>
              <p className="welcome-sub">
                由你自主创建专属 Bot，自由选择本机已安装的 Claude Code / Codex 等智能体作为引擎；
                也可以随时新建协作群聊，把多个 Bot 拉进同一个频道分工配合。
              </p>
              <div className="welcome-actions">
                <button className="btn primary" onClick={() => setShowCreateBot(true)}>
                  <IconPlus size={14} /> 创建第一个 Bot
                </button>
                {bots.length > 0 && (
                  <button className="btn" onClick={() => setShowCreateGroup(true)}>
                    <IconGroup size={14} /> 新建协作群聊
                  </button>
                )}
              </div>
            </div>
          ) : (
            <>
              <div className="canvas-scroll">
                {messages.length === 0 ? (
                  <div className="welcome-center">
                    {activeChannel.type === "group" ? (
                      <div className="avatar lg group">
                        <IconHash size={24} />
                      </div>
                    ) : (
                      <div className="avatar lg">
                        {(activeDmBot?.name || activeChannel.name).slice(0, 1).toUpperCase()}
                      </div>
                    )}
                    <h2 className="welcome-title">
                      开始与 {activeDmBot?.name || activeChannel.name} 聊天
                    </h2>
                    <p className="welcome-sub">
                      {activeChannel.type === "group"
                        ? `当前群内共 ${activeGroupBots.length} 个 Bot：${activeGroupBots.map((b) => b.name).join("、")}。直接发消息由主 Bot 统筹，或输入 @ 点名任意 Bot。`
                        : activeDmBot?.role || "你的专属本地智能体助手"}
                    </p>
                    {activeChannel.type === "group" && (
                      <div className="welcome-actions">
                        {activeGroupBots.map((b) => (
                          <button
                            key={b.id}
                            className="btn xs"
                            onClick={() => insertMention(b.id)}
                          >
                            @{b.name}
                          </button>
                        ))}
                        <button
                          className="btn xs"
                          onClick={() => {
                            setShowInspector(true);
                            setInspectorTab("overview");
                          }}
                        >
                          <IconPlus size={12} /> 管理群成员
                        </button>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="chat-stream">
                    {messages.map((m) => {
                      if (m.senderType === "user") {
                        return (
                          <div key={m.id} className="msg-row user">
                            <div className="msg-user-bubble">{m.content}</div>
                          </div>
                        );
                      }
                      const sender = m.senderBotId ? botMap.get(m.senderBotId) : null;
                      const target = m.targetBotId ? botMap.get(m.targetBotId) : null;
                      return (
                        <div key={m.id} className="msg-row bot">
                          <div className="msg-bot-wrap">
                            <span className="avatar sm">
                              {(sender?.name || "B").slice(0, 1).toUpperCase()}
                            </span>
                            <div className="msg-bot-body">
                              <div className="msg-bot-head">
                                <span className="msg-bot-name">
                                  {sender?.name || m.senderBotId}
                                </span>
                                {sender && <span className="pill-tag">{sender.runtimeType}</span>}
                                {target && <span className="pill-tag">→ @{target.name}</span>}
                                {m.status === "streaming" && (
                                  <span className="pill-tag">正在处理...</span>
                                )}
                                {m.status === "cancelled" && (
                                  <span className="pill-tag">已停止</span>
                                )}
                              </div>
                              {m.thought && <div className="thought-box">{m.thought}</div>}
                              {m.toolCalls.length > 0 && (
                                <div className="tool-pill-list">
                                  {m.toolCalls.map((tc) => (
                                    <div key={tc.callId} className="tool-pill">
                                      <strong>{tc.toolName}</strong> · {tc.status}
                                      {tc.resultPreview && (
                                        <div style={{ color: "var(--muted)", marginTop: 3 }}>
                                          {tc.resultPreview}
                                        </div>
                                      )}
                                    </div>
                                  ))}
                                </div>
                              )}
                              <div className="msg-bot-text">
                                {m.content || (m.status === "streaming" ? "..." : "")}
                              </div>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                    <div ref={bottomRef} />
                  </div>
                )}
              </div>

              {/* Orca Floating Composer */}
              <div className="composer-outer">
                {showMentionMenu && activeChannel.type === "group" && activeGroupBots.length > 0 && (
                  <div className="mention-menu">
                    {activeGroupBots.map((b) => (
                      <button
                        key={b.id}
                        className="mention-item"
                        onClick={() => insertMention(b.id)}
                      >
                        <span className="avatar xs">{b.name.slice(0, 1).toUpperCase()}</span>
                        <span style={{ fontWeight: 500, flex: 1 }}>{b.name}</span>
                        <span className="pill-tag">{b.runtimeType}</span>
                      </button>
                    ))}
                  </div>
                )}

                <div className="composer-card">
                  <textarea
                    ref={textareaRef}
                    rows={2}
                    placeholder="随心输入，@ 提及 bots，Enter 发送 / Shift+Enter 换行"
                    value={draft}
                    onChange={(e) => {
                      const val = e.target.value;
                      setDraft(val);
                      if (activeChannel.type === "group" && val.endsWith("@")) {
                        setShowMentionMenu(true);
                      } else if (!val.includes("@")) {
                        setShowMentionMenu(false);
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") setShowMentionMenu(false);
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        void handleSend();
                      }
                    }}
                  />
                  <div className="composer-toolbar">
                    <div className="composer-left">
                      {activeChannel.type === "group" && (
                        <button
                          type="button"
                          className="icon-btn"
                          title="@ 提及群内 Bot"
                          onClick={() => setShowMentionMenu((v) => !v)}
                        >
                          <IconAt size={15} />
                        </button>
                      )}
                    </div>
                    <div className="composer-right">
                      <button
                        type="button"
                        className="runtime-chip"
                        title="在右侧检查器切换运行时或配置"
                        onClick={() => {
                          setShowInspector(true);
                          setInspectorTab("overview");
                        }}
                      >
                        {activeDmBot
                          ? `${activeDmBot.runtimeType}${activeDmBot.runtimeConfig.model ? ` · ${activeDmBot.runtimeConfig.model}` : ""} ⌄`
                          : `群聊 · ${activeGroupBots.length} Bots ⌄`}
                      </button>
                      {isStreaming ? (
                        <button
                          type="button"
                          className="send-circle stop"
                          title="停止当前运行"
                          onClick={() => void api.cancelChannel(activeChannel.id)}
                        >
                          <IconStop size={11} />
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="send-circle"
                          disabled={!draft.trim()}
                          title="发送"
                          onClick={() => void handleSend()}
                        >
                          <IconArrowUp size={15} />
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                <div className="composer-foot">
                  <span>
                    <IconBot size={12} /> {activeDmBot?.name || activeChannel.name}
                  </span>
                  <span>
                    <IconFolder size={12} />{" "}
                    {activeChannel.workspaceRoot || activeDmBot?.workspaceRoot || "默认工作区"}
                  </span>
                </div>
              </div>
            </>
          )}
        </main>

        {/* Right Inspector Panel */}
        {showInspector && (
          <Inspector
            activeTab={inspectorTab}
            onTabChange={setInspectorTab}
            activeChannel={activeChannel}
            bots={bots}
            runtimes={runtimes}
            onRefresh={refreshCore}
            onChannelDeleted={(id) => {
              setOpenTabIds((prev) => prev.filter((x) => x !== id));
              if (activeChannelId === id) setActiveChannelId("");
            }}
            onBotDeleted={(botId) => {
              const dmId = `ch_dm_${botId}`;
              setOpenTabIds((prev) => prev.filter((x) => x !== dmId));
              if (activeChannelId === dmId) setActiveChannelId("");
            }}
            onToast={showToastMsg}
          />
        )}
      </div>

      {/* 3. Bottom Minimal Status Bar */}
      <footer className="statusbar">
        <div className="status-group">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <span className={`status-dot ${wsConnected ? "ok" : "err"}`} />
            {wsConnected ? "Daemon 在线 :18790" : "Daemon 未连接"}
          </span>
          {availableRuntimeNames.length > 0 && (
            <span>{availableRuntimeNames.join(" · ")}</span>
          )}
        </div>
        <div className="status-group">
          <span>Bots: {bots.length}</span>
          <span>群聊: {channels.filter((c) => c.type === "group").length}</span>
          <span>待审批: {approvals.length}</span>
        </div>
      </footer>

      {/* Modals */}
      {showCreateBot && (
        <CreateBotModal
          runtimes={runtimes}
          hasExistingBots={bots.length > 0}
          onClose={() => setShowCreateBot(false)}
          onSubmit={async (input) => {
            const res = await api.createBot(input);
            await refreshCore();
            openChannelTab(`ch_dm_${res.bot.id}`);
            showToastMsg(`已创建 Bot「${res.bot.name}」`);
          }}
        />
      )}

      {showCreateGroup && (
        <CreateGroupModal
          bots={bots}
          onClose={() => setShowCreateGroup(false)}
          onJumpCreateBot={() => {
            setShowCreateGroup(false);
            setShowCreateBot(true);
          }}
          onSubmit={async (input) => {
            const res = await api.createChannel(input);
            await refreshCore();
            openChannelTab(res.channel.id);
            showToastMsg(`已创建协作群聊「${res.channel.name}」`);
          }}
        />
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
