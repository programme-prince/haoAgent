import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  ApprovalRecord,
  BotConfig,
  ChannelRecord,
  MessageRecord,
  RuntimeHealthInfo,
  RuntimeType,
  WsServerEnvelope,
} from "@haoagent/shared";
import { api, connectDaemonWs } from "./api.js";

type ActiveView = "chat" | "studio";

export function App() {
  const [wsConnected, setWsConnected] = useState(false);
  const [runtimes, setRuntimes] = useState<RuntimeHealthInfo[]>([]);
  const [bots, setBots] = useState<BotConfig[]>([]);
  const [channels, setChannels] = useState<ChannelRecord[]>([]);
  const [activeChannelId, setActiveChannelId] = useState<string>("");
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRecord[]>([]);
  const [activeView, setActiveView] = useState<ActiveView>("chat");
  const [draft, setDraft] = useState("");
  const [errorBanner, setErrorBanner] = useState("");

  // Bot Studio 状态
  const [selectedBotId, setSelectedBotId] = useState<string>("");
  const [memoryRaw, setMemoryRaw] = useState("");
  const [newBotName, setNewBotName] = useState("");
  const [newBotRole, setNewBotRole] = useState("");
  const [newBotPersona, setNewBotPersona] = useState("");
  const [newBotRuntime, setNewBotRuntime] = useState<RuntimeType>("claude-sdk");
  const [newBotWorkspace, setNewBotWorkspace] = useState("");

  const activeChannelRef = useRef(activeChannelId);
  activeChannelRef.current = activeChannelId;
  const bottomRef = useRef<HTMLDivElement>(null);

  const botMap = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const activeChannel = useMemo(
    () => channels.find((c) => c.id === activeChannelId) ?? null,
    [channels, activeChannelId]
  );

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
      setErrorBanner("");
      if (!activeChannelRef.current && cRes.channels.length > 0) {
        const defaultGroup = cRes.channels.find((c) => c.type === "group") ?? cRes.channels[0];
        setActiveChannelId(defaultGroup.id);
      }
      if (!selectedBotId && bRes.bots.length > 0) {
        setSelectedBotId(bRes.bots[0].id);
      }
    } catch (err) {
      setErrorBanner(
        `无法连接 haoAgent Daemon (${err instanceof Error ? err.message : String(err)})，请确认已启动 pnpm dev:daemon`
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
    if (!activeChannelId) return;
    api
      .listMessages(activeChannelId)
      .then((res) => setMessages(res.messages))
      .catch(() => {});
  }, [activeChannelId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  useEffect(() => {
    if (activeView !== "studio" || !selectedBotId) return;
    api
      .getBotMemory(selectedBotId)
      .then((res) => setMemoryRaw(res.raw))
      .catch(() => {});
  }, [activeView, selectedBotId]);

  const handleSend = async () => {
    const text = draft.trim();
    if (!text || !activeChannelId) return;
    setDraft("");
    try {
      await api.sendMessage(activeChannelId, text);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateBot = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newBotName.trim() || !newBotRole.trim() || !newBotPersona.trim()) return;
    try {
      const res = await api.createBot({
        name: newBotName.trim(),
        avatar: "🤖",
        role: newBotRole.trim(),
        persona: newBotPersona.trim(),
        runtimeType: newBotRuntime,
        workspaceRoot: newBotWorkspace.trim(),
        isMaster: false,
        runtimeConfig: {},
        approvalPolicy: "auto-safe",
        extraMcpServers: [],
      });
      setNewBotName("");
      setNewBotRole("");
      setNewBotPersona("");
      setNewBotWorkspace("");
      setSelectedBotId(res.bot.id);
      await refreshCore();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateGroup = async () => {
    const name = window.prompt("新协作群聊名称：", "新项目协作群");
    if (!name?.trim() || bots.length === 0) return;
    const res = await api.createChannel({
      type: "group",
      name: name.trim(),
      memberBotIds: bots.map((b) => b.id),
      masterBotId: bots.find((b) => b.isMaster)?.id ?? bots[0].id,
      workspaceRoot: "",
      maxHops: 4,
    });
    await refreshCore();
    setActiveChannelId(res.channel.id);
    setActiveView("chat");
  };

  const groupChannels = channels.filter((c) => c.type === "group");
  const dmChannels = channels.filter((c) => c.type === "dm");
  const isStreaming = messages.some((m) => m.status === "streaming");

  return (
    <div className="layout">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-title">
            <span className={`dot ${wsConnected ? "online" : "offline"}`} />
            <span>haoAgent</span>
          </div>
          <button
            className="btn sm"
            onClick={() => setActiveView(activeView === "chat" ? "studio" : "chat")}
          >
            {activeView === "chat" ? "Bot 管理" : "返回对话"}
          </button>
        </div>

        <div className="sidebar-scroll">
          <div className="section-header">
            <span>协作群聊 ({groupChannels.length})</span>
            <button className="btn sm" onClick={handleCreateGroup}>
              + 新群
            </button>
          </div>
          {groupChannels.map((ch) => (
            <button
              key={ch.id}
              className={`nav-item ${activeView === "chat" && activeChannelId === ch.id ? "active" : ""}`}
              onClick={() => {
                setActiveChannelId(ch.id);
                setActiveView("chat");
              }}
            >
              <span className="nav-left">
                <span>#</span>
                <span className="nav-name">{ch.name}</span>
              </span>
              <span className="badge">{ch.memberBotIds.length} Bots</span>
            </button>
          ))}

          <div className="section-header" style={{ marginTop: 12 }}>
            <span>Bot 单聊 ({dmChannels.length})</span>
          </div>
          {dmChannels.map((ch) => {
            const bot = botMap.get(ch.memberBotIds[0]);
            return (
              <button
                key={ch.id}
                className={`nav-item ${activeView === "chat" && activeChannelId === ch.id ? "active" : ""}`}
                onClick={() => {
                  setActiveChannelId(ch.id);
                  setActiveView("chat");
                }}
              >
                <span className="nav-left">
                  <span>{bot?.avatar || "🤖"}</span>
                  <span className="nav-name">{bot?.name || ch.name}</span>
                </span>
                <span className="badge">
                  {bot?.status === "busy" ? "运行中" : bot?.runtimeType || "bot"}
                </span>
              </button>
            );
          })}
        </div>

        <div className="sidebar-footer">
          <div style={{ fontSize: 11, color: "var(--muted)" }}>本机智能体探测</div>
          <div className="runtime-strip">
            {runtimes.map((r) => (
              <span
                key={r.type}
                className="badge"
                title={r.version || r.hint || ""}
                style={{
                  borderColor: r.available ? "rgba(52,211,153,0.45)" : undefined,
                  color: r.available ? "var(--green)" : "var(--muted)",
                }}
              >
                {r.type} {r.available ? "✓" : "×"}
              </span>
            ))}
          </div>
        </div>
      </aside>

      <main className="main">
        {errorBanner && (
          <div className="approval-bar" style={{ background: "rgba(248,113,113,0.12)" }}>
            <div className="approval-card">
              <span>⚠️ {errorBanner}</span>
              <button className="btn sm" onClick={() => void refreshCore()}>
                重试连接
              </button>
            </div>
          </div>
        )}

        {approvals.length > 0 && (
          <div className="approval-bar">
            {approvals.map((apr) => {
              const bot = botMap.get(apr.botId);
              const options = Array.isArray(apr.detail.options)
                ? (apr.detail.options as string[])
                : [];
              return (
                <div key={apr.id} className="approval-card">
                  <div>
                    <strong>{bot?.name || apr.botId}</strong> 请求确认：{apr.summary}
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    {options.length > 0 ? (
                      options.map((opt) => (
                        <button
                          key={opt}
                          className="btn sm primary"
                          onClick={() => void api.decideApproval(apr.id, "allow", opt)}
                        >
                          {opt}
                        </button>
                      ))
                    ) : (
                      <>
                        <button
                          className="btn sm primary"
                          onClick={() => void api.decideApproval(apr.id, "allow")}
                        >
                          允许
                        </button>
                        <button
                          className="btn sm danger"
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

        {activeView === "chat" && activeChannel ? (
          <>
            <header className="topbar">
              <div className="topbar-left">
                <h2>
                  {activeChannel.type === "group" ? "# " : ""}
                  {activeChannel.name}
                </h2>
                <div className="topbar-sub">
                  {activeChannel.type === "group"
                    ? "协作群聊：点击成员标签可 @ 指定 Bot，不 @ 默认由主 Bot 统筹协作"
                    : "单聊视图：与该 Bot 独立对话并使用其专属记忆"}
                </div>
              </div>
              <div className="member-chips">
                {activeChannel.memberBotIds.map((id) => {
                  const b = botMap.get(id);
                  if (!b) return null;
                  return (
                    <button
                      key={id}
                      className="chip"
                      title={`点击插入 @${b.id} (${b.runtimeType})`}
                      onClick={() => setDraft((d) => `${d}${d && !d.endsWith(" ") ? " " : ""}@${b.id} `)}
                    >
                      {b.avatar || "🤖"} {b.name}
                    </button>
                  );
                })}
                {isStreaming && (
                  <button
                    className="btn sm danger"
                    onClick={() => void api.cancelChannel(activeChannel.id)}
                  >
                    停止运行
                  </button>
                )}
              </div>
            </header>

            <section className="timeline">
              {messages.length === 0 && (
                <div style={{ color: "var(--muted)", textAlign: "center", marginTop: 48 }}>
                  开始在「{activeChannel.name}」发送第一条指令吧。所有 Bot 协作与工具调用都会实时呈现。
                </div>
              )}
              {messages.map((m) => {
                const sender = m.senderBotId ? botMap.get(m.senderBotId) : null;
                const target = m.targetBotId ? botMap.get(m.targetBotId) : null;
                return (
                  <article key={m.id} className={`msg ${m.senderType}`}>
                    <div className="msg-meta">
                      <span className="msg-sender">
                        {m.senderType === "user"
                          ? "你"
                          : `${sender?.avatar || "🤖"} ${sender?.name || m.senderBotId}`}
                      </span>
                      {target && (
                        <span className="badge">→ 委派给 {target.name}</span>
                      )}
                      {sender && <span className="badge">{sender.runtimeType}</span>}
                      {m.status === "streaming" && <span className="badge">思考/输出中...</span>}
                      {m.status === "cancelled" && <span className="badge">已中断</span>}
                    </div>
                    {m.thought && <div className="msg-thought">💭 {m.thought}</div>}
                    {m.toolCalls.length > 0 && (
                      <div className="tool-list">
                        {m.toolCalls.map((tc) => (
                          <div key={tc.callId} className="tool-card">
                            🔧 <strong>{tc.toolName}</strong> ({tc.status})
                            {tc.resultPreview && (
                              <div style={{ color: "var(--muted)", marginTop: 4 }}>
                                {tc.resultPreview}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                    <div>{m.content || (m.status === "streaming" ? "..." : "")}</div>
                  </article>
                );
              })}
              <div ref={bottomRef} />
            </section>

            <footer className="composer">
              <textarea
                placeholder={
                  activeChannel.type === "group"
                    ? "输入任务给主 Bot 协调，或输入 @bot_id 点名某个 Bot（Enter 发送，Shift+Enter 换行）"
                    : "输入消息（Enter 发送，Shift+Enter 换行）"
                }
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
              />
              <button className="btn primary" onClick={() => void handleSend()}>
                发送
              </button>
            </footer>
          </>
        ) : (
          <section className="studio">
            <form className="card" onSubmit={handleCreateBot}>
              <h3 style={{ margin: 0 }}>创建新 Bot</h3>
              <div className="field">
                <label>名称</label>
                <input
                  value={newBotName}
                  onChange={(e) => setNewBotName(e.target.value)}
                  placeholder="例如：代码审查 Bot"
                  required
                />
              </div>
              <div className="field">
                <label>一句话职责（供其他 Bot 协作识别）</label>
                <input
                  value={newBotRole}
                  onChange={(e) => setNewBotRole(e.target.value)}
                  placeholder="例如：负责安全审查、代码规范与性能建议"
                  required
                />
              </div>
              <div className="field">
                <label>底层本地智能体运行时</label>
                <select
                  value={newBotRuntime}
                  onChange={(e) => setNewBotRuntime(e.target.value as RuntimeType)}
                >
                  <option value="claude-sdk">Claude Code (claude-sdk)</option>
                  <option value="codex-app">Codex App-Server (codex-app)</option>
                  <option value="acp">标准 ACP 协议 (acp)</option>
                  <option value="mock">离线调试模拟器 (mock)</option>
                </select>
              </div>
              <div className="field">
                <label>默认工作区路径（可选）</label>
                <input
                  value={newBotWorkspace}
                  onChange={(e) => setNewBotWorkspace(e.target.value)}
                  placeholder="例如：D:\Desktop\Agent\haoAgent"
                />
              </div>
              <div className="field">
                <label>独立人设（Persona）</label>
                <textarea
                  rows={5}
                  value={newBotPersona}
                  onChange={(e) => setNewBotPersona(e.target.value)}
                  placeholder="描述该 Bot 的性格、专长与做事方式..."
                  required
                />
              </div>
              <button type="submit" className="btn primary">
                创建 Bot
              </button>
            </form>

            <div className="card">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <h3 style={{ margin: 0 }}>Bot 独立记忆（MEMORY.md）</h3>
                <select
                  value={selectedBotId}
                  onChange={(e) => setSelectedBotId(e.target.value)}
                  style={{
                    background: "var(--bg)",
                    color: "var(--text)",
                    border: "1px solid var(--border)",
                    borderRadius: 6,
                    padding: "4px 8px",
                  }}
                >
                  {bots.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name} ({b.runtimeType})
                    </option>
                  ))}
                </select>
              </div>
              <div style={{ fontSize: 12, color: "var(--muted)" }}>
                每个 Bot 拥有物理隔离的 MEMORY.md，直接修改保存后自动同步 SQLite FTS5 索引。
              </div>
              <textarea
                rows={14}
                value={memoryRaw}
                onChange={(e) => setMemoryRaw(e.target.value)}
                style={{
                  background: "var(--bg)",
                  border: "1px solid var(--border)",
                  color: "var(--text)",
                  borderRadius: 6,
                  padding: 10,
                  fontFamily: "ui-monospace, Consolas, monospace",
                  fontSize: 12,
                }}
              />
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                {selectedBotId && (
                  <button
                    className="btn"
                    onClick={async () => {
                      const bot = botMap.get(selectedBotId);
                      if (!bot) return;
                      const nextRuntime: RuntimeType =
                        bot.runtimeType === "mock" ? "claude-sdk" : "mock";
                      await api.updateBot(bot.id, { runtimeType: nextRuntime });
                      await refreshCore();
                    }}
                  >
                    快速切换 Mock/Claude
                  </button>
                )}
                <button
                  className="btn primary"
                  onClick={async () => {
                    if (!selectedBotId) return;
                    await api.saveBotMemoryRaw(selectedBotId, memoryRaw);
                    window.alert("已保存并同步 FTS5 记忆索引！");
                  }}
                >
                  保存 MEMORY.md
                </button>
              </div>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
