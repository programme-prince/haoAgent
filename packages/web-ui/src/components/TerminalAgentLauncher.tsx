import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TerminalAgentId, TerminalAgentInfo } from "@haoagent/shared";
import { i18n } from "../i18n/index.js";
import zhCNTerminal from "../locales/zh-CN/terminal.json";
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
  if (agent === "antigravity") return "agy --resume";
  return `${agent} --session`;
}

/** `broken` means the CLI is on disk but cannot run — that is not "not installed". */
export function isBrokenAgent(info: TerminalAgentInfo): boolean {
  return !info.available && info.status === "broken";
}

export function agentStatusLabel(info: TerminalAgentInfo): string {
  if (info.available) {
    if (info.version) {
      return i18n.isInitialized
        ? i18n.t("terminal:agent.status.installedVersion", { version: info.version })
        : zhCNTerminal.agent.status.installedVersion.replace("{{version}}", info.version);
    }
    return i18n.isInitialized
      ? i18n.t("terminal:agent.status.installed")
      : zhCNTerminal.agent.status.installed;
  }
  if (isBrokenAgent(info)) {
    return i18n.isInitialized
      ? i18n.t("terminal:agent.status.broken")
      : zhCNTerminal.agent.status.broken;
  }
  return i18n.isInitialized
    ? i18n.t("terminal:agent.status.missing")
    : zhCNTerminal.agent.status.missing;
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
  const { t } = useTranslation("terminal");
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
  const dshOverride = context?.binaryOverrides?.dsh || "";
  const antigravityOverride = context?.binaryOverrides?.antigravity || "";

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
      if (dshOverride) overrides.dsh = dshOverride;
      if (antigravityOverride) overrides.antigravity = antigravityOverride;
      const result = await bridge.agents(overrides);
      setAgents(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("agent.errors.probeFailed"));
      setAgents([]);
    } finally {
      setLoading(false);
    }
  }, [codexOverride, claudeOverride, opencodeOverride, piOverride, dshOverride, antigravityOverride, t]);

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
      case "dsh":
        return dshOverride;
      case "antigravity":
        return antigravityOverride;
    }
  }

  function launchAgent(info: TerminalAgentInfo, mode: "new" | "resume") {
    if (!info.available) return;
    if (mode === "resume" && (!resumeOption?.sessionId || resumeOption.busy || resumeOption.agent !== info.id)) return;
    const targetDir = mode === "resume" && resumeOption?.cwd ? resumeOption.cwd : trimmedDir;
    if (!targetDir) {
      setError(t("agent.errors.directoryRequired"));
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
      aria-label={t("agent.title")}
    >
      <header className="term-dialog-head">
        <div className="term-dialog-title-group">
          <span className="term-dialog-icon" aria-hidden="true">
            <IconBot size={15} />
          </span>
          <div className="term-dialog-heading">
            <strong>{t("agent.title")}</strong>
            <span className="term-dialog-sub">{t("agent.subtitle")}</span>
          </div>
        </div>
        <div className="term-agent-head-actions">
          <button
            type="button"
            className="icon-btn"
            title={t("agent.refreshAria")}
            aria-label={t("agent.refreshAria")}
            disabled={loading}
            onClick={() => void probe()}
          >
            <IconRefresh size={14} />
          </button>
          <button type="button" className="icon-btn" title={t("actions.close")} aria-label={t("actions.close")} onClick={dismiss}>
            <IconClose />
          </button>
        </div>
      </header>

      <div className="term-dialog-body">
        <div className="term-agent-dir-section">
          <label className="term-field-label" htmlFor="term-agent-cwd">
            {t("agent.dirLabel")}
          </label>
          <div className="term-input-row">
            <input
              id="term-agent-cwd"
              aria-label={t("agent.dirAria")}
              value={directory}
              placeholder={t("agent.dirPlaceholder")}
              onChange={(e) => {
                setDirectory(e.target.value);
                if (error) setError("");
              }}
            />
            {window.__HAOAGENT_CHOOSE_PROJECT__ && (
              <button
                type="button"
                className="btn sm term-browse-btn"
                title={t("shared.browseTitle")}
                onClick={() => void pickDirectory()}
              >
                <IconFolder size={13} />
                <span>{t("shared.browse")}</span>
              </button>
            )}
          </div>
          {presets.length > 0 && (
            <div className="term-agent-presets" aria-label={t("agent.presetsAria")}>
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
              {t("agent.loading")}
            </div>
          )}
          {orderedAgents.map((info) => {
            const resume = resumeOption?.agent === info.id ? resumeOption : undefined;
            const resumeReason = !resume?.sessionId
              ? t("agent.resumeNoSessionId")
              : resume.busy ? t("agent.resumeBusy") : "";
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
                      <span>{t("agent.launchNew")}</span>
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
                      {resume.sessionId && <span>{t("agent.resumeThreadPrefix")}<code>{shortSessionId(resume.sessionId)}</code></span>}
                      <span className="term-agent-resume-hint">
                        {resumeReason || t("agent.resumeHint", { command: resumeCommandLabel(info.id) })}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn sm term-agent-resume-btn"
                      disabled={Boolean(resumeReason)}
                      onClick={() => launchAgent(info, "resume")}
                    >
                      {t("agent.resumeButton")}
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
                        {copiedId === info.id ? t("shared.copied") : isBrokenAgent(info) ? t("agent.copyReinstall") : t("agent.copyInstall")}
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
                          {t("agent.runtimeSettings")}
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
