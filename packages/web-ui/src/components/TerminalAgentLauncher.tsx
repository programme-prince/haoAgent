import { useCallback, useEffect, useMemo, useState } from "react";
import type { TerminalAgentId, TerminalAgentInfo } from "@haoagent/shared";
import { IconBot, IconClose, IconFolder, IconPlay, IconRefresh, RuntimeBrandIcon } from "../icons.js";
import type { CreateAgentTerminalOptions } from "../use-terminals.js";

export interface TerminalAgentDirectoryPreset {
  label: string;
  path: string;
}

export interface TerminalAgentResumeOption {
  agent: TerminalAgentId;
  sessionId?: string;
  cwd?: string;
  busy: boolean;
  channelName: string;
}

export interface TerminalAgentContext {
  directoryPresets: TerminalAgentDirectoryPreset[];
  binaryOverrides?: Partial<Record<TerminalAgentId, string>>;
  resumeOption?: TerminalAgentResumeOption;
  onOpenRuntimeSettings?: () => void;
}

function shortSessionId(id: string): string {
  return id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

function resumeCommandLabel(agent: TerminalAgentId): string {
  if (agent === "codex") return "codex resume";
  if (agent === "claude") return "claude --resume";
  return `${agent} --session`;
}

/** `broken` means the CLI is on disk but cannot run — that is not "not installed". */
export function isBrokenAgent(info: TerminalAgentInfo): boolean {
  return !info.available && info.status === "broken";
}

export function agentStatusLabel(info: TerminalAgentInfo): string {
  if (info.available) return info.version ? `已安装 · ${info.version}` : "已安装";
  return isBrokenAgent(info) ? "安装不完整" : "未检测到";
}

export function agentPillClass(info: TerminalAgentInfo): string {
  if (info.available) return "ok";
  return isBrokenAgent(info) ? "broken" : "missing";
}

export function TerminalAgentLauncher({
  context,
  defaultCwd,
  onLaunch,
  dismiss,
}: {
  context?: TerminalAgentContext;
  defaultCwd: string;
  onLaunch: (options: CreateAgentTerminalOptions) => void;
  dismiss: () => void;
}) {
  const presets = context?.directoryPresets ?? [];
  const initialDir = presets[0]?.path || defaultCwd || "";
  const [directory, setDirectory] = useState(initialDir);
  const [agents, setAgents] = useState<TerminalAgentInfo[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [copiedId, setCopiedId] = useState<string>("");

  const codexOverride = context?.binaryOverrides?.codex || "";
  const claudeOverride = context?.binaryOverrides?.claude || "";
  const opencodeOverride = context?.binaryOverrides?.opencode || "";
  const piOverride = context?.binaryOverrides?.pi || "";

  const probe = useCallback(async () => {
    const bridge = window.__HAOAGENT_TERMINAL__;
    if (!bridge) return;
    setLoading(true);
    setError("");
    try {
      const overrides: Partial<Record<TerminalAgentId, string>> = {};
      if (codexOverride) overrides.codex = codexOverride;
      if (claudeOverride) overrides.claude = claudeOverride;
      if (opencodeOverride) overrides.opencode = opencodeOverride;
      if (piOverride) overrides.pi = piOverride;
      const result = await bridge.agents(overrides);
      setAgents(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : "检测本地智能体 CLI 失败");
      setAgents([]);
    } finally {
      setLoading(false);
    }
  }, [codexOverride, claudeOverride, opencodeOverride, piOverride]);

  useEffect(() => {
    void probe();
  }, [probe]);

  const orderedAgents = useMemo(() => {
    if (!agents) return [];
    const rank = (info: TerminalAgentInfo): number => {
      if (info.available) return 0;
      return info.status === "broken" ? 1 : 2;
    };
    return [...agents].sort((a, b) => rank(a) - rank(b));
  }, [agents]);

  const trimmedDir = directory.trim();
  const resumeOption = context?.resumeOption;

  function resolveOverride(id: TerminalAgentId): string {
    switch (id) {
      case "codex":
        return codexOverride;
      case "claude":
        return claudeOverride;
      case "opencode":
        return opencodeOverride;
      case "pi":
        return piOverride;
    }
  }

  function launchAgent(info: TerminalAgentInfo, mode: "new" | "resume") {
    if (!info.available) return;
    if (mode === "resume" && (!resumeOption?.sessionId || resumeOption.busy || resumeOption.agent !== info.id)) return;
    const targetDir = mode === "resume" && resumeOption?.cwd ? resumeOption.cwd : trimmedDir;
    if (!targetDir) {
      setError("请先指定一个有效的本地工作目录。");
      return;
    }
    const override = resolveOverride(info.id);
    onLaunch({
      agent: info.id,
      cwd: targetDir,
      mode,
      resumeSessionId: mode === "resume" ? resumeOption?.sessionId : undefined,
      binaryOverride: override || undefined,
      sourceChannelName: mode === "resume" ? resumeOption?.channelName : undefined,
    });
    dismiss();
  }

  async function pickDirectory() {
    const picked = await window.__HAOAGENT_CHOOSE_PROJECT__?.();
    if (picked) {
      setDirectory(picked);
      setError("");
    }
  }

  function copyInstallCommand(info: TerminalAgentInfo) {
    void navigator.clipboard.writeText(info.installCommand).then(() => {
      setCopiedId(info.id);
      window.setTimeout(() => setCopiedId((prev) => (prev === info.id ? "" : prev)), 1800);
    });
  }

  return (
    <div
      className="term-options term-agent-launcher"
      role="dialog"
      aria-modal="true"
      aria-label="启动智能体 CLI"
    >
      <header className="term-dialog-head">
        <div className="term-dialog-title-group">
          <span className="term-dialog-icon" aria-hidden="true">
            <IconBot size={15} />
          </span>
          <div className="term-dialog-heading">
            <strong>启动智能体 CLI</strong>
            <span className="term-dialog-sub">独立交互式终端，与当前 haoAgent 聊天会话隔离</span>
          </div>
        </div>
        <div className="term-agent-head-actions">
          <button
            type="button"
            className="icon-btn"
            title="重新检测已安装的 CLI"
            aria-label="重新检测已安装的 CLI"
            disabled={loading}
            onClick={() => void probe()}
          >
            <IconRefresh size={14} />
          </button>
          <button type="button" className="icon-btn" title="关闭" aria-label="关闭" onClick={dismiss}>
            <IconClose />
          </button>
        </div>
      </header>

      <div className="term-dialog-body">
        <div className="term-agent-dir-section">
          <label className="term-field-label" htmlFor="term-agent-cwd">
            工作目录
          </label>
          <div className="term-input-row">
            <input
              id="term-agent-cwd"
              aria-label="智能体工作目录"
              value={directory}
              placeholder="输入或选择本地工作目录"
              onChange={(e) => {
                setDirectory(e.target.value);
                if (error) setError("");
              }}
            />
            {window.__HAOAGENT_CHOOSE_PROJECT__ && (
              <button
                type="button"
                className="btn sm term-browse-btn"
                title="浏览本地目录"
                onClick={() => void pickDirectory()}
              >
                <IconFolder size={13} />
                <span>浏览</span>
              </button>
            )}
          </div>
          {presets.length > 0 && (
            <div className="term-agent-presets" aria-label="快捷目录">
              {presets.map((preset) => (
                <button
                  key={`${preset.label}:${preset.path}`}
                  type="button"
                  className={`term-agent-preset${trimmedDir === preset.path ? " active" : ""}`}
                  title={preset.path}
                  onClick={() => {
                    setDirectory(preset.path);
                    setError("");
                  }}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          )}
        </div>

        {error && (
          <div className="term-alert" role="alert">
            {error}
          </div>
        )}

        <div className="term-agent-list">
          {loading && !agents && (
            <div className="term-agent-loading" role="status">
              正在检测本机 Codex、Claude Code、OpenCode 与 Pi CLI…
            </div>
          )}
          {orderedAgents.map((info) => {
            const resume = resumeOption?.agent === info.id ? resumeOption : undefined;
            const resumeReason = !resume?.sessionId
              ? "该历史会话只记录了文件路径，无法提取 Pi 会话 ID，无法续接。"
              : resume.busy ? "当前聊天正在运行，请等待空闲后再续接底层 CLI。" : "";
            return (
              <div
                key={info.id}
                className={`term-agent-card${info.available ? "" : isBrokenAgent(info) ? " is-broken" : " is-missing"}`}
                data-agent={info.id}
                data-available={info.available}
                data-status={info.status ?? (info.available ? "ready" : "missing")}
              >
                <div className="term-agent-card-top">
                  <div className="term-agent-card-meta">
                    <span className="term-agent-brand-icon" aria-hidden="true">
                      <RuntimeBrandIcon type={info.runtimeType} size={16} />
                    </span>
                    <strong>{info.displayName}</strong>
                    <span className={`term-agent-pill ${agentPillClass(info)}`}>
                      {agentStatusLabel(info)}
                    </span>
                  </div>
                  {info.available && (
                    <button
                      type="button"
                      className="term-cmd-run-btn term-agent-launch-btn"
                      disabled={!trimmedDir}
                      onClick={() => launchAgent(info, "new")}
                    >
                      <IconPlay size={11} />
                      <span>启动新会话</span>
                    </button>
                  )}
                </div>

                {info.binaryPath && (
                  <div className="term-agent-path" title={info.binaryPath}>
                    {info.binaryPath}
                  </div>
                )}

                {info.available && resume && (
                  <div className="term-agent-resume-row">
                    <div className="term-agent-resume-copy">
                      {resume.sessionId && <span>当前聊天存在底层线程 <code>{shortSessionId(resume.sessionId)}</code></span>}
                      <span className="term-agent-resume-hint">
                        {resumeReason || `将执行 ${resumeCommandLabel(info.id)}；终端内操作不会自动同步到聊天气泡。`}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn sm term-agent-resume-btn"
                      disabled={Boolean(resumeReason)}
                      onClick={() => launchAgent(info, "resume")}
                    >
                      续接底层 CLI
                    </button>
                  </div>
                )}

                {!info.available && (
                  <div className="term-agent-missing">
                    {info.hint && (
                      <div className={`term-agent-hint${isBrokenAgent(info) ? " is-broken" : ""}`}>{info.hint}</div>
                    )}
                    <div className="term-agent-install-row">
                      <code>{info.installCommand}</code>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => copyInstallCommand(info)}
                      >
                        {copiedId === info.id ? "已复制" : isBrokenAgent(info) ? "复制重装命令" : "复制安装命令"}
                      </button>
                      {context?.onOpenRuntimeSettings && (
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => {
                            dismiss();
                            context.onOpenRuntimeSettings?.();
                          }}
                        >
                          引擎设置
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
