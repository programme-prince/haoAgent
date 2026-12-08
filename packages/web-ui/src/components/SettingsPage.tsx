import { AvatarPicker, BotAvatar } from "./BotAvatar.js";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import type {
  ApprovalPolicy,
  BotConfig,
  CreateGlobalMcpInput,
  DiscoveredMcpServer,
  GlobalMcpServerRecord,
  RuntimeHealthInfo,
  RuntimeType,
  SystemInfoResponse,
} from "@haoagent/shared";
import { api, type RuntimeLoginMode, type RuntimeLoginResult } from "../api.js";
import {
  IconBot,
  IconCheck,
  IconClose,
  IconCopy,
  IconExternalLink,
  IconFolder,
  IconLink,
  IconMoreHorizontal,
  IconPlug,
  IconPlus,
  IconRefresh,
  IconSettings,
  IconTerminal,
  IconTrash,
  IconWrench,
} from "../icons.js";
import { AddMcpCatalogModal, CustomMcpModal, type McpPresetItem } from "./McpModals.js";

export type SettingsTab = "runtimes" | "mcp" | "bots" | "storage";

function formatChineseList(items: string[]): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} 和 ${items[1]}`;
  return `${items.slice(0, -1).join("、")} 和 ${items[items.length - 1]}`;
}

function getRuntimeAccent(type: RuntimeType): { label: string; bg: string; fg: string } {
  switch (type) {
    case "claude-sdk":
      return { label: "C", bg: "#fff1eb", fg: "#d95f2b" };
    case "codex-app":
      return { label: "O", bg: "#f3f4f6", fg: "#111827" };
    case "acp":
      return { label: "A", bg: "#f0fdfa", fg: "#0f766e" };
    default:
      return { label: "M", bg: "#f3f4f6", fg: "#6b7280" };
  }
}

function formatShortVersion(version?: string): string {
  if (!version) return "已安装";
  const match = version.match(/\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/);
  return match ? `v${match[0]}` : version;
}

export function SettingsPage(props: {
  activeTab: SettingsTab;
  initialBotId?: string;
  onTabChange: (tab: SettingsTab) => void;
  onClose: () => void;
  systemInfo: SystemInfoResponse | null;
  runtimes: RuntimeHealthInfo[];
  mcpServers: GlobalMcpServerRecord[];
  bots: BotConfig[];
  onRefresh: (forceRuntimeRefresh?: boolean) => Promise<void>;
  onOpenCreateBot: () => void;
  onBotDeleted: (botId: string) => void;
  onToast: (msg: string) => void;
}) {
  const developerMode = props.systemInfo?.settings.developerMode ?? false;

  // ── Runtimes state ──
  const [binaryDrafts, setBinaryDrafts] = useState<Record<string, string>>({});
  const [busyRuntime, setBusyRuntime] = useState<{
    type: RuntimeType;
    action: "install" | "update" | "login";
  } | null>(null);
  const [actionLogs, setActionLogs] = useState<
    Record<string, { ok: boolean; text: string; visible: boolean }>
  >({});
  const [openRuntimeMenu, setOpenRuntimeMenu] = useState<RuntimeType | null>(null);
  const [expandedPathRuntime, setExpandedPathRuntime] = useState<RuntimeType | null>(null);
  const [probing, setProbing] = useState(false);
  const [loginSessions, setLoginSessions] = useState<
    Partial<Record<RuntimeType, RuntimeLoginResult & { showOutput?: boolean }>>
  >({});
  const [copiedLoginKey, setCopiedLoginKey] = useState<string>("");

  // ── MCP discovery & modal state ──
  const [discoveredMcps, setDiscoveredMcps] = useState<DiscoveredMcpServer[]>([]);
  const [discoveredSources, setDiscoveredSources] = useState<string[]>([]);
  const [mcpRefreshing, setMcpRefreshing] = useState(false);
  const [importingKey, setImportingKey] = useState<string | null>(null);
  const [openDiscoveredMenu, setOpenDiscoveredMenu] = useState<string | null>(null);
  const [showMcpCatalog, setShowMcpCatalog] = useState(false);
  const [showCustomMcpModal, setShowCustomMcpModal] = useState(false);
  const [editingMcpServer, setEditingMcpServer] = useState<GlobalMcpServerRecord | null>(null);
  const [customMcpDraft, setCustomMcpDraft] = useState<{
    quickValue?: string;
    config?: Partial<CreateGlobalMcpInput>;
    expandDetails?: boolean;
  } | null>(null);

  // ── Bots management state ──
  const [selectedBotId, setSelectedBotId] = useState(props.initialBotId || "");
  const [botName, setBotName] = useState("");
  const [botAvatar, setBotAvatar] = useState("");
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
    if (props.initialBotId) {
      setSelectedBotId(props.initialBotId);
    }
  }, [props.initialBotId]);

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
    setBotAvatar(selectedBot.avatar);
    setBotRole(selectedBot.role);
    setBotRuntime(selectedBot.runtimeType);
    setBotModel(selectedBot.runtimeConfig.model ?? "");
    setBotWorkspace(selectedBot.workspaceRoot);
    setBotApproval(selectedBot.approvalPolicy);
    setBotPersona(selectedBot.persona);
    setBotIsMaster(selectedBot.isMaster);
    setBotEnabled(selectedBot.enabled);
  }, [selectedBot]);

  const loadDiscoveredMcps = useCallback(async () => {
    try {
      const res = await api.listDiscoveredMcpServers();
      setDiscoveredMcps(res.servers);
      setDiscoveredSources(res.scannedSources);
    } catch {
      // ignore discovery errors
    }
  }, []);

  useEffect(() => {
    if (props.activeTab === "mcp") {
      void loadDiscoveredMcps();
    }
  }, [props.activeTab, props.mcpServers.length, loadDiscoveredMcps]);

  useEffect(() => {
    const closeMenus = () => {
      setOpenRuntimeMenu(null);
      setOpenDiscoveredMenu(null);
    };
    window.addEventListener("click", closeMenus);
    return () => window.removeEventListener("click", closeMenus);
  }, []);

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
      await props.onRefresh(true);
      setExpandedPathRuntime(null);
      props.onToast(`已保存 ${rtType} 可执行文件路径并重新检测`);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRuntimeInstallOrUpdate = async (rt: RuntimeHealthInfo, action: "install" | "update") => {
    setBusyRuntime({ type: rt.type, action });
    setOpenRuntimeMenu(null);
    try {
      const res =
        action === "update" ? await api.updateRuntime(rt.type) : await api.installRuntime(rt.type);
      setActionLogs((prev) => ({
        ...prev,
        [rt.type]: {
          ok: res.ok,
          text: res.output || (res.ok ? "执行完成" : "执行失败"),
          visible: !res.ok,
        },
      }));
      await props.onRefresh(true);
      const name = rt.displayName || rt.type;
      if (res.ok) {
        const ver = res.runtime.version ? ` (${formatShortVersion(res.runtime.version)})` : "";
        props.onToast(action === "update" ? `${name} 已更新至最新版${ver}` : `${name} 安装完成${ver}`);
      } else {
        props.onToast(`${name} ${action === "update" ? "更新" : "安装"}未完成，请展开日志查看原因`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionLogs((prev) => ({ ...prev, [rt.type]: { ok: false, text: msg, visible: true } }));
      props.onToast(msg);
    } finally {
      setBusyRuntime(null);
    }
  };

  const handleRuntimeLogin = async (
    rt: RuntimeHealthInfo,
    mode: RuntimeLoginMode = "link"
  ) => {
    setBusyRuntime({ type: rt.type, action: "login" });
    setOpenRuntimeMenu(null);
    if (mode !== "terminal") {
      setLoginSessions((prev) => ({
        ...prev,
        [rt.type]: {
          ok: true,
          launched: true,
          mode,
          status: "waiting",
          command: rt.loginCommand || "",
          message: "正在生成登录链接，请稍候…",
          showOutput: prev[rt.type]?.showOutput ?? false,
        },
      }));
    }
    try {
      const res = await api.loginRuntime(rt.type, mode);
      if (mode === "terminal") {
        setLoginSessions((prev) => {
          const next = { ...prev };
          delete next[rt.type];
          return next;
        });
        props.onToast(res.message);
      } else {
        setLoginSessions((prev) => ({
          ...prev,
          [rt.type]: { ...res, showOutput: prev[rt.type]?.showOutput ?? false },
        }));
        if (res.status === "success") {
          props.onToast(`${rt.displayName || rt.type} 已完成登录`);
          await props.onRefresh(true);
        } else if (res.loginUrl) {
          props.onToast("已生成登录链接，请点击打开完成授权");
        } else if (!res.ok) {
          props.onToast(res.message);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setLoginSessions((prev) => ({
        ...prev,
        [rt.type]: {
          ok: false,
          launched: false,
          mode,
          status: "failed",
          command: rt.loginCommand || "",
          message: msg,
          output: msg,
          showOutput: true,
        },
      }));
      props.onToast(msg);
    } finally {
      setBusyRuntime(null);
    }
  };

  const handleCancelRuntimeLogin = async (type: RuntimeType) => {
    try {
      await api.cancelRuntimeLogin(type);
    } catch {
      // ignore cancel errors
    }
    setLoginSessions((prev) => {
      const next = { ...prev };
      delete next[type];
      return next;
    });
  };

  const copyLoginSnippet = async (key: string, text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedLoginKey(key);
      setTimeout(() => setCopiedLoginKey((cur) => (cur === key ? "" : cur)), 1800);
      props.onToast(`已复制${label}`);
    } catch {
      props.onToast("复制失败");
    }
  };

  // Poll active waiting login sessions until browser OAuth finishes
  const waitingLoginTypes = useMemo(
    () =>
      (Object.entries(loginSessions) as Array<[RuntimeType, RuntimeLoginResult | undefined]>)
        .filter(([, s]) => s && s.mode !== "terminal" && s.status === "waiting")
        .map(([t]) => t),
    [loginSessions]
  );

  useEffect(() => {
    if (waitingLoginTypes.length === 0) return;
    let alive = true;
    const timer = window.setInterval(() => {
      for (const rtType of waitingLoginTypes) {
        api
          .getRuntimeLoginStatus(rtType)
          .then(({ login }) => {
            if (!alive || !login) return;
            setLoginSessions((prev) => {
              const cur = prev[rtType];
              if (!cur) return prev;
              const becameSuccess = cur.status !== "success" && login.status === "success";
              if (becameSuccess) {
                props.onToast("CLI 授权登录已完成");
                void props.onRefresh(true);
              }
              return {
                ...prev,
                [rtType]: { ...login, showOutput: cur.showOutput },
              };
            });
          })
          .catch(() => {});
      }
    }, 1500);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [waitingLoginTypes.join(",")]);

  // ── MCP Actions ──
  const existingMcpNames = useMemo(
    () => new Set(props.mcpServers.map((s) => s.name.trim().toLowerCase())),
    [props.mcpServers]
  );

  const openBlankCustomMcp = () => {
    setShowMcpCatalog(false);
    setEditingMcpServer(null);
    setCustomMcpDraft(null);
    setShowCustomMcpModal(true);
  };

  const openPresetCustomMcp = (preset: McpPresetItem) => {
    setShowMcpCatalog(false);
    setEditingMcpServer(null);
    setCustomMcpDraft({
      quickValue: preset.quickValue,
      config: preset.config,
      expandDetails: Boolean(preset.needsDetails),
    });
    setShowCustomMcpModal(true);
  };

  const openEditMcp = (srv: GlobalMcpServerRecord) => {
    setEditingMcpServer(srv);
    setCustomMcpDraft(null);
    setShowCustomMcpModal(true);
  };

  const openImportAndEditDiscovered = (srv: DiscoveredMcpServer) => {
    setOpenDiscoveredMenu(null);
    setEditingMcpServer(null);
    setCustomMcpDraft({
      quickValue:
        srv.transport === "http"
          ? srv.url ?? ""
          : [srv.command ?? "", ...(srv.args ?? [])].filter(Boolean).join(" "),
      config: {
        name: srv.name,
        transport: srv.transport,
        url: srv.url,
        headers: srv.headers,
        command: srv.command,
        args: srv.args,
        env: srv.env,
        description: `导入自 ${srv.sources.join(", ")}`,
        enabled: true,
      },
      expandDetails: true,
    });
    setShowCustomMcpModal(true);
  };

  const handleImportDiscovered = async (srv: DiscoveredMcpServer) => {
    setImportingKey(srv.key);
    try {
      await api.createMcpServer({
        name: srv.name,
        transport: srv.transport,
        ...(srv.transport === "http"
          ? { url: srv.url, headers: srv.headers ?? {} }
          : { command: srv.command, args: srv.args ?? [], env: srv.env ?? {} }),
        description: `导入自 ${srv.sources.join(", ")}`,
        enabled: true,
      });
      await props.onRefresh();
      await loadDiscoveredMcps();
      props.onToast(`已将「${srv.name}」移至 haoAgent`);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingKey(null);
    }
  };

  const handleSaveSingleMcp = async (input: CreateGlobalMcpInput, editingId: string | null) => {
    if (editingId) {
      await api.updateMcpServer(editingId, input);
      props.onToast(`已更新 MCP 服务器「${input.name}」`);
    } else {
      await api.createMcpServer(input);
      props.onToast(`已添加 MCP 服务器「${input.name}」`);
    }
    await props.onRefresh();
    await loadDiscoveredMcps();
  };

  const handleSaveBatchMcp = async (inputs: CreateGlobalMcpInput[]) => {
    let added = 0;
    for (const item of inputs) {
      await api.createMcpServer(item);
      added++;
    }
    await props.onRefresh();
    await loadDiscoveredMcps();
    props.onToast(`已批量添加 ${added} 个 MCP 服务器`);
  };

  const realRuntimes = props.runtimes.filter((r) => !r.isDebug && r.type !== "mock");
  const installedRuntimes = realRuntimes.filter((r) => r.available);
  const installableRuntimes = realRuntimes.filter((r) => !r.available);
  const mockRuntime = props.runtimes.find((r) => r.type === "mock");

  const activeDiscoveredSources = useMemo(() => {
    const found = new Set<string>();
    for (const s of discoveredMcps) {
      for (const src of s.sources) found.add(src);
    }
    return found.size > 0 ? Array.from(found) : discoveredSources;
  }, [discoveredMcps, discoveredSources]);

  const renderRuntimeRow = (rt: RuntimeHealthInfo, installed: boolean) => {
    const accent = getRuntimeAccent(rt.type);
    const isBusy = busyRuntime?.type === rt.type;
    const isUpdating = isBusy && busyRuntime?.action === "update";
    const isInstalling = isBusy && busyRuntime?.action === "install";
    const isLoggingIn = isBusy && busyRuntime?.action === "login";
    const log = actionLogs[rt.type];
    const pathOpen = expandedPathRuntime === rt.type;
    const menuOpen = openRuntimeMenu === rt.type;

    return (
      <div key={rt.type} className="cli-row-wrap">
        <div className={`cli-row ${installed ? "" : "muted-row"}`}>
          <div
            className="cli-row-icon"
            style={{
              background: installed ? accent.bg : "#f3f4f6",
              color: installed ? accent.fg : "#9ca3af",
            }}
          >
            <span>{accent.label}</span>
          </div>

          <div className="cli-row-info">
            <div className="cli-row-title-line">
              <span className="cli-row-title">{rt.displayName || rt.type}</span>
              {installed && rt.version && (
                <span className="cli-version-badge mono">{formatShortVersion(rt.version)}</span>
              )}
              {installed && rt.hasUpdate && rt.latestVersion && (
                <span className="cli-update-badge">有新版本 v{rt.latestVersion}</span>
              )}
              {installed && !rt.hasUpdate && rt.latestVersion && (
                <span className="cli-latest-badge">已是最新</span>
              )}
            </div>
            <div className="cli-row-sub mono" title={installed ? rt.binaryPath : rt.description}>
              {installed
                ? rt.binaryPath || rt.description || rt.type
                : rt.description || rt.hint || rt.type}
            </div>
          </div>

          <div className="cli-row-actions">
            {installed ? (
              <>
                {rt.canUpdate !== false && rt.installCommand && (rt.hasUpdate || isUpdating) && (
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={busyRuntime !== null}
                    onClick={() => void handleRuntimeInstallOrUpdate(rt, "update")}
                  >
                    {isUpdating ? "更新中..." : "更新"}
                  </button>
                )}
                {(rt.canLogin || rt.loginCommand) && (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={busyRuntime !== null}
                    onClick={() => void handleRuntimeLogin(rt, "link")}
                  >
                    <IconLink size={13} />
                    {isLoggingIn ? "获取链接中..." : "登录"}
                  </button>
                )}
              </>
            ) : (
              rt.canInstall !== false &&
              rt.installCommand && (
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={busyRuntime !== null}
                  onClick={() => void handleRuntimeInstallOrUpdate(rt, "install")}
                >
                  {isInstalling ? "安装中..." : "安装"}
                </button>
              )
            )}

            <div className="row-menu-anchor" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="icon-btn"
                title="更多操作"
                onClick={() => setOpenRuntimeMenu(menuOpen ? null : rt.type)}
              >
                <IconMoreHorizontal size={15} />
              </button>

              {menuOpen && (
                <div className="row-dropdown-menu">
                  <button
                    type="button"
                    className="row-dropdown-item"
                    onClick={() => {
                      setOpenRuntimeMenu(null);
                      setExpandedPathRuntime(pathOpen ? null : rt.type);
                    }}
                  >
                    {pathOpen ? "收起路径设置" : "自定义可执行路径"}
                  </button>
                  {log && (
                    <button
                      type="button"
                      className="row-dropdown-item"
                      onClick={() => {
                        setOpenRuntimeMenu(null);
                        setActionLogs((prev) => ({
                          ...prev,
                          [rt.type]: { ...log, visible: !log.visible },
                        }));
                      }}
                    >
                      {log.visible ? "隐藏执行日志" : "查看执行日志"}
                    </button>
                  )}
                  <button
                    type="button"
                    className="row-dropdown-item"
                    onClick={async () => {
                      setOpenRuntimeMenu(null);
                      setProbing(true);
                      await props.onRefresh(true);
                      setProbing(false);
                      props.onToast(`已重新检测 ${rt.displayName || rt.type}`);
                    }}
                  >
                    重新检测
                  </button>
                  {installed && rt.canUpdate !== false && rt.installCommand && !rt.hasUpdate && (
                    <button
                      type="button"
                      className="row-dropdown-item"
                      disabled={busyRuntime !== null}
                      onClick={() => void handleRuntimeInstallOrUpdate(rt, "update")}
                    >
                      重新安装最新版
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        {loginSessions[rt.type] && (() => {
          const login = loginSessions[rt.type]!;
          const isWaiting = login.status === "waiting";
          const isSuccess = login.status === "success";
          const isFailed = login.status === "failed";
          const urlCopyKey = `${rt.type}:url`;
          const codeCopyKey = `${rt.type}:code`;
          return (
            <div className="cli-login-panel">
              <div className="cli-login-head">
                <div className="cli-login-status-row">
                  <span
                    className={`cli-login-status-pill ${
                      isSuccess ? "is-success" : isFailed ? "is-error" : "is-waiting"
                    }`}
                  >
                    {isSuccess
                      ? "已完成登录"
                      : isFailed
                        ? "登录未完成"
                        : login.loginUrl
                          ? "等待浏览器授权"
                          : "正在获取登录链接"}
                  </span>
                  <span className="cli-login-msg">{login.message}</span>
                </div>
                <button
                  type="button"
                  className="icon-btn"
                  title={isWaiting ? "取消登录" : "关闭"}
                  aria-label={isWaiting ? "取消登录" : "关闭"}
                  onClick={() => void handleCancelRuntimeLogin(rt.type)}
                >
                  <IconClose size={12} />
                </button>
              </div>

              {login.loginUrl && (
                <div className="cli-login-link-card">
                  <div className="cli-login-link-row">
                    <a
                      href={login.loginUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="cli-login-url mono"
                      title={login.loginUrl}
                    >
                      {login.loginUrl}
                    </a>
                    <div className="cli-login-link-btns">
                      <a
                        href={login.loginUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="btn primary sm"
                      >
                        <IconExternalLink size={12} />
                        <span>打开登录链接</span>
                      </a>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() =>
                          void copyLoginSnippet(urlCopyKey, login.loginUrl!, "登录链接")
                        }
                      >
                        {copiedLoginKey === urlCopyKey ? (
                          <>
                            <IconCheck size={12} />
                            <span>已复制</span>
                          </>
                        ) : (
                          <>
                            <IconCopy size={12} />
                            <span>复制链接</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {login.userCode && (
                <div className="cli-login-code-card">
                  <span className="cli-login-code-label">一次性验证码</span>
                  <code className="cli-login-code-value">{login.userCode}</code>
                  <button
                    type="button"
                    className="btn xs"
                    onClick={() =>
                      void copyLoginSnippet(codeCopyKey, login.userCode!, "验证码")
                    }
                  >
                    {copiedLoginKey === codeCopyKey ? (
                      <>
                        <IconCheck size={11} />
                        <span>已复制</span>
                      </>
                    ) : (
                      <>
                        <IconCopy size={11} />
                        <span>复制验证码</span>
                      </>
                    )}
                  </button>
                </div>
              )}

              <div className="cli-login-foot">
                <div className="cli-login-foot-actions">
                  <button
                    type="button"
                    className="btn-link"
                    disabled={busyRuntime !== null}
                    onClick={() => void handleRuntimeLogin(rt, "link")}
                  >
                    重新获取链接
                  </button>
                  {rt.type === "codex-app" && (
                    <button
                      type="button"
                      className="btn-link"
                      disabled={busyRuntime !== null}
                      onClick={() => void handleRuntimeLogin(rt, "device")}
                    >
                      改用设备码登录
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-link"
                    disabled={busyRuntime !== null}
                    onClick={() => void handleRuntimeLogin(rt, "terminal")}
                  >
                    <IconTerminal size={11} /> 改用终端打开
                  </button>
                  {login.output && (
                    <button
                      type="button"
                      className="btn-link"
                      onClick={() =>
                        setLoginSessions((prev) => ({
                          ...prev,
                          [rt.type]: prev[rt.type]
                            ? { ...prev[rt.type]!, showOutput: !prev[rt.type]!.showOutput }
                            : undefined,
                        }))
                      }
                    >
                      {login.showOutput ? "收起输出" : "查看 CLI 输出"}
                    </button>
                  )}
                </div>
                {isWaiting && (
                  <button
                    type="button"
                    className="btn xs"
                    onClick={() => void handleCancelRuntimeLogin(rt.type)}
                  >
                    取消等待
                  </button>
                )}
              </div>

              {login.showOutput && login.output && (
                <pre className={`install-log ${isFailed ? "err" : "ok"}`} style={{ marginTop: 8 }}>
                  {login.output}
                </pre>
              )}
            </div>
          );
        })()}

        {pathOpen && (
          <div className="cli-row-drawer">
            <div className="cli-drawer-label">自定义可执行文件路径（留空自动从系统 PATH 检测）</div>
            <div className="override-row" style={{ marginTop: 6 }}>
              <input
                value={binaryDrafts[rt.type] ?? ""}
                onChange={(e) =>
                  setBinaryDrafts((prev) => ({ ...prev, [rt.type]: e.target.value }))
                }
                placeholder="例如：C:\Users\...\claude.exe（留空自动查找默认命令）"
              />
              <button
                type="button"
                className="btn sm primary"
                onClick={() => void handleSaveBinaryOverride(rt.type)}
              >
                保存
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={() => setExpandedPathRuntime(null)}
              >
                取消
              </button>
            </div>
          </div>
        )}

        {log && log.visible && (
          <div className="cli-row-log-wrap">
            <div className="cli-row-log-head">
              <span>{log.ok ? "执行输出" : "执行失败日志"}</span>
              <button
                type="button"
                className="icon-btn"
                onClick={() =>
                  setActionLogs((prev) => ({
                    ...prev,
                    [rt.type]: { ...log, visible: false },
                  }))
                }
              >
                <IconClose size={12} />
              </button>
            </div>
            <pre className={`install-log ${log.ok ? "ok" : "err"}`} style={{ marginTop: 6 }}>
              {log.text}
            </pre>
          </div>
        )}
      </div>
    );
  };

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
              {installedRuntimes.length}/{realRuntimes.length}
            </span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "mcp" ? "active" : ""}`}
            onClick={() => props.onTabChange("mcp")}
          >
            <IconWrench size={15} />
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
          {/* ── Tab 1: 智能体 CLI ── */}
          {props.activeTab === "runtimes" && (
            <div className="settings-section">
              <div className="settings-section-head">
                <div>
                  <h3>智能体 CLI</h3>
                  <p>
                    点击按钮即可直接安装、更新或登录本机智能体 CLI，无需手动复制命令到终端。
                  </p>
                </div>
              </div>

              {/* 已安装分组 */}
              <div className="cli-group-header">
                <div className="cli-group-title-wrap">
                  <h4>已安装</h4>
                  <span className="cli-count-pill">{installedRuntimes.length} 已检测</span>
                </div>
                <button
                  type="button"
                  className="btn-ghost sm cli-refresh-btn"
                  disabled={probing}
                  onClick={async () => {
                    setProbing(true);
                    await props.onRefresh(true);
                    setProbing(false);
                    props.onToast("已刷新本机智能体状态与版本信息");
                  }}
                >
                  <IconRefresh size={13} /> {probing ? "刷新中..." : "刷新"}
                </button>
              </div>

              <div className="cli-group-card">
                {installedRuntimes.length === 0 ? (
                  <div className="cli-empty-row">
                    尚未检测到已安装的智能体 CLI，请在下方「可安装」列表中点击「安装」按钮直接安装。
                  </div>
                ) : (
                  installedRuntimes.map((rt) => renderRuntimeRow(rt, true))
                )}
              </div>

              {/* 可安装分组 */}
              {installableRuntimes.length > 0 && (
                <>
                  <div className="cli-group-header" style={{ marginTop: 24 }}>
                    <div className="cli-group-title-wrap">
                      <h4>可安装</h4>
                      <span className="cli-count-pill">{installableRuntimes.length} 代理</span>
                    </div>
                  </div>
                  <div className="cli-group-card">
                    {installableRuntimes.map((rt) => renderRuntimeRow(rt, false))}
                  </div>
                </>
              )}

              {/* 开发者调试模式 */}
              <div className="settings-card subtle" style={{ marginTop: 22 }}>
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
              <div className="mcp-page-header">
                <h3>MCP 服务器</h3>
                <p>你的智能体可以使用的服务器。更改将应用于新会话</p>
              </div>
              <div className="mcp-divider" />

              {/* 来自你的智能体（自动发现） */}
              {discoveredMcps.length > 0 && (
                <div className="mcp-block">
                  <div className="mcp-block-head">
                    <div>
                      <h4>来自你的智能体</h4>
                      <p>
                        在 {formatChineseList(activeDiscoveredSources)} 中找到 {discoveredMcps.length} 个服务器
                      </p>
                    </div>
                  </div>

                  <div className="mcp-server-stack">
                    {discoveredMcps.map((srv) => {
                      const menuOpen = openDiscoveredMenu === srv.key;
                      const importing = importingKey === srv.key;
                      return (
                        <div key={srv.key} className="mcp-row-card">
                          <div className="mcp-row-icon">
                            <IconWrench size={16} />
                          </div>
                          <div className="mcp-row-main">
                            <div className="mcp-row-name">{srv.name}</div>
                            <div className="mcp-row-sub">{srv.sources.join(", ")}</div>
                          </div>
                          <div className="mcp-row-actions">
                            {srv.imported ? (
                              <span className="status-pill ok">已在 haoAgent</span>
                            ) : (
                              <button
                                type="button"
                                className="btn sm"
                                disabled={importing}
                                onClick={() => void handleImportDiscovered(srv)}
                              >
                                {importing ? "导入中..." : "移至 haoAgent"}
                              </button>
                            )}
                            <div className="row-menu-anchor" onClick={(e) => e.stopPropagation()}>
                              <button
                                type="button"
                                className="icon-btn"
                                title="更多选项"
                                onClick={() => setOpenDiscoveredMenu(menuOpen ? null : srv.key)}
                              >
                                <IconMoreHorizontal size={15} />
                              </button>
                              {menuOpen && (
                                <div className="row-dropdown-menu">
                                  <button
                                    type="button"
                                    className="row-dropdown-item"
                                    onClick={() => openImportAndEditDiscovered(srv)}
                                  >
                                    导入并自定义编辑
                                  </button>
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* 你的服务器 */}
              <div className="mcp-block">
                <div className="mcp-block-head row-between">
                  <h4>你的服务器</h4>
                  <button
                    type="button"
                    className="btn-ghost sm cli-refresh-btn"
                    disabled={mcpRefreshing}
                    onClick={async () => {
                      setMcpRefreshing(true);
                      await Promise.all([props.onRefresh(), loadDiscoveredMcps()]);
                      setMcpRefreshing(false);
                      props.onToast("已刷新 MCP 服务器列表");
                    }}
                  >
                    <IconRefresh size={13} /> {mcpRefreshing ? "刷新中..." : "刷新"}
                  </button>
                </div>

                <div className="mcp-server-stack">
                  {/* Built-in Hub MCP */}
                  <div className="mcp-row-card builtin">
                    <div className="mcp-row-icon builtin">
                      <IconPlug size={16} />
                    </div>
                    <div className="mcp-row-main">
                      <div className="mcp-row-name-line">
                        <span className="mcp-row-name">haoagent-hub</span>
                        <span className="pill-tag">内置 HTTP</span>
                        <span className="status-pill ok">自动注入</span>
                      </div>
                      <div className="mcp-row-sub mono">
                        {props.systemInfo?.hubMcpUrl || "http://127.0.0.1:18790/mcp"}
                      </div>
                    </div>
                  </div>

                  {/* User custom & imported MCP servers */}
                  {props.mcpServers.map((srv) => (
                    <div key={srv.id} className="mcp-row-card">
                      <div className="mcp-row-icon">
                        <IconWrench size={16} />
                      </div>
                      <div className="mcp-row-main">
                        <div className="mcp-row-name-line">
                          <span className="mcp-row-name">{srv.name}</span>
                          <span className="pill-tag">{srv.transport}</span>
                          {!srv.enabled && <span className="status-pill muted">已停用</span>}
                        </div>
                        <div className="mcp-row-sub mono">
                          {srv.transport === "stdio"
                            ? `${srv.command || ""} ${(srv.args ?? []).join(" ")}`.trim()
                            : srv.url}
                        </div>
                        {srv.description && <div className="mcp-row-desc">{srv.description}</div>}
                      </div>

                      <div className="mcp-row-actions">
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
                        <button type="button" className="btn sm" onClick={() => openEditMcp(srv)}>
                          编辑
                        </button>
                        <button
                          type="button"
                          className="btn danger sm"
                          title="删除"
                          onClick={async () => {
                            await api.deleteMcpServer(srv.id);
                            await props.onRefresh();
                            await loadDiscoveredMcps();
                            props.onToast(`已删除 MCP 服务器 ${srv.name}`);
                          }}
                        >
                          <IconTrash size={13} />
                        </button>
                      </div>
                    </div>
                  ))}

                  {/* + 添加服务器 卡片按钮 */}
                  <button
                    type="button"
                    className="mcp-add-card-btn"
                    onClick={() => setShowMcpCatalog(true)}
                  >
                    <span className="mcp-add-dashed-box">
                      <IconPlus size={16} />
                    </span>
                    <span className="mcp-add-card-label">添加服务器</span>
                  </button>
                </div>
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
                        <BotAvatar value={b.avatar} size="sm" />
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
                          <label>群聊代理权限</label>
                          <select
                            value={botApproval}
                            onChange={(e) => setBotApproval(e.target.value as ApprovalPolicy)}
                          >
                            <option value="auto-safe">原生自动审查</option>
                            <option value="ask-all">全部写入与命令均需确认</option>
                            <option value="full-auto">全自动放行（谨慎）</option>
                          </select>
                        </div>
                      </div>

                      <AvatarPicker value={botAvatar} onChange={setBotAvatar} />
                      <div className="field">
                        <label>人设说明（保存至 SOUL.md）</label>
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
                                avatar: botAvatar,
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
                      label: "群聊共享工作区目录",
                      val: props.systemInfo?.groupsDir || "~/.haoagent/groups",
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

      {/* ── MCP 添加目录弹窗 ── */}
      {showMcpCatalog && (
        <AddMcpCatalogModal
          existingNames={existingMcpNames}
          onClose={() => setShowMcpCatalog(false)}
          onSelectCustom={openBlankCustomMcp}
          onSelectPreset={openPresetCustomMcp}
        />
      )}

      {/* ── 自定义 MCP 服务器弹窗 ── */}
      {showCustomMcpModal && (
        <CustomMcpModal
          editingServer={editingMcpServer}
          initialDraft={customMcpDraft}
          onClose={() => {
            setShowCustomMcpModal(false);
            setEditingMcpServer(null);
            setCustomMcpDraft(null);
          }}
          onSaveSingle={handleSaveSingleMcp}
          onSaveBatch={handleSaveBatchMcp}
        />
      )}
    </div>
  );
}
