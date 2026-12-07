import { BotAvatar } from "./BotAvatar.js";
import React, { useEffect, useMemo, useState } from "react";
import type {
  BotConfig,
  BotFileNode,
  ChannelRecord,
  GlobalMcpServerRecord,
  MemoryItem,
  RuntimeHealthInfo,
  SystemInfoResponse,
} from "@haoagent/shared";
import { api } from "../api.js";
import { AutomationsPanel } from "./AutomationsPanel.js";
import { WorkItemsPanel } from "./WorkItemsPanel.js";
import {
  IconBrain,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconFile,
  IconFolder,
  IconHash,
  IconHome,
  IconPlug,
  IconRefresh,
  IconSettings,
  IconTrash,
} from "../icons.js";

export type InspectorTab = "overview" | "items" | "automations" | "connectors" | "memory" | "files";

const APPROVAL_LABELS: Record<BotConfig["approvalPolicy"], string> = {
  "auto-safe": "常规放行 · 危险确认",
  "ask-all": "全部写入与命令确认",
  "full-auto": "全自动放行",
};

const RUNTIME_LABELS: Record<string, string> = {
  "claude-sdk": "Claude Code",
  "codex-app": "OpenAI Codex",
  acp: "ACP 智能体",
  mock: "Mock 模拟器",
};

function filterFileTree(nodes: BotFileNode[], query: string): BotFileNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return nodes;
  const out: BotFileNode[] = [];
  for (const node of nodes) {
    if (node.type === "dir") {
      const filteredChildren = filterFileTree(node.children ?? [], q);
      if (node.name.toLowerCase().includes(q) || filteredChildren.length > 0) {
        out.push({ ...node, children: filteredChildren });
      }
    } else if (node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q)) {
      out.push(node);
    }
  }
  return out;
}

export function Inspector(props: {
  activeTab: InspectorTab;
  onTabChange: (t: InspectorTab) => void;
  activeChannel: ChannelRecord | null;
  channels: ChannelRecord[];
  bots: BotConfig[];
  runtimes: RuntimeHealthInfo[];
  mcpServers: GlobalMcpServerRecord[];
  systemInfo: SystemInfoResponse | null;
  developerMode?: boolean;
  activeFilePath?: string;
  itemsRefreshSignal?: number;
  automationsRefreshSignal?: number;
  onRefresh: () => Promise<void>;
  onOpenSettings?: (tab: "runtimes" | "mcp" | "bots" | "storage", botId?: string) => void;
  onOpenChannel?: (channelId: string) => void;
  onOpenFile?: (bot: BotConfig, relPath: string, pin?: boolean) => void;
  onOpenChannelFile?: (channel: ChannelRecord, relPath: string, pin?: boolean) => void;
  onChannelDeleted: (channelId: string) => void;
  onBotDeleted: (botId: string) => void;
  onToast: (msg: string) => void;
}) {
  const botMap = useMemo(() => new Map(props.bots.map((b) => [b.id, b])), [props.bots]);
  const isGroup = props.activeChannel?.type === "group";

  const defaultBotId =
    props.activeChannel?.type === "dm"
      ? props.activeChannel.memberBotIds[0] ?? ""
      : props.activeChannel?.masterBotId ??
        props.activeChannel?.memberBotIds[0] ??
        props.bots[0]?.id ??
        "";

  const [inspectedBotId, setInspectedBotId] = useState(defaultBotId);
  useEffect(() => {
    setInspectedBotId(defaultBotId);
  }, [defaultBotId]);

  const bot = inspectedBotId ? botMap.get(inspectedBotId) ?? null : null;

  // 记忆
  const [memoryRaw, setMemoryRaw] = useState("");
  const [memoryItems, setMemoryItems] = useState<MemoryItem[]>([]);
  const [memoryCount, setMemoryCount] = useState(0);

  // 文件树（群聊模式默认浏览群共享工作区，也可切到单个 Bot 目录）
  const [fileScope, setFileScope] = useState<"group" | "bot">(isGroup ? "group" : "bot");
  const [fileTree, setFileTree] = useState<BotFileNode[]>([]);
  const [fileDirPath, setFileDirPath] = useState("");
  const [fileFilter, setFileFilter] = useState("");
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({ workspace: true });

  useEffect(() => {
    setFileScope(isGroup ? "group" : "bot");
  }, [isGroup, props.activeChannel?.id]);

  // 群聊快速编辑（仅展开时显示）
  const [editingGroup, setEditingGroup] = useState(false);
  const [groupName, setGroupName] = useState("");
  const [groupWorkspace, setGroupWorkspace] = useState("");

  useEffect(() => {
    if (isGroup && props.activeChannel) {
      setGroupName(props.activeChannel.name);
      setGroupWorkspace(props.activeChannel.workspaceRoot);
      setEditingGroup(false);
    }
  }, [isGroup, props.activeChannel?.id, props.activeChannel?.workspaceRoot]);

  const loadMemory = async (botId: string) => {
    if (!botId) return;
    try {
      const res = await api.getBotMemory(botId);
      setMemoryRaw(res.raw);
      setMemoryItems(res.items);
      setMemoryCount(res.items.length);
    } catch {
      setMemoryRaw("");
      setMemoryItems([]);
      setMemoryCount(0);
    }
  };

  const loadFiles = async () => {
    if (isGroup && fileScope === "group" && props.activeChannel) {
      try {
        const res = await api.listChannelFiles(props.activeChannel.id);
        setFileTree(res.tree ?? []);
        setFileDirPath(res.workspaceDir || res.dir || "");
      } catch {
        setFileTree([]);
        setFileDirPath("");
      }
      return;
    }
    if (!inspectedBotId) {
      setFileTree([]);
      setFileDirPath("");
      return;
    }
    try {
      const res = await api.listBotFiles(inspectedBotId);
      setFileTree(res.tree ?? []);
      setFileDirPath(res.dir || "");
    } catch {
      setFileTree([]);
      setFileDirPath("");
    }
  };

  useEffect(() => {
    if (inspectedBotId) {
      void loadMemory(inspectedBotId);
    }
    if (props.activeTab === "files") {
      void loadFiles();
    }
  }, [props.activeTab, inspectedBotId, isGroup, fileScope, props.activeChannel?.id]);

  const copyText = async (text: string, label = "已复制") => {
    try {
      await navigator.clipboard.writeText(text);
      props.onToast(label);
    } catch {
      props.onToast("复制失败");
    }
  };

  const toggleGroupMember = async (botId: string) => {
    if (!props.activeChannel || !isGroup) return;
    const current = props.activeChannel.memberBotIds;
    const exists = current.includes(botId);
    const next = exists ? current.filter((x) => x !== botId) : [...current, botId];
    if (next.length === 0) {
      props.onToast("协作群聊至少保留 1 个 Bot");
      return;
    }
    await api.updateChannel(props.activeChannel.id, { memberBotIds: next });
    await props.onRefresh();
    props.onToast(exists ? "已移出群聊" : "已拉入群聊");
  };

  const toggleDir = (dirPath: string) => {
    setExpandedDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }));
  };

  const filteredTree = useMemo(
    () => filterFileTree(fileTree, fileFilter),
    [fileTree, fileFilter]
  );

  const renderTreeNodes = (nodes: BotFileNode[], depth = 0): React.ReactNode => {
    return nodes.map((node) => {
      const isDir = node.type === "dir";
      const isExpanded = Boolean(fileFilter.trim()) || Boolean(expandedDirs[node.path]);
      const isActive = !isDir && props.activeFilePath === node.path;
      return (
        <div key={node.path}>
          <button
            type="button"
            className={`file-tree-row ${isActive ? "active" : ""}`}
            style={{ paddingLeft: 8 + depth * 14 }}
            onClick={() => {
              if (isDir) {
                toggleDir(node.path);
              } else if (isGroup && fileScope === "group" && props.activeChannel) {
                props.onOpenChannelFile?.(props.activeChannel, node.path, false);
              } else if (bot) {
                props.onOpenFile?.(bot, node.path, false);
              }
            }}
            onDoubleClick={() => {
              if (isDir) return;
              if (isGroup && fileScope === "group" && props.activeChannel) {
                props.onOpenChannelFile?.(props.activeChannel, node.path, true);
              } else if (bot) {
                props.onOpenFile?.(bot, node.path, true);
              }
            }}
          >
            <span className="file-tree-chevron">
              {isDir ? (
                isExpanded ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />
              ) : null}
            </span>
            {isDir ? <IconFolder size={13} /> : <IconFile size={13} />}
            <span className="file-tree-name">{node.name}</span>
          </button>
          {isDir && isExpanded && node.children && node.children.length > 0 && (
            <div>{renderTreeNodes(node.children, depth + 1)}</div>
          )}
        </div>
      );
    });
  };

  const groupEffectiveWorkspace =
    isGroup && props.activeChannel
      ? props.activeChannel.workspaceRoot ||
        (props.systemInfo?.groupsDir
          ? `${props.systemInfo.groupsDir}\\${props.activeChannel.id}\\workspace`
          : "群聊共享工作区")
      : "";

  const dmSession = props.activeChannel?.session;
  const botEffectiveWorkspace = bot
    ? props.activeChannel?.workspaceRoot || bot.workspaceRoot ||
      props.systemInfo?.settings.defaultWorkspaceRoot ||
      (props.systemInfo?.botsDir
        ? `${props.systemInfo.botsDir}\\${bot.id}\\workspace`
        : "独立默认工作区")
    : "";

  const joinedGroups = bot
    ? props.channels.filter((c) => c.type === "group" && c.memberBotIds.includes(bot.id))
    : [];

  const enabledGlobalMcps = props.mcpServers.filter((s) => s.enabled);

  return (
    <aside className="inspector">
      <div className="inspector-tabs">
        <button
          className={`ins-tab ${props.activeTab === "overview" ? "active" : ""}`}
          onClick={() => props.onTabChange("overview")}
        >
          <IconHome size={13} /> 概览
        </button>
        <button
          className={`ins-tab ${props.activeTab === "items" ? "active" : ""}`}
          onClick={() => props.onTabChange("items")}
        >
          <IconCheck size={13} /> 事项
        </button>
        <button
          className={`ins-tab ${props.activeTab === "automations" ? "active" : ""}`}
          onClick={() => props.onTabChange("automations")}
        >
          <IconRefresh size={13} /> 自动
        </button>
        <button
          className={`ins-tab ${props.activeTab === "connectors" ? "active" : ""}`}
          onClick={() => props.onTabChange("connectors")}
        >
          <IconPlug size={13} /> 连接
        </button>
        <button
          className={`ins-tab ${props.activeTab === "memory" ? "active" : ""}`}
          onClick={() => props.onTabChange("memory")}
        >
          <IconBrain size={13} /> 记忆
        </button>
        <button
          className={`ins-tab ${props.activeTab === "files" ? "active" : ""}`}
          onClick={() => props.onTabChange("files")}
        >
          <IconFolder size={13} /> 文件
        </button>
      </div>

      <div className="inspector-body">
        {/* ── 概览：只读状态看板 ── */}
        {props.activeTab === "overview" && (
          <>
            {isGroup && props.activeChannel ? (
              <div className="ins-section">
                <div className="overview-hero">
                  <span className="avatar group" style={{ width: 36, height: 36 }}>
                    <IconHash size={17} />
                  </span>
                  <div className="overview-hero-meta">
                    <div className="overview-hero-name">{props.activeChannel.name}</div>
                    <div className="overview-hero-id">
                      协作群聊 · {props.activeChannel.memberBotIds.length} 名成员
                    </div>
                  </div>
                  <button
                    className="icon-btn"
                    title="编辑群聊信息"
                    onClick={() => setEditingGroup((v) => !v)}
                  >
                    <IconSettings size={14} />
                  </button>
                </div>

                {editingGroup ? (
                  <div className="overview-card" style={{ gap: 10 }}>
                    <div className="field">
                      <label>群聊名称</label>
                      <input value={groupName} onChange={(e) => setGroupName(e.target.value)} />
                    </div>
                    <div className="field">
                      <label>共享工作区</label>
                      <input
                        value={groupWorkspace}
                        onChange={(e) => setGroupWorkspace(e.target.value)}
                        placeholder="留空自动使用该群专属工作区 (~/.haoagent/groups/<群ID>/workspace)"
                      />
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        className="btn primary sm"
                        style={{ flex: 1 }}
                        onClick={async () => {
                          await api.updateChannel(props.activeChannel!.id, {
                            name: groupName.trim() || props.activeChannel!.name,
                            workspaceRoot: groupWorkspace.trim(),
                          });
                          await props.onRefresh();
                          setEditingGroup(false);
                          props.onToast("群聊信息已保存");
                        }}
                      >
                        保存
                      </button>
                      <button
                        className="btn danger sm"
                        onClick={async () => {
                          const id = props.activeChannel!.id;
                          await api.deleteChannel(id);
                          props.onChannelDeleted(id);
                          await props.onRefresh();
                          props.onToast("已删除该协作群聊");
                        }}
                      >
                        <IconTrash size={13} />
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="overview-card">
                    <div className="overview-kv">
                      <span className="overview-k">共享工作区</span>
                      <button
                        type="button"
                        className="overview-path-btn mono"
                        title={`点击复制：${groupEffectiveWorkspace}`}
                        onClick={() => void copyText(groupEffectiveWorkspace, "已复制群共享工作区路径")}
                      >
                        {groupEffectiveWorkspace}
                      </button>
                    </div>
                    <div className="overview-kv">
                      <span className="overview-k">主控协调</span>
                      <span className="overview-v">
                        {props.activeChannel.masterBotId
                          ? botMap.get(props.activeChannel.masterBotId)?.name ||
                            props.activeChannel.masterBotId
                          : "未指定"}
                      </span>
                    </div>
                  </div>
                )}

                {/* 群聊核心文件与聊天归档 */}
                <div className="overview-card">
                  <div className="ins-row-between">
                    <span className="ins-title" style={{ margin: 0 }}>
                      群工作区与记录
                    </span>
                    <button
                      className="btn-link"
                      onClick={() => {
                        setFileScope("group");
                        props.onTabChange("files");
                      }}
                    >
                      浏览文件
                    </button>
                  </div>
                  <div className="overview-file-chips">
                    {["README.md", "group.json", "transcript.jsonl"].map((f) => (
                      <button
                        key={f}
                        type="button"
                        className="overview-file-chip mono"
                        onClick={() => props.onOpenChannelFile?.(props.activeChannel!, f)}
                      >
                        <IconFile size={11} /> {f}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="ins-title" style={{ marginTop: 4 }}>
                  群成员（勾选拉入或移出）
                </div>
                <div className="member-toggle-list">
                  {props.bots.map((b) => {
                    const inGroup = props.activeChannel!.memberBotIds.includes(b.id);
                    return (
                      <button
                        key={b.id}
                        type="button"
                        className={`member-toggle-row ${inGroup ? "in" : ""}`}
                        onClick={() => void toggleGroupMember(b.id)}
                      >
                        <span className={`check-box ${inGroup ? "checked" : ""}`}>
                          {inGroup && <IconCheck size={11} />}
                        </span>
                        <BotAvatar value={b.avatar} size="xs" />
                        <span className="member-toggle-name">{b.name}</span>
                        <span className="pill-tag">
                          {b.runtimeConfig.model || RUNTIME_LABELS[b.runtimeType] || b.runtimeType}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : bot ? (
              <div className="ins-section">
                {/* 身份摘要卡 */}
                <div className="overview-hero">
                  <BotAvatar value={bot.avatar} />
                  <div className="overview-hero-meta">
                    <div className="overview-hero-name">
                      <span>{bot.name}</span>
                      <span className={`status-pill ${bot.status === "busy" ? "ok" : "muted"}`}>
                        {bot.status === "busy" ? "运行中" : "空闲"}
                      </span>
                    </div>
                    <div className="overview-hero-id mono">@{bot.id}</div>
                  </div>
                  <button
                    className="icon-btn"
                    title="在设置页编辑此 Bot"
                    onClick={() => props.onOpenSettings?.("bots", bot.id)}
                  >
                    <IconSettings size={14} />
                  </button>
                </div>

                <div className="overview-role">{bot.role}</div>

                {/* 运行配置摘要 */}
                <div className="overview-card">
                  <div className="overview-kv">
                    <span className="overview-k">智能体</span>
                    <span className="overview-v">
                      {RUNTIME_LABELS[dmSession?.runtimeType ?? bot.runtimeType] || dmSession?.runtimeType || bot.runtimeType}
                    </span>
                  </div>
                  <div className="overview-kv">
                    <span className="overview-k">当前模型</span>
                    <span className="overview-v mono">
                      {(!dmSession || dmSession.runtimeType === bot.runtimeType) && bot.runtimeConfig.model || "CLI 默认"}
                    </span>
                  </div>
                  <div className="overview-kv">
                    <span className="overview-k">权限策略</span>
                    <span className="overview-v">
                      {dmSession ? ({ "ask-all": "请求批准", "auto-safe": "替我批准", "full-auto": "完全权限" }[dmSession.approvalPolicy])
                        : APPROVAL_LABELS[bot.approvalPolicy]}
                    </span>
                  </div>
                  <div className="overview-kv">
                    <span className="overview-k">工作区</span>
                    <button
                      type="button"
                      className="overview-path-btn mono"
                      title={`点击复制：${botEffectiveWorkspace}`}
                      onClick={() => void copyText(botEffectiveWorkspace, "已复制工作区路径")}
                    >
                      {botEffectiveWorkspace}
                    </button>
                  </div>
                </div>

                {/* 快捷打开核心文件 */}
                <div className="overview-card">
                  <div className="ins-row-between">
                    <span className="ins-title" style={{ margin: 0 }}>
                      核心文件
                    </span>
                    <button
                      className="btn-link"
                      onClick={() => props.onTabChange("files")}
                    >
                      浏览全部
                    </button>
                  </div>
                  <div className="overview-file-chips">
                    {["SOUL.md", "AGENTS.md", "CLAUDE.md", "MEMORY.md", "bot.json"].map((f) => (
                      <button
                        key={f}
                        type="button"
                        className="overview-file-chip mono"
                        onClick={() => props.onOpenFile?.(bot, f)}
                      >
                        <IconFile size={11} /> {f}
                      </button>
                    ))}
                  </div>
                </div>

                {/* 已挂载 MCP */}
                <div className="overview-card">
                  <div className="ins-row-between">
                    <span className="ins-title" style={{ margin: 0 }}>
                      已挂载 MCP ({1 + enabledGlobalMcps.length + bot.extraMcpServers.length})
                    </span>
                    <button
                      className="btn-link"
                      onClick={() => props.onOpenSettings?.("mcp")}
                    >
                      管理
                    </button>
                  </div>
                  <div className="tool-chip-row">
                    <span className="pill-tag mono">haoagent-hub</span>
                    {enabledGlobalMcps.map((m) => (
                      <span key={m.id} className="pill-tag mono">
                        {m.name}
                      </span>
                    ))}
                    {bot.extraMcpServers.map((m) => (
                      <span key={m.name} className="pill-tag mono">
                        {m.name}
                      </span>
                    ))}
                  </div>
                </div>

                {/* 近期记忆摘要 */}
                <div className="overview-card">
                  <div className="ins-row-between">
                    <span className="ins-title" style={{ margin: 0 }}>
                      长期记忆 ({memoryCount})
                    </span>
                    <button
                      className="btn-link"
                      onClick={() => props.onTabChange("memory")}
                    >
                      编辑
                    </button>
                  </div>
                  {memoryItems.length === 0 ? (
                    <div className="overview-empty-hint">
                      暂无沉淀记忆，对话中 Bot 会自动记录偏好与关键决策。
                    </div>
                  ) : (
                    <div className="overview-mem-list">
                      {memoryItems.slice(0, 4).map((m) => (
                        <div key={m.id} className="overview-mem-item">
                          {m.content}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* 所属协作群聊 */}
                {joinedGroups.length > 0 && (
                  <div className="overview-card">
                    <span className="ins-title" style={{ margin: 0 }}>
                      所属协作群聊
                    </span>
                    <div className="overview-group-list">
                      {joinedGroups.map((g) => (
                        <button
                          key={g.id}
                          type="button"
                          className="overview-group-row"
                          onClick={() => props.onOpenChannel?.(g.id)}
                        >
                          <IconHash size={12} />
                          <span>{g.name}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <button
                  className="btn sm"
                  style={{ width: "100%" }}
                  onClick={() => props.onOpenSettings?.("bots", bot.id)}
                >
                  <IconSettings size={13} /> 在设置中编辑 Bot 配置
                </button>
              </div>
            ) : (
              <div className="ins-empty">选中一个 Bot 或协作群聊查看运行概览</div>
            )}
          </>
        )}

        {/* ── 事项看板 ── */}
        {props.activeTab === "items" && (
          <WorkItemsPanel
            activeChannel={props.activeChannel}
            bots={props.bots}
            refreshSignal={props.itemsRefreshSignal}
            onToast={props.onToast}
          />
        )}

        {/* ── 自动化与巡检 ── */}
        {props.activeTab === "automations" && (
          <AutomationsPanel
            activeChannel={props.activeChannel}
            bots={props.bots}
            refreshSignal={props.automationsRefreshSignal}
            onToast={props.onToast}
          />
        )}

        {/* ── 连接器 ── */}
        {props.activeTab === "connectors" && (
          <div className="ins-section">
            <div className="ins-row-between">
              <div className="ins-title">本机智能体 CLI 探测</div>
              <button className="icon-btn" onClick={() => void props.onRefresh()} title="重新探测">
                <IconRefresh size={13} />
              </button>
            </div>
            {props.runtimes
              .filter((r) => props.developerMode || (!r.isDebug && r.type !== "mock"))
              .map((r) => (
                <div key={r.type} className="connector-card">
                  <div className="ins-row-between">
                    <span className="connector-name">{r.displayName || r.type}</span>
                    <span className={`status-pill ${r.available ? "ok" : "muted"}`}>
                      {r.available ? "已连接" : "未安装"}
                    </span>
                  </div>
                  <div className="connector-sub">
                    {r.available ? r.version || r.binaryPath : r.hint}
                  </div>
                </div>
              ))}
            {props.onOpenSettings && (
              <button
                className="btn sm"
                style={{ width: "100%", marginTop: 4 }}
                onClick={() => props.onOpenSettings?.("runtimes")}
              >
                打开完整智能体与 MCP 设置
              </button>
            )}
            <div className="ins-divider" />
            <div className="ins-title">MCP 服务</div>
            <div className="connector-card">
              <div className="ins-row-between">
                <span className="connector-name">haoagent-hub</span>
                <span className="status-pill ok">自动注入</span>
              </div>
              <div className="connector-sub">
                list_bots / send_to_bot / post_to_channel / search_memory / save_memory
              </div>
            </div>
            {enabledGlobalMcps.map((srv) => (
              <div key={srv.id} className="connector-card">
                <div className="ins-row-between">
                  <span className="connector-name">{srv.name}</span>
                  <span className="status-pill ok">{srv.transport}</span>
                </div>
                <div className="connector-sub">{srv.description || srv.command || srv.url}</div>
              </div>
            ))}
          </div>
        )}

        {/* ── 记忆 ── */}
        {props.activeTab === "memory" && (
          <div className="ins-section">
            {props.bots.length === 0 ? (
              <div className="ins-empty">请先创建一个 Bot，每个 Bot 拥有物理隔离的 MEMORY.md</div>
            ) : (
              <>
                <div className="ins-row-between">
                  <div className="ins-title">独立记忆 ({memoryCount} 条索引)</div>
                  <select
                    className="mini-select"
                    value={inspectedBotId}
                    onChange={(e) => setInspectedBotId(e.target.value)}
                  >
                    {props.bots.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </div>
                <textarea
                  className="code-editor"
                  rows={16}
                  value={memoryRaw}
                  onChange={(e) => setMemoryRaw(e.target.value)}
                />
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    className="btn primary sm"
                    style={{ flex: 1 }}
                    onClick={async () => {
                      if (!inspectedBotId) return;
                      const res = await api.saveBotMemoryRaw(inspectedBotId, memoryRaw);
                      await loadMemory(inspectedBotId);
                      props.onToast(`MEMORY.md 已保存（同步 ${res.synced} 处变更）`);
                    }}
                  >
                    保存并重建索引
                  </button>
                  {bot && (
                    <button
                      className="btn sm"
                      title="在中间窗口打开 MEMORY.md"
                      onClick={() => props.onOpenFile?.(bot, "MEMORY.md")}
                    >
                      放大编辑
                    </button>
                  )}
                </div>
                {memoryItems.length > 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8 }}>
                    <div className="ins-title" style={{ fontSize: 11.5 }}>
                      已索引条目（支持单条遗忘）
                    </div>
                    {memoryItems.slice(0, 12).map((item) => (
                      <div
                        key={item.id}
                        style={{
                          border: "1px solid var(--border)",
                          borderRadius: 8,
                          padding: "6px 8px",
                          display: "flex",
                          gap: 6,
                          alignItems: "flex-start",
                          fontSize: 12,
                        }}
                      >
                        <div style={{ flex: 1, lineHeight: 1.4 }}>
                          <span className="pill-tag" style={{ marginRight: 5 }}>
                            {item.category}
                          </span>
                          {item.content}
                        </div>
                        <button
                          className="btn xs"
                          title="遗忘该条记忆"
                          onClick={async () => {
                            if (!inspectedBotId) return;
                            await api.forgetBotMemory(inspectedBotId, item.id);
                            await loadMemory(inspectedBotId);
                            props.onToast("已遗忘该条记忆");
                          }}
                        >
                          <IconTrash size={11} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* ── 文件树：点击文件在中间区域新开标签页 ── */}
        {props.activeTab === "files" && (
          <div className="ins-section">
            {!(isGroup && fileScope === "group" && props.activeChannel) && !bot ? (
              <div className="ins-empty">选择一个群聊或 Bot 以浏览其工作区文件</div>
            ) : (
              <>
                <div className="ins-row-between">
                  <div className="ins-title mono" style={{ textTransform: "none", fontSize: 13 }}>
                    {isGroup && fileScope === "group" && props.activeChannel
                      ? `#${props.activeChannel.name}`
                      : bot?.id}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                    <select
                      className="mini-select"
                      value={isGroup && fileScope === "group" ? "__group__" : inspectedBotId}
                      onChange={(e) => {
                        const val = e.target.value;
                        if (val === "__group__") {
                          setFileScope("group");
                        } else {
                          setFileScope("bot");
                          setInspectedBotId(val);
                        }
                      }}
                    >
                      {isGroup && props.activeChannel && (
                        <option value="__group__">群共享工作区</option>
                      )}
                      {props.bots.map((b) => (
                        <option key={b.id} value={b.id}>
                          Bot: {b.name}
                        </option>
                      ))}
                    </select>
                    <button
                      className="icon-btn"
                      onClick={() => void loadFiles()}
                      title="刷新文件树"
                    >
                      <IconRefresh size={13} />
                    </button>
                  </div>
                </div>
                {fileDirPath && (
                  <button
                    type="button"
                    className="overview-path-btn mono"
                    style={{ textAlign: "left", marginBottom: 4 }}
                    title={`点击复制路径：${fileDirPath}`}
                    onClick={() => void copyText(fileDirPath, "已复制工作区路径")}
                  >
                    {fileDirPath}
                  </button>
                )}
                <input
                  className="mini-search"
                  placeholder="搜索文件..."
                  value={fileFilter}
                  onChange={(e) => setFileFilter(e.target.value)}
                />
                <div className="file-tree-hint">单击预览复用标签 · 编辑或双击固定新标签</div>
                <div className="file-tree-wrap">
                  {filteredTree.length === 0 ? (
                    <div className="ins-empty">暂无文件</div>
                  ) : (
                    renderTreeNodes(filteredTree)
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
