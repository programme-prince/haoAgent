import React, { useEffect, useState } from "react";
import type {
  ApprovalPolicy,
  BotConfig,
  ChannelRecord,
  RuntimeHealthInfo,
  RuntimeType,
} from "@haoagent/shared";
import { api, type BotFileEntry } from "../api.js";
import {
  IconBrain,
  IconCheck,
  IconFile,
  IconFolder,
  IconHome,
  IconPlug,
  IconRefresh,
  IconTrash,
} from "../icons.js";

export type InspectorTab = "overview" | "connectors" | "memory" | "files";

export function Inspector(props: {
  activeTab: InspectorTab;
  onTabChange: (t: InspectorTab) => void;
  activeChannel: ChannelRecord | null;
  bots: BotConfig[];
  runtimes: RuntimeHealthInfo[];
  onRefresh: () => Promise<void>;
  onChannelDeleted: (channelId: string) => void;
  onBotDeleted: (botId: string) => void;
  onToast: (msg: string) => void;
}) {
  const botMap = new Map(props.bots.map((b) => [b.id, b]));
  const isGroup = props.activeChannel?.type === "group";

  // 决定当前检查器聚焦的 Bot（单聊=该 Bot；群聊=用户可切换查看任意群成员 Bot）
  const defaultBotId =
    props.activeChannel?.type === "dm"
      ? props.activeChannel.memberBotIds[0] ?? ""
      : props.activeChannel?.masterBotId ?? props.activeChannel?.memberBotIds[0] ?? props.bots[0]?.id ?? "";

  const [inspectedBotId, setInspectedBotId] = useState(defaultBotId);
  useEffect(() => {
    setInspectedBotId(defaultBotId);
  }, [defaultBotId]);

  const bot = botMap.get(inspectedBotId) ?? null;

  // Bot 编辑态
  const [editName, setEditName] = useState("");
  const [editRole, setEditRole] = useState("");
  const [editPersona, setEditPersona] = useState("");
  const [editRuntime, setEditRuntime] = useState<RuntimeType>("claude-sdk");
  const [editModel, setEditModel] = useState("");
  const [editWorkspace, setEditWorkspace] = useState("");
  const [editApproval, setEditApproval] = useState<ApprovalPolicy>("auto-safe");

  // 群聊编辑态
  const [groupName, setGroupName] = useState("");
  const [groupWorkspace, setGroupWorkspace] = useState("");

  // 记忆编辑态
  const [memoryRaw, setMemoryRaw] = useState("");
  const [memoryCount, setMemoryCount] = useState(0);

  // 文件浏览器态
  const [files, setFiles] = useState<BotFileEntry[]>([]);
  const [fileFilter, setFileFilter] = useState("");
  const [selectedFile, setSelectedFile] = useState<string>("");
  const [fileContent, setFileContent] = useState("");
  const [fileReadonly, setFileReadonly] = useState(false);

  useEffect(() => {
    if (!bot) return;
    setEditName(bot.name);
    setEditRole(bot.role);
    setEditPersona(bot.persona);
    setEditRuntime(bot.runtimeType);
    setEditModel(bot.runtimeConfig.model ?? "");
    setEditWorkspace(bot.workspaceRoot);
    setEditApproval(bot.approvalPolicy);
  }, [bot?.id, bot?.updatedAt]);

  useEffect(() => {
    if (!props.activeChannel || props.activeChannel.type !== "group") return;
    setGroupName(props.activeChannel.name);
    setGroupWorkspace(props.activeChannel.workspaceRoot);
  }, [props.activeChannel?.id, props.activeChannel?.updatedAt]);

  const loadMemory = async (targetBotId: string) => {
    if (!targetBotId) return;
    try {
      const res = await api.getBotMemory(targetBotId);
      setMemoryRaw(res.raw);
      setMemoryCount(res.items.length);
    } catch {
      setMemoryRaw("");
      setMemoryCount(0);
    }
  };

  const loadFiles = async (targetBotId: string) => {
    if (!targetBotId) return;
    try {
      const res = await api.listBotFiles(targetBotId);
      setFiles(res.files);
    } catch {
      setFiles([]);
    }
  };

  useEffect(() => {
    if (props.activeTab === "memory" && inspectedBotId) {
      void loadMemory(inspectedBotId);
    }
    if (props.activeTab === "files" && inspectedBotId) {
      setSelectedFile("");
      void loadFiles(inspectedBotId);
    }
  }, [props.activeTab, inspectedBotId]);

  const openFile = async (name: string) => {
    if (!inspectedBotId) return;
    const res = await api.readBotFile(inspectedBotId, name);
    setSelectedFile(res.name);
    setFileContent(res.content);
    setFileReadonly(res.readonly);
  };

  const toggleGroupMember = async (targetBotId: string) => {
    if (!props.activeChannel || props.activeChannel.type !== "group") return;
    const exists = props.activeChannel.memberBotIds.includes(targetBotId);
    const next = exists
      ? props.activeChannel.memberBotIds.filter((id) => id !== targetBotId)
      : [...props.activeChannel.memberBotIds, targetBotId];
    if (next.length === 0) {
      props.onToast("群聊至少需要保留 1 个 Bot");
      return;
    }
    await api.updateChannel(props.activeChannel.id, { memberBotIds: next });
    await props.onRefresh();
    props.onToast(exists ? "已从群聊移出该 Bot" : "已拉入群聊");
  };

  const filteredFiles = files.filter((f) =>
    f.name.toLowerCase().includes(fileFilter.trim().toLowerCase())
  );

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
          className={`ins-tab ${props.activeTab === "connectors" ? "active" : ""}`}
          onClick={() => props.onTabChange("connectors")}
        >
          <IconPlug size={13} /> 连接器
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
        {props.activeTab === "overview" && (
          <>
            {isGroup && props.activeChannel ? (
              <div className="ins-section">
                <div className="ins-title">协作群聊设置</div>
                <div className="field">
                  <label>群聊名称</label>
                  <input value={groupName} onChange={(e) => setGroupName(e.target.value)} />
                </div>
                <div className="field">
                  <label>共享工作区</label>
                  <input
                    value={groupWorkspace}
                    onChange={(e) => setGroupWorkspace(e.target.value)}
                    placeholder="留空沿用各 Bot 目录"
                  />
                </div>
                <button
                  className="btn primary sm"
                  onClick={async () => {
                    await api.updateChannel(props.activeChannel!.id, {
                      name: groupName.trim() || props.activeChannel!.name,
                      workspaceRoot: groupWorkspace.trim(),
                    });
                    await props.onRefresh();
                    props.onToast("群聊信息已保存");
                  }}
                >
                  保存群聊信息
                </button>

                <div className="ins-divider" />
                <div className="ins-title">群成员管理（勾选拉入或移出 Bot）</div>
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
                        <span className="avatar xs">{b.name.slice(0, 1).toUpperCase()}</span>
                        <span className="member-toggle-name">{b.name}</span>
                        <span className="pill-tag">{b.runtimeType}</span>
                      </button>
                    );
                  })}
                </div>

                <div className="ins-divider" />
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
                  <IconTrash size={13} /> 删除此群聊
                </button>
              </div>
            ) : bot ? (
              <div className="ins-section">
                <div className="ins-title">Bot 配置</div>
                <div className="field">
                  <label>名称</label>
                  <input value={editName} onChange={(e) => setEditName(e.target.value)} />
                </div>
                <div className="field">
                  <label>定位</label>
                  <input value={editRole} onChange={(e) => setEditRole(e.target.value)} />
                </div>
                <div className="field">
                  <label>底层本地智能体</label>
                  <select
                    value={editRuntime}
                    onChange={(e) => setEditRuntime(e.target.value as RuntimeType)}
                  >
                    <option value="claude-sdk">Claude Code (claude-sdk)</option>
                    <option value="codex-app">Codex App-Server (codex-app)</option>
                    <option value="acp">ACP 标准协议 (acp)</option>
                    <option value="mock">Mock 调试模拟器 (mock)</option>
                  </select>
                </div>
                <div className="field">
                  <label>模型（可选）</label>
                  <input
                    value={editModel}
                    onChange={(e) => setEditModel(e.target.value)}
                    placeholder="留空沿用本机 CLI 默认"
                  />
                </div>
                <div className="field">
                  <label>工作区目录</label>
                  <input
                    value={editWorkspace}
                    onChange={(e) => setEditWorkspace(e.target.value)}
                    placeholder="D:\Desktop\..."
                  />
                </div>
                <div className="field">
                  <label>权限审批策略</label>
                  <select
                    value={editApproval}
                    onChange={(e) => setEditApproval(e.target.value as ApprovalPolicy)}
                  >
                    <option value="auto-safe">常规放行，危险确认</option>
                    <option value="ask-all">全部写入与命令确认</option>
                    <option value="full-auto">全自动放行</option>
                  </select>
                </div>
                <div className="field">
                  <label>人设（persona.md）</label>
                  <textarea
                    rows={4}
                    value={editPersona}
                    onChange={(e) => setEditPersona(e.target.value)}
                  />
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    className="btn primary sm"
                    style={{ flex: 1 }}
                    onClick={async () => {
                      await api.updateBot(bot.id, {
                        name: editName.trim() || bot.name,
                        role: editRole.trim() || bot.role,
                        persona: editPersona,
                        runtimeType: editRuntime,
                        runtimeConfig: editModel.trim() ? { model: editModel.trim() } : {},
                        workspaceRoot: editWorkspace.trim(),
                        approvalPolicy: editApproval,
                      });
                      await props.onRefresh();
                      props.onToast("Bot 配置已更新");
                    }}
                  >
                    保存更改
                  </button>
                  <button
                    className="btn danger sm"
                    onClick={async () => {
                      const id = bot.id;
                      await api.deleteBot(id);
                      props.onBotDeleted(id);
                      await props.onRefresh();
                      props.onToast("已删除 Bot");
                    }}
                  >
                    <IconTrash size={13} />
                  </button>
                </div>
              </div>
            ) : (
              <div className="ins-empty">选中一个 Bot 或协作群聊即可在此配置细节</div>
            )}
          </>
        )}

        {props.activeTab === "connectors" && (
          <div className="ins-section">
            <div className="ins-row-between">
              <div className="ins-title">本机智能体 CLI 探测</div>
              <button className="icon-btn" onClick={() => void props.onRefresh()} title="重新探测">
                <IconRefresh size={13} />
              </button>
            </div>
            {props.runtimes.map((r) => (
              <div key={r.type} className="connector-card">
                <div className="ins-row-between">
                  <span className="connector-name">{r.type}</span>
                  <span className={`status-pill ${r.available ? "ok" : "muted"}`}>
                    {r.available ? "已连接" : "未安装"}
                  </span>
                </div>
                <div className="connector-sub">
                  {r.available ? r.version || r.binaryPath : r.hint}
                </div>
              </div>
            ))}
            <div className="ins-divider" />
            <div className="ins-title">内置协作服务</div>
            <div className="connector-card">
              <div className="ins-row-between">
                <span className="connector-name">haoagent-hub (MCP)</span>
                <span className="status-pill ok">自动注入</span>
              </div>
              <div className="connector-sub">
                自动为每个 Bot 注入 list_bots / send_to_bot / post_to_channel / search_memory / save_memory
              </div>
            </div>
          </div>
        )}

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
                <div className="ins-hint">直接编辑保存将自动增量同步 SQLite FTS5 索引</div>
                <textarea
                  className="code-editor"
                  rows={18}
                  value={memoryRaw}
                  onChange={(e) => setMemoryRaw(e.target.value)}
                />
                <button
                  className="btn primary sm"
                  onClick={async () => {
                    if (!inspectedBotId) return;
                    const res = await api.saveBotMemoryRaw(inspectedBotId, memoryRaw);
                    await loadMemory(inspectedBotId);
                    props.onToast(`MEMORY.md 已保存（同步 ${res.synced} 处变更）`);
                  }}
                >
                  保存并重建索引
                </button>
              </>
            )}
          </div>
        )}

        {props.activeTab === "files" && (
          <div className="ins-section">
            {!bot ? (
              <div className="ins-empty">选择一个 Bot 以查看其目录下的 persona.md / MEMORY.md / bot.json</div>
            ) : (
              <>
                <div className="ins-row-between">
                  <div className="ins-title" style={{ textTransform: "none" }}>
                    {bot.id}
                  </div>
                  <button
                    className="icon-btn"
                    onClick={() => void loadFiles(bot.id)}
                    title="刷新文件列表"
                  >
                    <IconRefresh size={13} />
                  </button>
                </div>
                <input
                  className="mini-search"
                  placeholder="搜索文件..."
                  value={fileFilter}
                  onChange={(e) => setFileFilter(e.target.value)}
                />
                <div className="file-tree">
                  {filteredFiles.map((f) => (
                    <button
                      key={f.name}
                      className={`file-row ${selectedFile === f.name ? "active" : ""}`}
                      onClick={() => void openFile(f.name)}
                    >
                      {f.type === "dir" ? <IconFolder size={13} /> : <IconFile size={13} />}
                      <span>{f.name}</span>
                    </button>
                  ))}
                </div>
                {selectedFile && (
                  <>
                    <div className="ins-divider" />
                    <div className="ins-row-between">
                      <span className="ins-title" style={{ textTransform: "none" }}>
                        {selectedFile}
                      </span>
                      {!fileReadonly && (
                        <button
                          className="btn primary xs"
                          onClick={async () => {
                            await api.writeBotFile(bot.id, selectedFile, fileContent);
                            await props.onRefresh();
                            props.onToast(`已保存 ${selectedFile}`);
                          }}
                        >
                          保存
                        </button>
                      )}
                    </div>
                    <textarea
                      className="code-editor"
                      rows={12}
                      readOnly={fileReadonly}
                      value={fileContent}
                      onChange={(e) => setFileContent(e.target.value)}
                    />
                  </>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
