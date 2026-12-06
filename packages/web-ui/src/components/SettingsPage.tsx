import React, { useEffect, useState } from "react";
import type {
  ApprovalPolicy,
  BotConfig,
  GlobalMcpServerRecord,
  RuntimeHealthInfo,
  RuntimeType,
  SystemInfoResponse,
} from "@haoagent/shared";
import { api } from "../api.js";
import {
  IconBot,
  IconCheck,
  IconClose,
  IconFolder,
  IconPlug,
  IconPlus,
  IconRefresh,
  IconSettings,
  IconTrash,
} from "../icons.js";

export type SettingsTab = "runtimes" | "mcp" | "bots" | "storage";

function parseKeyValueLines(raw: string, separator: "=" | ":"): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(separator);
    if (idx <= 0) continue;
    const k = trimmed.slice(0, idx).trim();
    const v = trimmed.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function formatKeyValueLines(obj: Record<string, string> | undefined, separator: "=" | ":"): string {
  if (!obj) return "";
  return Object.entries(obj)
    .map(([k, v]) => (separator === ":" ? `${k}: ${v}` : `${k}=${v}`))
    .join("\n");
}

export function SettingsPage(props: {
  activeTab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  onClose: () => void;
  systemInfo: SystemInfoResponse | null;
  runtimes: RuntimeHealthInfo[];
  mcpServers: GlobalMcpServerRecord[];
  bots: BotConfig[];
  onRefresh: () => Promise<void>;
  onOpenCreateBot: () => void;
  onBotDeleted: (botId: string) => void;
  onToast: (msg: string) => void;
}) {
  const developerMode = props.systemInfo?.settings.developerMode ?? false;

  // ── Runtimes state ──
  const [binaryDrafts, setBinaryDrafts] = useState<Record<string, string>>({});
  const [installingType, setInstallingType] = useState<RuntimeType | null>(null);
  const [installLogs, setInstallLogs] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [probing, setProbing] = useState(false);

  // ── MCP form state ──
  const [showMcpForm, setShowMcpForm] = useState(false);
  const [editingMcpId, setEditingMcpId] = useState<string | null>(null);
  const [mcpName, setMcpName] = useState("");
  const [mcpTransport, setMcpTransport] = useState<"stdio" | "http">("stdio");
  const [mcpCommand, setMcpCommand] = useState("");
  const [mcpArgsText, setMcpArgsText] = useState("");
  const [mcpEnvText, setMcpEnvText] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [mcpHeadersText, setMcpHeadersText] = useState("");
  const [mcpDesc, setMcpDesc] = useState("");
  const [mcpError, setMcpError] = useState("");
  const [mcpSaving, setMcpSaving] = useState(false);

  // ── Bots management state ──
  const [selectedBotId, setSelectedBotId] = useState<string>("");
  const [botName, setBotName] = useState("");
  const [botRole, setBotRole] = useState("");
  const [botRuntime, setBotRuntime] = useState<RuntimeType>("claude-sdk");
  const [botModel, setBotModel] = useState("");
  const [botWorkspace, setBotWorkspace] = useState("");
  const [botApproval, setBotApproval] = useState<ApprovalPolicy>("auto-safe");
  const [botPersona, setBotPersona] = useState("");
  const [botIsMaster, setBotIsMaster] = useState(false);
  const [botEnabled, setBotEnabled] = useState(true);
  const [botSaving, setBotSaving] = useState(false);

  // ── Storage / General settings state ──
  const [defaultWsDraft, setDefaultWsDraft] = useState("");

  useEffect(() => {
    setBinaryDrafts(props.systemInfo?.settings.runtimeBinaryOverrides ?? {});
    setDefaultWsDraft(props.systemInfo?.settings.defaultWorkspaceRoot ?? "");
  }, [props.systemInfo]);

  useEffect(() => {
    if (!selectedBotId && props.bots.length > 0) {
      setSelectedBotId(props.bots[0].id);
    } else if (selectedBotId && !props.bots.some((b) => b.id === selectedBotId)) {
      setSelectedBotId(props.bots[0]?.id ?? "");
    }
  }, [props.bots, selectedBotId]);

  const selectedBot = props.bots.find((b) => b.id === selectedBotId) ?? null;

  useEffect(() => {
    if (!selectedBot) return;
    setBotName(selectedBot.name);
    setBotRole(selectedBot.role);
    setBotRuntime(selectedBot.runtimeType);
    setBotModel(selectedBot.runtimeConfig.model ?? "");
    setBotWorkspace(selectedBot.workspaceRoot);
    setBotApproval(selectedBot.approvalPolicy);
    setBotPersona(selectedBot.persona);
    setBotIsMaster(selectedBot.isMaster);
    setBotEnabled(selectedBot.enabled);
  }, [selectedBot]);

  const copyText = async (text: string, label = "已复制") => {
    try {
      await navigator.clipboard.writeText(text);
      props.onToast(label);
    } catch {
      props.onToast("复制失败，请手动选中复制");
    }
  };

  const handleToggleDevMode = async () => {
    try {
      await api.updateSettings({ developerMode: !developerMode });
      await props.onRefresh();
      props.onToast(!developerMode ? "已开启开发者模式（Mock 适配器可见）" : "已关闭开发者模式");
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveBinaryOverride = async (rtType: RuntimeType) => {
    try {
      await api.updateSettings({
        runtimeBinaryOverrides: { [rtType]: binaryDrafts[rtType] ?? "" },
      });
      await props.onRefresh();
      props.onToast(`已保存 ${rtType} 可执行文件路径并重新探测`);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleInstallRuntime = async (rtType: RuntimeType) => {
    setInstallingType(rtType);
    try {
      const res = await api.installRuntime(rtType);
      setInstallLogs((prev) => ({
        ...prev,
        [rtType]: {
          ok: res.ok,
          text: `$ ${res.command}\n${res.output || (res.ok ? "完成" : "执行失败")}`,
        },
      }));
      await props.onRefresh();
      props.onToast(res.ok ? `${rtType} 安装/更新成功` : `${rtType} 安装未完成，请查看输出日志`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setInstallLogs((prev) => ({ ...prev, [rtType]: { ok: false, text: msg } }));
      props.onToast(msg);
    } finally {
      setInstallingType(null);
    }
  };

  const openNewMcpForm = () => {
    setEditingMcpId(null);
    setMcpName("");
    setMcpTransport("stdio");
    setMcpCommand("");
    setMcpArgsText("");
    setMcpEnvText("");
    setMcpUrl("");
    setMcpHeadersText("");
    setMcpDesc("");
    setMcpError("");
    setShowMcpForm(true);
  };

  const openEditMcpForm = (srv: GlobalMcpServerRecord) => {
    setEditingMcpId(srv.id);
    setMcpName(srv.name);
    setMcpTransport(srv.transport);
    setMcpCommand(srv.command ?? "");
    setMcpArgsText((srv.args ?? []).join("\n"));
    setMcpEnvText(formatKeyValueLines(srv.env, "="));
    setMcpUrl(srv.url ?? "");
    setMcpHeadersText(formatKeyValueLines(srv.headers, ":"));
    setMcpDesc(srv.description ?? "");
    setMcpError("");
    setShowMcpForm(true);
  };

  const handleSaveMcp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mcpName.trim()) return setMcpError("请填写 MCP 服务器名称");
    if (mcpTransport === "stdio" && !mcpCommand.trim()) return setMcpError("请填写启动命令 (command)");
    if (mcpTransport === "http" && !mcpUrl.trim()) return setMcpError("请填写 HTTP URL");

    const args = mcpArgsText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const env = parseKeyValueLines(mcpEnvText, "=");
    const headers = parseKeyValueLines(mcpHeadersText, ":");

    setMcpSaving(true);
    setMcpError("");
    try {
      const payload = {
        name: mcpName.trim(),
        transport: mcpTransport,
        description: mcpDesc.trim(),
        ...(mcpTransport === "stdio"
          ? { command: mcpCommand.trim(), args, env, url: "", headers: {} }
          : { url: mcpUrl.trim(), headers, command: "", args: [], env: {} }),
      };
      if (editingMcpId) {
        await api.updateMcpServer(editingMcpId, payload);
        props.onToast("MCP 服务器配置已更新");
      } else {
        await api.createMcpServer({ ...payload, enabled: true });
        props.onToast("已添加全局 MCP 服务器");
      }
      setShowMcpForm(false);
      await props.onRefresh();
    } catch (err) {
      setMcpError(err instanceof Error ? err.message : String(err));
    } finally {
      setMcpSaving(false);
    }
  };

  const realRuntimes = props.runtimes.filter((r) => !r.isDebug && r.type !== "mock");
  const mockRuntime = props.runtimes.find((r) => r.type === "mock");

  return (
    <div className="settings-page">
      <div className="settings-topbar">
        <div className="settings-topbar-left">
          <IconSettings size={16} />
          <h2>设置</h2>
          <span className="settings-topbar-sub">智能体 CLI · MCP 服务器 · Bots 管理 · 本地存储路径</span>
        </div>
        <button className="btn sm" onClick={props.onClose}>
          <IconClose size={13} /> 返回工作台
        </button>
      </div>

      <div className="settings-body">
        <aside className="settings-nav">
          <button
            className={`settings-nav-item ${props.activeTab === "runtimes" ? "active" : ""}`}
            onClick={() => props.onTabChange("runtimes")}
          >
            <IconPlug size={15} />
            <span>智能体 CLI</span>
            <span className="settings-nav-badge">
              {realRuntimes.filter((r) => r.available).length}/{realRuntimes.length}
            </span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "mcp" ? "active" : ""}`}
            onClick={() => props.onTabChange("mcp")}
          >
            <IconSettings size={15} />
            <span>MCP 服务器</span>
            <span className="settings-nav-badge">{props.mcpServers.length + 1}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "bots" ? "active" : ""}`}
            onClick={() => props.onTabChange("bots")}
          >
            <IconBot size={15} />
            <span>Bots 设置</span>
            <span className="settings-nav-badge">{props.bots.length}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "storage" ? "active" : ""}`}
            onClick={() => props.onTabChange("storage")}
          >
            <IconFolder size={15} />
            <span>存储与路径</span>
          </button>
        </aside>

        <section className="settings-content">
          {/* ── Tab 1: 本机智能体 CLI ── */}
          {props.activeTab === "runtimes" && (
            <div className="settings-section">
              <div className="settings-section-head">
                <div>
                  <h3>本机智能体（Runtimes）</h3>
                  <p>
                    haoAgent 通过统一适配层直接驱动你电脑上已安装的本地智能体 CLI，复用你的本地订阅与登录态。
                  </p>
                </div>
                <button
                  className="btn sm"
                  disabled={probing}
                  onClick={async () => {
                    setProbing(true);
                    await props.onRefresh();
                    setProbing(false);
                    props.onToast("已重新探测本机智能体");
                  }}
                >
                  <IconRefresh size={13} /> {probing ? "探测中..." : "重新探测"}
                </button>
              </div>

              <div className="settings-card-list">
                {realRuntimes.map((rt) => {
                  const busy = installingType === rt.type;
                  const log = installLogs[rt.type];
                  return (
                    <div key={rt.type} className="settings-card">
                      <div className="settings-card-head">
                        <div>
                          <div className="settings-card-title-row">
                            <span className="settings-card-title">{rt.displayName || rt.type}</span>
                            <span className="pill-tag">{rt.type}</span>
                            <span className={`status-pill ${rt.available ? "ok" : "muted"}`}>
                              {rt.available ? "已安装" : "未安装"}
                            </span>
                          </div>
                          {rt.description && <p className="settings-card-desc">{rt.description}</p>}
                        </div>

                        {rt.installCommand && (
                          <button
                            className={`btn sm ${rt.available ? "" : "primary"}`}
                            disabled={installingType !== null}
                            onClick={() => void handleInstallRuntime(rt.type)}
                          >
                            {busy
                              ? "执行中..."
                              : rt.available
                                ? "检查并更新"
                                : "一键安装"}
                          </button>
                        )}
                      </div>

                      <div className="settings-meta-grid">
                        <div className="settings-meta-item">
                          <span className="settings-meta-label">当前版本</span>
                          <span className="settings-meta-val mono">
                            {rt.available ? rt.version || "已检测到" : "未检测到"}
                          </span>
                        </div>
                        <div className="settings-meta-item">
                          <span className="settings-meta-label">可执行路径</span>
                          <span className="settings-meta-val mono">
                            {rt.available ? rt.binaryPath : rt.hint}
                          </span>
                        </div>
                      </div>

                      {rt.installCommand && (
                        <div className="cmd-row">
                          <div className="cmd-box">
                            <span className="cmd-label">{rt.available ? "更新命令" : "安装命令"}</span>
                            <code>{rt.available ? rt.updateCommand || rt.installCommand : rt.installCommand}</code>
                            <button
                              className="btn-link"
                              onClick={() =>
                                void copyText(
                                  rt.available ? rt.updateCommand || rt.installCommand! : rt.installCommand!,
                                  "已复制命令"
                                )
                              }
                            >
                              复制
                            </button>
                          </div>
                          {rt.loginCommand && (
                            <div className="cmd-box">
                              <span className="cmd-label">登录认证</span>
                              <code>{rt.loginCommand}</code>
                              <button
                                className="btn-link"
                                onClick={() => void copyText(rt.loginCommand!, "已复制登录命令")}
                              >
                                复制
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      <div className="override-row">
                        <input
                          value={binaryDrafts[rt.type] ?? ""}
                          onChange={(e) =>
                            setBinaryDrafts((prev) => ({ ...prev, [rt.type]: e.target.value }))
                          }
                          placeholder={`自定义可执行文件路径（留空自动查找 PATH 中的默认命令）`}
                        />
                        <button className="btn sm" onClick={() => void handleSaveBinaryOverride(rt.type)}>
                          保存路径
                        </button>
                      </div>

                      {log && (
                        <pre className={`install-log ${log.ok ? "ok" : "err"}`}>{log.text}</pre>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="settings-card subtle" style={{ marginTop: 18 }}>
                <div className="settings-card-head">
                  <div>
                    <div className="settings-card-title-row">
                      <span className="settings-card-title">
                        开发者调试模式（{mockRuntime?.displayName || "Mock 模拟器"}）
                      </span>
                      <span className={`status-pill ${developerMode ? "ok" : "muted"}`}>
                        {developerMode ? "已开启" : "已隐藏"}
                      </span>
                    </div>
                    <p className="settings-card-desc">
                      Mock 是内置离线调试适配器，不调用真实大模型、不消耗 Token，仅用于测试多 Bot 协作界面流程。平时保持关闭即可；开启后可在创建或编辑 Bot 时选择 Mock。
                    </p>
                  </div>
                  <button
                    type="button"
                    className={`switch-btn ${developerMode ? "on" : ""}`}
                    onClick={() => void handleToggleDevMode()}
                    aria-label="切换开发者模式"
                  >
                    <span className="switch-knob" />
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ── Tab 2: MCP 服务器 ── */}
          {props.activeTab === "mcp" && (
            <div className="settings-section">
              <div className="settings-section-head">
                <div>
                  <h3>MCP 服务器</h3>
                  <p>
                    管理全局 MCP（Model Context Protocol）扩展服务。启用的全局 MCP 会自动挂载给所有 Bot。
                  </p>
                </div>
                <button className="btn primary sm" onClick={openNewMcpForm}>
                  <IconPlus size={13} /> 添加 MCP 服务器
                </button>
              </div>

              {/* Built-in Hub MCP */}
              <div className="settings-card highlight">
                <div className="settings-card-head">
                  <div>
                    <div className="settings-card-title-row">
                      <span className="settings-card-title">haoagent-hub</span>
                      <span className="pill-tag">内置 Streamable HTTP</span>
                      <span className="status-pill ok">自动注入</span>
                    </div>
                    <p className="settings-card-desc">
                      haoAgent 内置协作控制平面 MCP，自动为每个 Bot 注入跨 Bot 协作与独立记忆能力（不可删除）。
                    </p>
                  </div>
                </div>
                <div className="settings-meta-grid">
                  <div className="settings-meta-item">
                    <span className="settings-meta-label">端点地址</span>
                    <span className="settings-meta-val mono">
                      {props.systemInfo?.hubMcpUrl || "http://127.0.0.1:18790/mcp"}
                    </span>
                  </div>
                  <div className="settings-meta-item">
                    <span className="settings-meta-label">内置工具</span>
                    <div className="tool-chip-row">
                      {["list_bots", "send_to_bot", "post_to_channel", "search_memory", "save_memory", "request_human_input"].map(
                        (t) => (
                          <span key={t} className="pill-tag mono">
                            {t}
                          </span>
                        )
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* Add / Edit MCP Form */}
              {showMcpForm && (
                <form className="settings-card mcp-form" onSubmit={handleSaveMcp}>
                  <div className="settings-card-head">
                    <span className="settings-card-title">
                      {editingMcpId ? "编辑 MCP 服务器" : "新增全局 MCP 服务器"}
                    </span>
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() => setShowMcpForm(false)}
                    >
                      <IconClose size={14} />
                    </button>
                  </div>
                  {mcpError && <div className="inline-error">{mcpError}</div>}

                  <div className="form-row-2">
                    <div className="field">
                      <label>服务器名称 *</label>
                      <input
                        value={mcpName}
                        onChange={(e) => setMcpName(e.target.value)}
                        placeholder="例如：filesystem / github / playwright"
                      />
                    </div>
                    <div className="field">
                      <label>传输协议 *</label>
                      <select
                        value={mcpTransport}
                        onChange={(e) => setMcpTransport(e.target.value as "stdio" | "http")}
                      >
                        <option value="stdio">Stdio（本地子进程命令）</option>
                        <option value="http">HTTP / Streamable HTTP</option>
                      </select>
                    </div>
                  </div>

                  <div className="field">
                    <label>说明（可选）</label>
                    <input
                      value={mcpDesc}
                      onChange={(e) => setMcpDesc(e.target.value)}
                      placeholder="简述该 MCP 提供的工具能力"
                    />
                  </div>

                  {mcpTransport === "stdio" ? (
                    <>
                      <div className="field">
                        <label>启动命令 (command) *</label>
                        <input
                          value={mcpCommand}
                          onChange={(e) => setMcpCommand(e.target.value)}
                          placeholder="例如：npx 或 uvx 或 node"
                        />
                      </div>
                      <div className="form-row-2">
                        <div className="field">
                          <label>命令参数（每行一个参数）</label>
                          <textarea
                            rows={3}
                            value={mcpArgsText}
                            onChange={(e) => setMcpArgsText(e.target.value)}
                            placeholder={"-y\n@modelcontextprotocol/server-filesystem\nD:\\Desktop"}
                          />
                        </div>
                        <div className="field">
                          <label>环境变量（每行 KEY=VALUE）</label>
                          <textarea
                            rows={3}
                            value={mcpEnvText}
                            onChange={(e) => setMcpEnvText(e.target.value)}
                            placeholder={"GITHUB_TOKEN=ghp_xxx"}
                          />
                        </div>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="field">
                        <label>服务 URL *</label>
                        <input
                          value={mcpUrl}
                          onChange={(e) => setMcpUrl(e.target.value)}
                          placeholder="https://example.com/mcp"
                        />
                      </div>
                      <div className="field">
                        <label>请求头（可选，每行 Key: Value）</label>
                        <textarea
                          rows={3}
                          value={mcpHeadersText}
                          onChange={(e) => setMcpHeadersText(e.target.value)}
                          placeholder={"Authorization: Bearer your-token"}
                        />
                      </div>
                    </>
                  )}

                  <div className="mcp-form-actions">
                    <button type="button" className="btn sm" onClick={() => setShowMcpForm(false)}>
                      取消
                    </button>
                    <button type="submit" className="btn primary sm" disabled={mcpSaving}>
                      {mcpSaving ? "保存中..." : "保存 MCP 服务器"}
                    </button>
                  </div>
                </form>
              )}

              {/* External MCP List */}
              <div className="settings-card-list" style={{ marginTop: 14 }}>
                {props.mcpServers.length === 0 ? (
                  <div className="empty-box">
                    尚未配置外部 MCP 服务器。点击右上角「添加 MCP 服务器」即可挂载 filesystem、GitHub、数据库或任意自定义 MCP。
                  </div>
                ) : (
                  props.mcpServers.map((srv) => (
                    <div key={srv.id} className="settings-card">
                      <div className="settings-card-head">
                        <div>
                          <div className="settings-card-title-row">
                            <span className="settings-card-title">{srv.name}</span>
                            <span className="pill-tag">{srv.transport}</span>
                            <span className={`status-pill ${srv.enabled ? "ok" : "muted"}`}>
                              {srv.enabled ? "已启用" : "已停用"}
                            </span>
                          </div>
                          {srv.description && <p className="settings-card-desc">{srv.description}</p>}
                          <div className="settings-meta-val mono" style={{ marginTop: 6 }}>
                            {srv.transport === "stdio"
                              ? `${srv.command || ""} ${(srv.args ?? []).join(" ")}`.trim()
                              : srv.url}
                          </div>
                        </div>

                        <div className="settings-card-actions">
                          <button
                            type="button"
                            className={`switch-btn ${srv.enabled ? "on" : ""}`}
                            title={srv.enabled ? "点击停用" : "点击启用"}
                            onClick={async () => {
                              await api.updateMcpServer(srv.id, { enabled: !srv.enabled });
                              await props.onRefresh();
                              props.onToast(srv.enabled ? `已停用 ${srv.name}` : `已启用 ${srv.name}`);
                            }}
                          >
                            <span className="switch-knob" />
                          </button>
                          <button className="btn sm" onClick={() => openEditMcpForm(srv)}>
                            编辑
                          </button>
                          <button
                            className="btn danger sm"
                            onClick={async () => {
                              await api.deleteMcpServer(srv.id);
                              await props.onRefresh();
                              props.onToast(`已删除 MCP 服务器 ${srv.name}`);
                            }}
                          >
                            <IconTrash size={13} />
                          </button>
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {/* ── Tab 3: Bots 设置 ── */}
          {props.activeTab === "bots" && (
            <div className="settings-section">
              <div className="settings-section-head">
                <div>
                  <h3>Bots 设置</h3>
                  <p>集中管理每个 Bot 的底层智能体、工作区目录、权限策略、人设与独立记忆路径。</p>
                </div>
                <button className="btn primary sm" onClick={props.onOpenCreateBot}>
                  <IconPlus size={13} /> 创建新 Bot
                </button>
              </div>

              {props.bots.length === 0 ? (
                <div className="empty-box">
                  还没有任何 Bot。点击右上角「创建新 Bot」创建你的第一个智能体成员。
                </div>
              ) : (
                <div className="bot-settings-layout">
                  <div className="bot-settings-list">
                    {props.bots.map((b) => (
                      <button
                        key={b.id}
                        type="button"
                        className={`bot-settings-item ${selectedBotId === b.id ? "active" : ""}`}
                        onClick={() => setSelectedBotId(b.id)}
                      >
                        <span className="avatar sm">{b.name.slice(0, 1).toUpperCase()}</span>
                        <div className="bot-settings-item-meta">
                          <div className="bot-settings-item-name">
                            <span>{b.name}</span>
                            {b.isMaster && <span className="pill-tag">主</span>}
                          </div>
                          <div className="bot-settings-item-sub">
                            {b.runtimeType} {!b.enabled ? "· 已停用" : ""}
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>

                  {selectedBot && (
                    <div className="settings-card bot-settings-detail">
                      <div className="form-row-2">
                        <div className="field">
                          <label>显示名称（目录 ID: @{selectedBot.id}）</label>
                          <input value={botName} onChange={(e) => setBotName(e.target.value)} />
                        </div>
                        <div className="field">
                          <label>一句话职责定位</label>
                          <input value={botRole} onChange={(e) => setBotRole(e.target.value)} />
                        </div>
                      </div>

                      <div className="form-row-2">
                        <div className="field">
                          <label>底层本地智能体</label>
                          <select
                            value={botRuntime}
                            onChange={(e) => setBotRuntime(e.target.value as RuntimeType)}
                          >
                            <option value="claude-sdk">Claude Code (claude-sdk)</option>
                            <option value="codex-app">OpenAI Codex (codex-app)</option>
                            <option value="acp">ACP 标准协议 (acp)</option>
                            {(developerMode || botRuntime === "mock") && (
                              <option value="mock">Mock 调试模拟器 (mock)</option>
                            )}
                          </select>
                        </div>
                        <div className="field">
                          <label>指定模型（可选）</label>
                          <input
                            list="settings-bot-model-list"
                            value={botModel}
                            onChange={(e) => setBotModel(e.target.value)}
                            placeholder="留空沿用 CLI 默认，或下拉选择 / 手动输入"
                          />
                          <datalist id="settings-bot-model-list">
                            {(props.runtimes.find((r) => r.type === botRuntime)?.models ?? []).map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.label}
                              </option>
                            ))}
                          </datalist>
                        </div>
                      </div>

                      <div className="form-row-2">
                        <div className="field">
                          <label>工作区目录</label>
                          <input
                            value={botWorkspace}
                            onChange={(e) => setBotWorkspace(e.target.value)}
                            placeholder={
                              props.systemInfo?.settings.defaultWorkspaceRoot ||
                              (props.systemInfo?.botsDir
                                ? `${props.systemInfo.botsDir}\\${selectedBot.id}\\workspace`
                                : "留空使用该 Bot 独立默认工作区")
                            }
                          />
                        </div>
                        <div className="field">
                          <label>高风险权限审批策略</label>
                          <select
                            value={botApproval}
                            onChange={(e) => setBotApproval(e.target.value as ApprovalPolicy)}
                          >
                            <option value="auto-safe">常规放行，危险操作询问</option>
                            <option value="ask-all">全部写入与命令均需确认</option>
                            <option value="full-auto">全自动放行（谨慎）</option>
                          </select>
                        </div>
                      </div>

                      <div className="field">
                        <label>人设说明（保存至 persona.md）</label>
                        <textarea
                          rows={4}
                          value={botPersona}
                          onChange={(e) => setBotPersona(e.target.value)}
                        />
                      </div>

                      <div className="bot-settings-flags">
                        <label className="checkbox-row">
                          <input
                            type="checkbox"
                            checked={botIsMaster}
                            onChange={(e) => setBotIsMaster(e.target.checked)}
                          />
                          <span>设为默认主 Bot</span>
                        </label>
                        <label className="checkbox-row">
                          <input
                            type="checkbox"
                            checked={botEnabled}
                            onChange={(e) => setBotEnabled(e.target.checked)}
                          />
                          <span>启用此 Bot</span>
                        </label>
                      </div>

                      <div className="bot-paths-box">
                        <div className="path-row">
                          <span className="path-label">人设文件</span>
                          <code className="path-val">{selectedBot.personaPath}</code>
                          <button
                            className="btn-link"
                            onClick={() => void copyText(selectedBot.personaPath, "已复制人设路径")}
                          >
                            复制
                          </button>
                        </div>
                        <div className="path-row">
                          <span className="path-label">记忆文件</span>
                          <code className="path-val">{selectedBot.memoryPath}</code>
                          <button
                            className="btn-link"
                            onClick={() => void copyText(selectedBot.memoryPath, "已复制记忆路径")}
                          >
                            复制
                          </button>
                        </div>
                        <div className="path-row">
                          <span className="path-label">实际工作区</span>
                          <code className="path-val">
                            {selectedBot.workspaceRoot ||
                              props.systemInfo?.settings.defaultWorkspaceRoot ||
                              (props.systemInfo?.botsDir
                                ? `${props.systemInfo.botsDir}\\${selectedBot.id}\\workspace`
                                : "独立默认工作区")}
                          </code>
                        </div>
                      </div>

                      <div className="mcp-form-actions">
                        <button
                          className="btn danger sm"
                          onClick={async () => {
                            const id = selectedBot.id;
                            await api.deleteBot(id);
                            props.onBotDeleted(id);
                            await props.onRefresh();
                            props.onToast(`已删除 Bot「${selectedBot.name}」`);
                          }}
                        >
                          <IconTrash size={13} /> 删除 Bot
                        </button>
                        <button
                          className="btn primary sm"
                          disabled={botSaving}
                          onClick={async () => {
                            setBotSaving(true);
                            try {
                              await api.updateBot(selectedBot.id, {
                                name: botName.trim() || selectedBot.name,
                                role: botRole.trim() || selectedBot.role,
                                persona: botPersona,
                                runtimeType: botRuntime,
                                runtimeConfig: {
                                  ...selectedBot.runtimeConfig,
                                  model: botModel.trim() || undefined,
                                },
                                workspaceRoot: botWorkspace.trim(),
                                approvalPolicy: botApproval,
                                isMaster: botIsMaster,
                                enabled: botEnabled,
                              });
                              await props.onRefresh();
                              props.onToast("Bot 设置已保存");
                            } finally {
                              setBotSaving(false);
                            }
                          }}
                        >
                          <IconCheck size={13} /> {botSaving ? "保存中..." : "保存更改"}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* ── Tab 4: 存储与路径 ── */}
          {props.activeTab === "storage" && (
            <div className="settings-section">
              <div className="settings-section-head">
                <div>
                  <h3>存储与本地路径</h3>
                  <p>
                    所有配置、独立记忆与工作区均保存在你的本机磁盘（可通过环境变量 <code>HAOAGENT_DATA_DIR</code> 修改根目录）。
                  </p>
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-title" style={{ marginBottom: 10 }}>
                  全局默认工作区
                </div>
                <p className="settings-card-desc" style={{ marginBottom: 10 }}>
                  当群聊和单个 Bot 均未指定工作区时，优先使用此处配置的目录；若此处也留空，则自动使用每个 Bot 的独立目录{" "}
                  <code>{props.systemInfo?.botsDir || "~/.haoagent/bots"}\&lt;botId&gt;\workspace</code>。
                </p>
                <div className="override-row">
                  <input
                    value={defaultWsDraft}
                    onChange={(e) => setDefaultWsDraft(e.target.value)}
                    placeholder="例如：D:\Desktop\MyProjects（留空则为每个 Bot 自动隔离独立工作区）"
                  />
                  <button
                    className="btn primary sm"
                    onClick={async () => {
                      await api.updateSettings({ defaultWorkspaceRoot: defaultWsDraft.trim() });
                      await props.onRefresh();
                      props.onToast("全局默认工作区已保存");
                    }}
                  >
                    保存
                  </button>
                </div>
              </div>

              <div className="settings-card" style={{ marginTop: 14 }}>
                <div className="settings-card-title" style={{ marginBottom: 10 }}>
                  本地文件与服务位置
                </div>
                <div className="bot-paths-box" style={{ marginTop: 0 }}>
                  {[
                    { label: "数据根目录", val: props.systemInfo?.dataDir || "~/.haoagent" },
                    {
                      label: "配置与索引数据库",
                      val: props.systemInfo?.dbPath || "~/.haoagent/haoagent.db",
                    },
                    {
                      label: "Bots 人设与记忆目录",
                      val: props.systemInfo?.botsDir || "~/.haoagent/bots",
                    },
                    {
                      label: "Daemon API",
                      val: props.systemInfo?.daemonUrl || "http://127.0.0.1:18790",
                    },
                    {
                      label: "Hub MCP 端点",
                      val: props.systemInfo?.hubMcpUrl || "http://127.0.0.1:18790/mcp",
                    },
                  ].map((item) => (
                    <div key={item.label} className="path-row">
                      <span className="path-label">{item.label}</span>
                      <code className="path-val">{item.val}</code>
                      <button
                        className="btn-link"
                        onClick={() => void copyText(item.val, `已复制${item.label}`)}
                      >
                        复制
                      </button>
                    </div>
                  ))}
                </div>
                {props.systemInfo && (
                  <div className="settings-env-foot">
                    <span>版本：v{props.systemInfo.version}</span>
                    <span>平台：{props.systemInfo.platform}</span>
                    <span>Node：{props.systemInfo.nodeVersion}</span>
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
