import { useCallback, useEffect, useState } from "react";
import type { TerminalAgentId, TerminalAgentInfo } from "@haoagent/shared";
import { IconBot, IconClose, IconFolder, IconRefresh } from "../icons.js";
import type { CreateAgentTerminalOptions } from "../use-terminals.js";

export interface TerminalAgentDirectoryPreset {
  label: string;
  path: string;
}

export interface TerminalAgentResumeOption {
  agent: TerminalAgentId;
  sessionId: string;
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

  const probe = useCallback(async () => {
    const bridge = window.__HAOAGENT_TERMINAL__;
    if (!bridge) return;
    setLoading(true);
    setError("");
    try {
      const overrides: Partial<Record<TerminalAgentId, string>> = {};
      if (codexOverride) overrides.codex = codexOverride;
      if (claudeOverride) overrides.claude = claudeOverride;
      const result = await bridge.agents(overrides);
      setAgents(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : "检测本地智能体 CLI 失败");
      setAgents([]);
    } finally {
      setLoading(false);
    }
  }, [codexOverride, claudeOverride]);

  useEffect(() => {
    void probe();
  }, [probe]);

  const trimmedDir = directory.trim();
  const resumeOption = context?.resumeOption;

  function launchAgent(info: TerminalAgentInfo, mode: "new" | "resume") {
    if (!info.available) return;
    const targetDir = mode === "resume" && resumeOption?.cwd ? resumeOption.cwd : trimmedDir;
    if (!targetDir) {
      setError("请先指定一个有效的本地工作目录。");
      return;
    }
    const override = info.id === "codex" ? codexOverride : claudeOverride;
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
      onKeyDown={(e) => {
        if (e.key === "Escape") dismiss();
      }}
    >
      <header>
        <strong className="term-agent-title">
          <IconBot size={15} />
          <span>启动智能体 CLI</span>
        </strong>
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

      <div className="term-agent-relation" role="note">
        <strong>独立交互式 CLI 会话</strong>
        <span>
          默认打开全新的本地 CLI 终端，与当前 haoAgent 聊天会话隔离（不继承聊天记录、Bot 人设或记忆，终端内交互也不会写回聊天消息）。
        </span>
      </div>

      <div className="term-agent-dir-section">
        <label>
          工作目录
          <div className="term-agent-dir-row">
            <input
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
                className="btn btn-secondary"
                title="浏览本地目录"
                onClick={() => void pickDirectory()}
              >
                <IconFolder size={13} />
                <span>浏览</span>
              </button>
            )}
          </div>
        </label>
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

      {error && <span role="alert">{error}</span>}

      <div className="term-agent-list">
        {loading && !agents && (
          <div className="term-agent-loading" role="status">
            正在检测本机 Codex CLI 与 Claude Code…
          </div>
        )}
        {(agents ?? []).map((info) => {
          const canResumeHere = Boolean(
            info.available && resumeOption && resumeOption.agent === info.id && resumeOption.sessionId
          );
          const resumeBusy = Boolean(canResumeHere && resumeOption?.busy);
          return (
            <div key={info.id} className="term-agent-card" data-agent={info.id} data-available={info.available}>
              <div className="term-agent-card-top">
                <div className="term-agent-card-meta">
                  <strong>{info.displayName}</strong>
                  <span className={`term-agent-pill ${info.available ? "ok" : "missing"}`}>
                    {info.available ? (info.version ? `已安装 · ${info.version}` : "已安装") : "未检测到"}
                  </span>
                </div>
                {info.available && (
                  <button
                    type="button"
                    className="btn term-agent-launch-btn"
                    disabled={!trimmedDir}
                    onClick={() => launchAgent(info, "new")}
                  >
                    启动新会话
                  </button>
                )}
              </div>

              {info.binaryPath && (
                <div className="term-agent-path" title={info.binaryPath}>
                  路径：{info.binaryPath}
                </div>
              )}

              {info.available && canResumeHere && resumeOption && (
                <div className="term-agent-resume-row">
                  <div className="term-agent-resume-copy">
                    <span>
                      当前聊天存在底层线程 <code>{shortSessionId(resumeOption.sessionId)}</code>
                    </span>
                    <span className="term-agent-resume-hint">
                      {resumeBusy
                        ? "当前聊天正在运行，请等待空闲后再续接底层 CLI。"
                        : `将执行 ${info.id === "codex" ? "codex resume" : "claude --resume"}；终端内操作不会自动同步到聊天气泡。`}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary term-agent-resume-btn"
                    disabled={resumeBusy}
                    onClick={() => launchAgent(info, "resume")}
                  >
                    续接底层 CLI
                  </button>
                </div>
              )}

              {!info.available && (
                <div className="term-agent-missing">
                  <span className="term-agent-hint">{info.hint || `请先安装 ${info.displayName}。`}</span>
                  <div className="term-agent-install-row">
                    <code>{info.installCommand}</code>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => copyInstallCommand(info)}
                    >
                      {copiedId === info.id ? "已复制" : "复制命令"}
                    </button>
                    {context?.onOpenRuntimeSettings && (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => {
                          dismiss();
                          context.onOpenRuntimeSettings?.();
                        }}
                      >
                        打开引擎设置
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
  );
}
