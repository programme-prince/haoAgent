import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  ApprovalRecord,
  BotConfig,
  ChannelRecord,
  GlobalMcpServerRecord,
  MessageRecord,
  OfferRecord,
  RuntimeHealthInfo,
  SystemInfoResponse,
  WsServerEnvelope,
} from "@haoagent/shared";
import { api, connectDaemonWs } from "./api.js";
import { ApplicationMenu } from "./components/ApplicationMenu.js";
import { ActivityTrace } from "./components/ActivityTrace.js";
import { FileEditorPane, type OpenFileTab } from "./components/FileEditorPane.js";
import { Inspector, type InspectorTab } from "./components/Inspector.js";
import {
  buildMentionRegex,
  MarkdownContent,
  renderTextWithMentions,
} from "./components/MarkdownContent.js";
import { BotAvatar } from "./components/BotAvatar.js";
import { SessionPermissions } from "./components/SessionPermissions.js";
import { CreateBotModal, CreateGroupModal } from "./components/Modals.js";
import { ModelPicker } from "./components/ModelPicker.js";
import { SettingsPage, type SettingsTab } from "./components/SettingsPage.js";
import {
  IconArrowDown,
  IconArrowUp,
  IconAt,
  IconBell,
  IconBot,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconFile,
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

const RUNTIME_SHORT_LABELS: Record<string, string> = {
  "claude-sdk": "Claude Code",
  "codex-app": "Codex",
  acp: "ACP",
  mock: "Mock",
};

declare global {
  interface Window {
    readonly __HAOAGENT_WINDOWS_TITLEBAR__?: true;
  }
}

export function App() {
  const [wsConnected, setWsConnected] = useState(false);
  const [systemInfo, setSystemInfo] = useState<SystemInfoResponse | null>(null);
  const [runtimes, setRuntimes] = useState<RuntimeHealthInfo[]>([]);
  const [mcpServers, setMcpServers] = useState<GlobalMcpServerRecord[]>([]);
  const [bots, setBots] = useState<BotConfig[]>([]);
  const [channels, setChannels] = useState<ChannelRecord[]>([]);
  const [openTabIds, setOpenTabIds] = useState<string[]>([]);
  const [activeChannelId, setActiveChannelId] = useState<string>("");
  const [openFileTabs, setOpenFileTabs] = useState<OpenFileTab[]>([]);
  const [activeFileTabId, setActiveFileTabId] = useState<string>("");
  const [messageRows, setMessages] = useState<MessageRecord[]>([]);
  const messages = messageRows.filter((message) => message.channelId === activeChannelId);
  const [sessionCreator, setSessionCreator] = useState<string | null>(null);
  const [creatingSession, setCreatingSession] = useState(false);
  const [approvals, setApprovals] = useState<ApprovalRecord[]>([]);
  const [offers, setOffers] = useState<OfferRecord[]>([]);
  const [itemsRefreshSignal, setItemsRefreshSignal] = useState(0);
  const [automationsRefreshSignal, setAutomationsRefreshSignal] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draft = drafts[activeChannelId] || "";
  const setDraft = (value: string | ((prior: string) => string)) => setDrafts((previous) => ({
    ...previous, [activeChannelId]: typeof value === "function" ? value(previous[activeChannelId] || "") : value,
  }));
  const [searchQuery, setSearchQuery] = useState("");

  // 布局折叠与弹窗状态
  const [showSidebar, setShowSidebar] = useState(true);
  const [showInspector, setShowInspector] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("overview");
  const [showSettings, setShowSettings] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("runtimes");
  const [settingsBotId, setSettingsBotId] = useState("");
  const [botsOpen, setBotsOpen] = useState(true);
  const [groupsOpen, setGroupsOpen] = useState(true);
  const [showCreateBot, setShowCreateBot] = useState(false);
  const [showCreateGroup, setShowCreateGroup] = useState(false);
  const [showMentionMenu, setShowMentionMenu] = useState(false);
  const [toast, setToast] = useState("");
  const [daemonError, setDaemonError] = useState("");
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const activeChannelRef = useRef(activeChannelId);
  activeChannelRef.current = activeChannelId;
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const autoFollowRef = useRef(true);
  const bottomRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composerBackdropRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const strip = tabsRef.current;
    const tab = strip?.querySelector(".tab-item.active");
    if (!strip || !tab) return;
    const viewport = strip.getBoundingClientRect();
    const bounds = tab.getBoundingClientRect();
    if (bounds.left < viewport.left) strip.scrollLeft += bounds.left - viewport.left;
    else if (bounds.right > viewport.right) strip.scrollLeft += bounds.right - viewport.right;
  }, [activeChannelId, activeFileTabId, showSettings, showSidebar]);

  const botMap = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const mentionTokens = useMemo(() => bots.flatMap((b) => [b.id, b.name]), [bots]);
  const channelMap = useMemo(() => new Map(channels.map((c) => [c.id, c])), [channels]);
  const activeChannel = activeChannelId ? channelMap.get(activeChannelId) ?? null : null;

  const showToastMsg = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? "" : cur)), 2600);
  };

  const openChannelTab = (channelId: string) => {
    setShowSettings(false);
    setActiveFileTabId("");
    setOpenTabIds((prev) => (prev.includes(channelId) ? prev : [...prev, channelId]));
    activeChannelRef.current = channelId;
    setShowMentionMenu(false);
    setActiveChannelId(channelId);
  };

  const openFileInCenter = (bot: BotConfig, relPath: string, pin = false) => {
    const tabId = `file:${bot.id}:${relPath}`;
    const fileName = relPath.split("/").pop() || relPath;
    setShowSettings(false);
    setOpenFileTabs((prev) => {
      const existingIdx = prev.findIndex((t) => t.tabId === tabId);
      if (existingIdx !== -1) {
        if (pin && prev[existingIdx].isPreview) {
          return prev.map((t, i) => (i === existingIdx ? { ...t, isPreview: false } : t));
        }
        return prev;
      }
      const nextTab: OpenFileTab = {
        tabId,
        scope: "bot",
        botId: bot.id,
        botName: bot.name,
        relPath,
        fileName,
        isPreview: !pin,
        isDirty: false,
      };
      if (!pin) {
        const previewIdx = prev.findIndex((t) => t.isPreview && !t.isDirty);
        if (previewIdx !== -1) {
          const next = [...prev];
          next[previewIdx] = nextTab;
          return next;
        }
      }
      return [...prev, nextTab];
    });
    setActiveFileTabId(tabId);
  };

  const openChannelFileInCenter = (channel: ChannelRecord, relPath: string, pin = false) => {
    const tabId = `chfile:${channel.id}:${relPath}`;
    const fileName = relPath.split("/").pop() || relPath;
    setShowSettings(false);
    setOpenFileTabs((prev) => {
      const existingIdx = prev.findIndex((t) => t.tabId === tabId);
      if (existingIdx !== -1) {
        if (pin && prev[existingIdx].isPreview) {
          return prev.map((t, i) => (i === existingIdx ? { ...t, isPreview: false } : t));
        }
        return prev;
      }
      const nextTab: OpenFileTab = {
        tabId,
        scope: "channel",
        botId: "",
        botName: channel.name,
        channelId: channel.id,
        channelName: channel.name,
        relPath,
        fileName,
        isPreview: !pin,
        isDirty: false,
      };
      if (!pin) {
        const previewIdx = prev.findIndex((t) => t.isPreview && !t.isDirty);
        if (previewIdx !== -1) {
          const next = [...prev];
          next[previewIdx] = nextTab;
          return next;
        }
      }
      return [...prev, nextTab];
    });
    setActiveFileTabId(tabId);
  };

  const pinFileTab = (tabId: string) => {
    setOpenFileTabs((prev) =>
      prev.map((t) => (t.tabId === tabId ? { ...t, isPreview: false } : t))
    );
  };

  const setFileTabDirty = (tabId: string, dirty: boolean) => {
    setOpenFileTabs((prev) =>
      prev.map((t) =>
        t.tabId === tabId
          ? { ...t, isDirty: dirty, ...(dirty ? { isPreview: false } : {}) }
          : t
      )
    );
  };

  const closeFileTab = (tabId: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    setOpenFileTabs((prev) => {
      const next = prev.filter((t) => t.tabId !== tabId);
      if (activeFileTabId === tabId) {
        setActiveFileTabId(next[next.length - 1]?.tabId ?? "");
      }
      return next;
    });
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

  const activeFileTab = activeFileTabId
    ? openFileTabs.find((t) => t.tabId === activeFileTabId) ?? null
    : null;

  const refreshCore = async (forceRuntimeRefresh = false) => {
    try {
      const [bRes, cRes, rRes, aRes, sRes, mRes, oRes] = await Promise.all([
        api.listBots(),
        api.listChannels(),
        api.getRuntimesHealth(forceRuntimeRefresh),
        api.listPendingApprovals(),
        api.getSystemInfo(),
        api.listMcpServers(),
        api.listOffers({ status: "pending" }),
      ]);
      setBots(bRes.bots);
      setChannels(cRes.channels);
      setRuntimes(rRes.runtimes);
      setApprovals(aRes.approvals);
      setSystemInfo(sRes);
      setMcpServers(mRes.servers);
      setOffers(oRes.offers);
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
      } else if (ev.type === "session.busy") {
        setChannels((previous) => previous.map((channel) => channel.id === env.channelId && channel.session
          ? { ...channel, session: { ...channel.session, busy: ev.busy } } : channel));
      } else if (ev.type === "approval.requested") {
        setApprovals((prev) => [ev.approval, ...prev.filter((a) => a.id !== ev.approval.id)]);
      } else if (ev.type === "approval.resolved") {
        setApprovals((prev) => prev.filter((a) => a.id !== ev.approvalId));
      } else if (ev.type === "offer.created") {
        setOffers((prev) => [ev.offer, ...prev.filter((o) => o.id !== ev.offer.id)]);
      } else if (ev.type === "offer.resolved") {
        setOffers((prev) => prev.filter((o) => o.id !== ev.offer.id));
        if (ev.offer.status === "accepted") {
          void refreshCore();
          setAutomationsRefreshSignal((n) => n + 1);
        }
      } else if (ev.type === "item.created" || ev.type === "item.updated" || ev.type === "item.commented") {
        setItemsRefreshSignal((n) => n + 1);
      } else if (ev.type === "automation.updated" || ev.type === "automation.triggered") {
        setAutomationsRefreshSignal((n) => n + 1);
      }

      if (env.channelId !== activeChannelRef.current) return;

      if (ev.type === "message.created") {
        setMessages((prev) =>
          prev.some((m) => m.id === ev.message.id) ? prev : [...prev, ev.message]
        );
      } else if (ev.type === "message.suppressed") {
        setMessages((prev) => prev.filter((m) => m.id !== ev.messageId));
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

  const scrollToBottom = (smooth = false) => {
    const el = chatScrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  };

  useEffect(() => {
    autoFollowRef.current = true;
    setShowScrollBottom(false);
    if (!activeChannelId) {
      setMessages([]);
      return;
    }
    let current = true;
    api.listMessages(activeChannelId).then((res) => {
        if (!current || activeChannelRef.current !== activeChannelId) return;
        setMessages((previous) => {
          const snapshot = new Map(res.messages.map((message) => [message.id, message]));
          for (const message of previous.filter((item) => item.channelId === activeChannelId)) {
            if (!snapshot.has(message.id) || snapshot.get(message.id)?.status === "streaming") snapshot.set(message.id, message);
          }
          return [...snapshot.values()].sort((a, b) => a.id.localeCompare(b.id));
        });
        requestAnimationFrame(() => scrollToBottom(false));
      })
      .catch(() => {});
    return () => { current = false; };
  }, [activeChannelId]);

  useEffect(() => {
    if (!autoFollowRef.current) return;
    requestAnimationFrame(() => {
      if (autoFollowRef.current) {
        scrollToBottom(false);
      }
    });
  }, [messageRows, activeChannelId]);

  const handleChatScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distFromBottom <= 72;
    autoFollowRef.current = nearBottom;
    setShowScrollBottom(!nearBottom);
  };

  const handleSend = async () => {
    const text = draft.trim();
    if (!text || !activeChannelId || activeChannel?.session?.busy) return;
    setDraft("");
    setShowMentionMenu(false);
    autoFollowRef.current = true;
    setShowScrollBottom(false);
    requestAnimationFrame(() => scrollToBottom(true));
    try {
      await api.sendMessage(activeChannelId, text);
    } catch (err) {
      setDraft((current) => current || text);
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

  const isStreaming = activeChannel?.session?.busy ?? messages.some((m) => m.status === "streaming");
  const activeApprovals = approvals.filter((approval) => approval.channelId === activeChannelId);
  const activeDmBot =
    activeChannel?.type === "dm" ? botMap.get(activeChannel.memberBotIds[0]) ?? null : null;
  const activeRuntime = activeChannel?.session?.runtimeType;
  const createSession = async (botId: string, runtimeType: "codex-app" | "claude-sdk") => {
    setCreatingSession(true);
    try {
      const { channel } = await api.createBotSession(botId, { runtimeType });
      setChannels((current) => [channel, ...current.filter((item) => item.id !== channel.id)]);
      setSessionCreator(null);
      openChannelTab(channel.id);
    } catch (error) {
      showToastMsg(error instanceof Error ? error.message : String(error));
    } finally {
      setCreatingSession(false);
    }
  };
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
    <div className={`shell${showSidebar ? " sidebar-open" : ""}${window.__HAOAGENT_WINDOWS_TITLEBAR__ ? " windows-titlebar" : ""}`}>
      <header className="topbar">
        <div className="topbar-left">
          <img className="app-logo" src="./haoagent-logo.svg" width={26} height={22} alt="haoAgent" draggable={false} />
          <ApplicationMenu
            onCreateBot={() => setShowCreateBot(true)}
            onCreateGroup={() => setShowCreateGroup(true)}
            onToggleSidebar={() => setShowSidebar((v) => !v)}
            onToggleInspector={showSettings ? undefined : () => setShowInspector((v) => !v)}
          />
          <button
            className="chrome-button sidebar-toggle"
            onClick={() => setShowSidebar((v) => !v)}
            aria-label="切换左侧栏"
            aria-expanded={showSidebar}
            title="切换左侧栏"
          >
            <IconSidebarLeft size={17} />
          </button>
        </div>

        <div className="tabs-strip" ref={tabsRef} role="group" aria-label="工作区标签">
          {openTabIds.map((id) => {
            const ch = channelMap.get(id);
            if (!ch) return null;
            const dmBot = ch.type === "dm" ? botMap.get(ch.memberBotIds[0]) : null;
            const title = dmBot && !ch.session?.primary ? `${dmBot.name} · ${ch.name}` : dmBot?.name || ch.name;
            const active = !showSettings && !activeFileTabId && activeChannelId === id;
            return (
              <div key={id} className={`tab-item ${active ? "active" : ""}`}>
                <button className="tab-select" aria-pressed={active} title={title} onClick={() => openChannelTab(id)}>
                  {ch.type === "group" ? <IconHash size={14} /> : <IconBot size={14} />}
                  <span className="tab-label">{title}</span>
                </button>
                <button className="tab-close" aria-label={`关闭 ${title}`} onClick={(e) => closeChannelTab(id, e)}>
                  <IconClose size={12} />
                </button>
              </div>
            );
          })}
          {openFileTabs.map((ft) => {
            const active = !showSettings && activeFileTabId === ft.tabId;
            return (
              <div key={ft.tabId} className={`tab-item file-tab ${ft.isPreview ? "preview" : ""} ${active ? "active" : ""}`}>
                <button
                  className="tab-select"
                  aria-pressed={active}
                  title={`${ft.botId}/${ft.relPath}${ft.isPreview ? "（预览标签，双击固定）" : ""}`}
                  onClick={() => {
                    setShowSettings(false);
                    setActiveFileTabId(ft.tabId);
                  }}
                  onDoubleClick={() => pinFileTab(ft.tabId)}
                >
                  <IconFile size={14} />
                  <span className="tab-label">{ft.fileName}</span>
                  {ft.isDirty && <span className="file-dirty-dot" />}
                </button>
                <button className="tab-close" aria-label={`关闭 ${ft.fileName}`} onClick={(e) => closeFileTab(ft.tabId, e)}>
                  <IconClose size={12} />
                </button>
              </div>
            );
          })}
        </div>
        <button className="chrome-button tab-add" aria-label="创建新 Bot" title="创建新 Bot" onClick={() => setShowCreateBot(true)}>
          <IconPlus size={15} />
        </button>
        <div className="topbar-drag-space" />
        {!showSettings && (
          <button
            className="chrome-button inspector-toggle"
            onClick={() => setShowInspector((v) => !v)}
            aria-label="切换右侧检查器"
            aria-expanded={showInspector}
            title="切换右侧检查器"
          >
            <IconSidebarRight size={16} />
          </button>
        )}
      </header>

      {/* 2. Middle 4-Column Body */}
      <div className="workspace-body">
        {/* Far-Left Activity Rail */}
        <nav className="rail">
          <div className="rail-top">
            <button
              className={`rail-btn ${!showSettings ? "active" : ""}`}
              title="haoAgent 工作台"
              onClick={() => {
                setShowSettings(false);
                setShowSidebar(true);
              }}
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
                else openChannelTab(approvals[0].channelId);
              }}
            >
              <IconBell size={16} />
              {approvals.length > 0 && <span className="rail-badge" />}
            </button>
            <button
              className={`rail-btn ${showSettings && (settingsTab === "runtimes" || settingsTab === "mcp") ? "active" : ""}`}
              title="本机智能体与 MCP 服务器"
              onClick={() => {
                setSettingsTab("runtimes");
                setShowSettings(true);
              }}
            >
              <IconPlug size={16} />
            </button>
          </div>
          <div className="rail-bottom">
            <button
              className={`rail-btn ${showSettings ? "active" : ""}`}
              title="设置（智能体 / MCP / Bots / 路径）"
              onClick={() => setShowSettings((v) => !v)}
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
                <IconSearch size={16} />
                <input
                  aria-label="搜索侧栏"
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
                      const dmId = `ch_dm_${bot.id}`;
                      const sessions = dmChannels.filter((channel) => channel.id !== dmId && channel.memberBotIds[0] === bot.id);
                      const isActive = activeChannelId === dmId;
                      return (
                        <div key={bot.id} className="bot-session-list">
                        <div className="bot-section-heading">
                        <button
                          className={`bot-row ${isActive ? "active" : ""}`}
                          onClick={() => openChannelTab(dmId)}
                        >
                          <BotAvatar value={bot.avatar} />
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
                        <button className="icon-btn session-add" aria-label={`为 ${bot.name} 新建会话`}
                          title="新建会话" aria-expanded={sessionCreator === bot.id}
                          onClick={() => setSessionCreator((current) => current === bot.id ? null : bot.id)}>
                          <IconPlus size={14} />
                        </button>
                        </div>
                        {sessionCreator === bot.id && <div className="session-create-actions" aria-label="选择会话代理">
                          <button className="btn xs" disabled={creatingSession} onClick={() => void createSession(bot.id, "codex-app")}>Codex</button>
                          <button className="btn xs" disabled={creatingSession} onClick={() => void createSession(bot.id, "claude-sdk")}>Claude Code</button>
                        </div>}
                        {sessions.map((channel) => <button key={channel.id}
                          className={`bot-session-row ${channel.id === activeChannelId ? "active" : ""}`}
                          aria-pressed={channel.id === activeChannelId} onClick={() => openChannelTab(channel.id)}>
                          <IconBot size={12} /> <span>{channel.name}</span>
                          {channel.session?.busy && <span className="session-busy-dot" title="运行中" />}
                        </button>)}
                        </div>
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
          {showSettings ? (
            <SettingsPage
              activeTab={settingsTab}
              initialBotId={settingsBotId}
              onTabChange={setSettingsTab}
              onClose={() => setShowSettings(false)}
              systemInfo={systemInfo}
              runtimes={runtimes}
              mcpServers={mcpServers}
              bots={bots}
              onRefresh={refreshCore}
              onOpenCreateBot={() => setShowCreateBot(true)}
              onBotDeleted={(botId) => {
                const dmId = `ch_dm_${botId}`;
                setOpenTabIds((prev) => prev.filter((x) => x !== dmId));
                setOpenFileTabs((prev) => prev.filter((t) => t.botId !== botId));
                if (activeChannelId === dmId) setActiveChannelId("");
                if (activeFileTab?.botId === botId) setActiveFileTabId("");
              }}
              onToast={showToastMsg}
            />
          ) : activeFileTab ? (
            <FileEditorPane
              tab={activeFileTab}
              onClose={() => closeFileTab(activeFileTab.tabId)}
              onDirtyChange={setFileTabDirty}
              onPinTab={pinFileTab}
              onSaved={refreshCore}
              onToast={showToastMsg}
            />
          ) : (
            <>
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

          {activeApprovals.length > 0 && (
            <div className="approval-strip">
              {activeApprovals.map((apr) => {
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

          {offers.length > 0 && (
            <div className="approval-strip" style={{ background: "#eff6ff", borderColor: "#bfdbfe" }}>
              {offers.map((ofr) => {
                const b = botMap.get(ofr.botId);
                const opts = Array.isArray(ofr.payload.options)
                  ? (ofr.payload.options as string[])
                  : [];
                return (
                  <div key={ofr.id} className="approval-row">
                    <div style={{ flex: 1 }}>
                      <strong>{b?.name || ofr.botId}</strong> 提议（{ofr.kind}）：
                      <strong>{ofr.title}</strong>
                      {ofr.summary && (
                        <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>
                          {ofr.summary}
                        </div>
                      )}
                    </div>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {ofr.kind === "human_decision" && opts.length > 0 ? (
                        opts.map((opt) => (
                          <button
                            key={opt}
                            className="btn primary xs"
                            onClick={async () => {
                              await api.decideOffer(ofr.id, "accept", { selectedOption: opt });
                              showToastMsg(`已选择：${opt}`);
                            }}
                          >
                            {opt}
                          </button>
                        ))
                      ) : (
                        <button
                          className="btn primary xs"
                          onClick={async () => {
                            try {
                              await api.decideOffer(ofr.id, "accept");
                              await refreshCore();
                              setAutomationsRefreshSignal((n) => n + 1);
                              showToastMsg(`已执行提议：${ofr.title}`);
                            } catch (err) {
                              showToastMsg(err instanceof Error ? err.message : String(err));
                            }
                          }}
                        >
                          一键确认执行
                        </button>
                      )}
                      <button
                        className="btn xs"
                        onClick={async () => {
                          await api.decideOffer(ofr.id, "reject");
                          showToastMsg("已拒绝该提议");
                        }}
                      >
                        拒绝
                      </button>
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
              <div
                ref={chatScrollRef}
                className="canvas-scroll"
                onScroll={handleChatScroll}
              >
                {messages.length === 0 ? (
                  <div className="welcome-center">
                    {activeChannel.type === "group" ? (
                      <div className="avatar lg group">
                        <IconHash size={24} />
                      </div>
                    ) : (
                      <BotAvatar value={activeDmBot?.avatar} size="lg" />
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
                            <div className="msg-user-bubble">
                              {renderTextWithMentions(m.content, mentionTokens, "pill")}
                            </div>
                          </div>
                        );
                      }
                      const sender = m.senderBotId ? botMap.get(m.senderBotId) : null;
                      const target = m.targetBotId ? botMap.get(m.targetBotId) : null;
                      return (
                        <div key={m.id} className="msg-row bot">
                          <div className="msg-bot-wrap">
                            <BotAvatar value={sender?.avatar} size="sm" />
                            <div className="msg-bot-body">
                              <div className="msg-bot-head">
                                <span className="msg-bot-name">
                                  {sender?.name || m.senderBotId}
                                </span>
                                {sender && <span className="pill-tag">{sender.runtimeType}</span>}
                                {target && (
                                  <span className="mention-tag">→ @{target.name}</span>
                                )}
                                {m.status === "streaming" && (
                                  <span className="pill-tag">正在处理...</span>
                                )}
                                {m.status === "cancelled" && (
                                  <span className="pill-tag">已停止</span>
                                )}
                              </div>
                              <ActivityTrace
                                messageId={m.id}
                                status={m.status}
                                thought={m.thought}
                                toolCalls={m.toolCalls}
                                hasContent={Boolean(m.content && m.content.trim())}
                              />
                              <div className="msg-bot-text">
                                {m.content ? (
                                  <MarkdownContent
                                    content={m.content}
                                    mentionTokens={mentionTokens}
                                  />
                                ) : m.status === "streaming" ? (
                                  <span className="streaming-dots">思考中...</span>
                                ) : null}
                              </div>
                              {m.attachments && m.attachments.length > 0 && (
                                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
                                  {m.attachments.map((att, idx) => (
                                    <button
                                      key={`${att.path}-${idx}`}
                                      type="button"
                                      className="btn xs"
                                      style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
                                      title={`点击预览 ${att.path}`}
                                      onClick={() => {
                                        if (activeChannel.type === "group") {
                                          void openChannelFileInCenter(activeChannel, att.path, true);
                                        } else if (activeDmBot) {
                                          void openFileInCenter(activeDmBot, att.path, true);
                                        }
                                      }}
                                    >
                                      <IconFile size={12} /> {att.name || att.path}
                                    </button>
                                  ))}
                                </div>
                              )}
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
                {showScrollBottom && messages.length > 0 && (
                  <button
                    type="button"
                    className="scroll-bottom-btn"
                    title="回到底部"
                    onClick={() => {
                      autoFollowRef.current = true;
                      setShowScrollBottom(false);
                      scrollToBottom(true);
                    }}
                  >
                    <IconArrowDown size={15} />
                  </button>
                )}

                {showMentionMenu && activeChannel.type === "group" && activeGroupBots.length > 0 && (
                  <div className="mention-menu">
                    {activeGroupBots.map((b) => (
                      <button
                        key={b.id}
                        className="mention-item"
                        onClick={() => insertMention(b.id)}
                      >
                        <BotAvatar value={b.avatar} size="xs" />
                        <span style={{ fontWeight: 500, flex: 1 }}>{b.name}</span>
                        <span className="pill-tag">{b.runtimeType}</span>
                      </button>
                    ))}
                  </div>
                )}

                <div className="composer-card">
                  <div className="composer-input-wrap">
                    <div
                      ref={composerBackdropRef}
                      className="composer-backdrop"
                      aria-hidden="true"
                    >
                      {draft ? (
                        <>
                          {renderTextWithMentions(draft, mentionTokens, "inline")}
                          {draft.endsWith("\n") ? "\u200b" : null}
                        </>
                      ) : null}
                    </div>
                    <textarea
                      ref={textareaRef}
                      rows={2}
                      placeholder="随心输入，@ 提及 bots，Enter 发送 / Shift+Enter 换行"
                      value={draft}
                      onScroll={(e) => {
                        if (composerBackdropRef.current) {
                          composerBackdropRef.current.scrollTop = e.currentTarget.scrollTop;
                        }
                      }}
                      onChange={(e) => {
                        const val = e.target.value;
                        setDraft(val);
                        if (composerBackdropRef.current) {
                          composerBackdropRef.current.scrollTop = e.currentTarget.scrollTop;
                        }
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
                          return;
                        }
                        if (
                          (e.key === "Backspace" || e.key === "Delete") &&
                          !e.ctrlKey &&
                          !e.metaKey &&
                          !e.altKey
                        ) {
                          const el = e.currentTarget;
                          const selStart = el.selectionStart;
                          const selEnd = el.selectionEnd;
                          if (selStart === selEnd) {
                            const regex = buildMentionRegex(mentionTokens);
                            if (regex) {
                              let match: RegExpExecArray | null;
                              while ((match = regex.exec(draft)) !== null) {
                                const mStart = match.index;
                                const mEnd = match.index + match[0].length;
                                const hasTrailSpace = draft[mEnd] === " ";
                                if (e.key === "Backspace") {
                                  if (
                                    (selStart > mStart && selStart <= mEnd) ||
                                    (hasTrailSpace && selStart === mEnd + 1)
                                  ) {
                                    e.preventDefault();
                                    const cutEnd =
                                      hasTrailSpace && selStart === mEnd + 1 ? mEnd + 1 : mEnd;
                                    const nextDraft = draft.slice(0, mStart) + draft.slice(cutEnd);
                                    setDraft(nextDraft);
                                    if (!nextDraft.includes("@")) setShowMentionMenu(false);
                                    requestAnimationFrame(() => {
                                      el.setSelectionRange(mStart, mStart);
                                    });
                                    return;
                                  }
                                } else if (e.key === "Delete") {
                                  if (selStart >= mStart && selStart < mEnd) {
                                    e.preventDefault();
                                    const cutEnd = hasTrailSpace ? mEnd + 1 : mEnd;
                                    const nextDraft = draft.slice(0, mStart) + draft.slice(cutEnd);
                                    setDraft(nextDraft);
                                    if (!nextDraft.includes("@")) setShowMentionMenu(false);
                                    requestAnimationFrame(() => {
                                      el.setSelectionRange(mStart, mStart);
                                    });
                                    return;
                                  }
                                }
                              }
                            }
                          }
                        }
                      }}
                    />
                  </div>
                  <div className="composer-toolbar">
                    <div className="composer-left">
                      {activeDmBot && activeRuntime === activeDmBot.runtimeType ? (
                        <ModelPicker
                          key={activeDmBot.id}
                          bot={activeDmBot}
                          runtime={runtimes.find((r) => r.type === activeDmBot.runtimeType)}
                          onSelect={async (patch) => {
                            await api.updateBot(activeDmBot.id, {
                              runtimeConfig: {
                                ...activeDmBot.runtimeConfig,
                                model: patch.model,
                                reasoningEffort: patch.reasoningEffort,
                              },
                            });
                            await refreshCore();
                            const modelText = patch.model || "本机 CLI 默认";
                            const effText = patch.reasoningEffort ? ` · ${patch.reasoningEffort}` : "";
                            showToastMsg(`已切换模型：${modelText}${effText}`);
                          }}
                        />
                      ) : (
                        <>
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
                          <button
                            type="button"
                            className="runtime-chip"
                            title="查看群聊成员与配置"
                            onClick={() => {
                              setShowInspector(true);
                              setInspectorTab("overview");
                            }}
                          >
                            <span className="runtime-chip-label">
                              群聊 · {activeGroupBots.length} Bots
                            </span>
                            <IconChevronDown size={12} className="runtime-chip-chevron" />
                          </button>
                        </>
                      )}
                    </div>
                    <div className="composer-right">
                      {activeChannel.session && <SessionPermissions key={activeChannel.id}
                        session={activeChannel.session} runtime={runtimes.find((item) => item.type === activeRuntime)}
                        onError={showToastMsg} onSelect={async (policy) => {
                          const { channel } = await api.updateSessionPermissions(activeChannel.id, policy);
                          setChannels((current) => current.map((item) => item.id === channel.id && item.session && channel.session
                            ? { ...item, session: { ...item.session, approvalPolicy: channel.session.approvalPolicy } } : item));
                        }} />}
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
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                    <span>
                      <IconBot size={12} /> {activeChannel.session?.primary ? activeDmBot?.name || activeChannel.name : activeChannel.name}
                    </span>
                    {activeDmBot ? <button type="button" className="btn-link" onClick={() => {
                      setShowSidebar(true);
                      setBotsOpen(true);
                      setSessionCreator(activeDmBot.id);
                    }}>新建会话</button> : <button
                      type="button"
                      className="btn-link"
                      style={{ fontSize: 11.5, color: "var(--muted)" }}
                      title="归档当前底层会话并重读最新 SOUL.md / MEMORY.md 开启干净新对话"
                      onClick={async () => {
                        try {
                          await api.resetChannelSession(activeChannel.id, "用户手动开启新对话");
                          showToastMsg("已开启新对话，下轮将载入最新人设与记忆");
                        } catch (err) {
                          showToastMsg(err instanceof Error ? err.message : String(err));
                        }
                      }}
                    >
                      新对话
                    </button>}
                  </span>
                  <button
                    type="button"
                    className="btn-link mono"
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      fontSize: 11.5,
                      color: "var(--muted)",
                      padding: "1px 4px",
                    }}
                    title="点击查看工作区文件"
                    onClick={() => {
                      setShowInspector(true);
                      setInspectorTab("files");
                    }}
                  >
                    <IconFolder size={12} />{" "}
                    {activeChannel.workspaceRoot ||
                      (activeChannel.type === "group" && systemInfo?.groupsDir
                        ? `${systemInfo.groupsDir}\\${activeChannel.id}\\workspace`
                        : activeDmBot?.workspaceRoot ||
                          systemInfo?.settings.defaultWorkspaceRoot ||
                          (activeDmBot && systemInfo?.botsDir
                            ? `${systemInfo.botsDir}\\${activeDmBot.id}\\workspace`
                            : "独立默认工作区"))}
                  </button>
                </div>
              </div>
            </>
          )}
            </>
          )}
        </main>

        {/* Right Inspector Panel */}
        {showInspector && !showSettings && (
          <Inspector
            activeTab={inspectorTab}
            onTabChange={setInspectorTab}
            activeChannel={activeChannel}
            channels={channels}
            bots={bots}
            runtimes={runtimes}
            mcpServers={mcpServers}
            systemInfo={systemInfo}
            developerMode={systemInfo?.settings.developerMode ?? false}
            activeFilePath={activeFileTab?.relPath}
            itemsRefreshSignal={itemsRefreshSignal}
            automationsRefreshSignal={automationsRefreshSignal}
            onRefresh={refreshCore}
            onOpenSettings={(tab, botId) => {
              setSettingsBotId(botId || "");
              setSettingsTab(tab);
              setShowSettings(true);
            }}
            onOpenChannel={openChannelTab}
            onOpenFile={openFileInCenter}
            onOpenChannelFile={openChannelFileInCenter}
            onChannelDeleted={(id) => {
              setOpenTabIds((prev) => prev.filter((x) => x !== id));
              setOpenFileTabs((prev) => prev.filter((t) => t.channelId !== id));
              if (activeChannelId === id) setActiveChannelId("");
              if (activeFileTab?.channelId === id) setActiveFileTabId("");
            }}
            onBotDeleted={(botId) => {
              const dmId = `ch_dm_${botId}`;
              setOpenTabIds((prev) => prev.filter((x) => x !== dmId));
              setOpenFileTabs((prev) => prev.filter((t) => t.botId !== botId));
              if (activeChannelId === dmId) setActiveChannelId("");
              if (activeFileTab?.botId === botId) setActiveFileTabId("");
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
          developerMode={systemInfo?.settings.developerMode ?? false}
          botsDir={systemInfo?.botsDir}
          hasExistingBots={bots.length > 0}
          onClose={() => setShowCreateBot(false)}
          onSubmit={async (input) => {
            const res = await api.createBot(input);
            await refreshCore();
            openChannelTab(`ch_dm_${res.bot.id}`);
            showToastMsg(`已创建 Bot「${res.bot.name}」(@${res.bot.id})`);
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
