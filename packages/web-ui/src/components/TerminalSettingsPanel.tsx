import React, { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  cloneDefaultTerminalPreferences,
  type TerminalDaemonSessionInfo,
  type TerminalPreferencesConfig,
  type TerminalPreferencesPatch,
  type TerminalQuickCommand,
  type TerminalQuickCommandScope,
  type TerminalShell,
  type TerminalSystemInfo,
} from "@haoagent/shared";
import { confirmDialog } from "../app-dialog.js";
import { fonts, shellNames } from "../terminal-preferences.js";
import { IconPlus, IconRefresh, IconTrash } from "../icons.js";
import { InspectorCompactSelect } from "./InspectorSelect.js";

const SCROLLBACK_PRESETS = [5000, 10000, 25000, 50000] as const;

export function TerminalSettingsPanel(props: {
  preferences: TerminalPreferencesConfig;
  onSave: (patch: TerminalPreferencesPatch) => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation("settings");
  const prefs = props.preferences ?? cloneDefaultTerminalPreferences();
  const desktopTerm = (window as Window & { __HAOAGENT_TERMINAL__?: import("@haoagent/shared").DesktopTerminal })
    .__HAOAGENT_TERMINAL__;

  const [saving, setSaving] = useState(false);
  const [sysInfo, setSysInfo] = useState<TerminalSystemInfo | null>(null);
  const [availableShells, setAvailableShells] = useState<TerminalShell[]>(
    desktopTerm?.windows ? ["powershell", "cmd"] : ["shell"]
  );
  const [sessions, setSessions] = useState<TerminalDaemonSessionInfo[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(false);

  const [dirDraft, setDirDraft] = useState(prefs.defaultDirectory);
  const [wordSepDraft, setWordSepDraft] = useState(prefs.wordSeparator);
  const [customScrollbackDraft, setCustomScrollbackDraft] = useState(String(prefs.scrollback));
  const [maxTermDraft, setMaxTermDraft] = useState(String(prefs.maxTerminals));

  // Quick commands state
  const [cmdSearch, setCmdSearch] = useState("");
  const [cmdScopeFilter, setCmdScopeFilter] = useState<"all" | TerminalQuickCommandScope>("all");
  const [showAddCmd, setShowAddCmd] = useState(false);
  const [newCmdLabel, setNewCmdLabel] = useState("");
  const [newCmdText, setNewCmdText] = useState("");
  const [newCmdScope, setNewCmdScope] = useState<TerminalQuickCommandScope>("global");

  useEffect(() => setDirDraft(prefs.defaultDirectory), [prefs.defaultDirectory]);
  useEffect(() => setWordSepDraft(prefs.wordSeparator), [prefs.wordSeparator]);
  useEffect(() => setCustomScrollbackDraft(String(prefs.scrollback)), [prefs.scrollback]);
  useEffect(() => setMaxTermDraft(String(prefs.maxTerminals)), [prefs.maxTerminals]);

  const refreshSessions = useCallback(async () => {
    if (!desktopTerm?.listSessions) return;
    setLoadingSessions(true);
    try {
      const res = await desktopTerm.listSessions();
      setSessions(res.sessions ?? []);
    } catch {
      setSessions([]);
    } finally {
      setLoadingSessions(false);
    }
  }, [desktopTerm]);

  useEffect(() => {
    void desktopTerm?.shells().then(setAvailableShells).catch(() => {});
    void desktopTerm?.getSystemInfo?.().then(setSysInfo).catch(() => {});
    void refreshSessions();
  }, [desktopTerm, refreshSessions]);

  const save = async (patch: TerminalPreferencesPatch) => {
    setSaving(true);
    try {
      await props.onSave(patch);
      if (
        desktopTerm?.setRuntimeConfig &&
        (patch.maxTerminals !== undefined ||
          patch.powershellVersion !== undefined ||
          patch.workspaceShellHistory !== undefined)
      ) {
        await desktopTerm.setRuntimeConfig({
          maxTerminals: patch.maxTerminals ?? prefs.maxTerminals,
          powershellVersion: patch.powershellVersion ?? prefs.powershellVersion,
          workspaceShellHistory: patch.workspaceShellHistory ?? prefs.workspaceShellHistory,
        });
      }
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("terminal.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleRelaunchAdmin = async () => {
    if (!desktopTerm?.relaunchAsAdmin) return;
    const ok = await confirmDialog(t("terminal.admin.confirmBody"), {
      title: t("terminal.admin.confirmTitle"),
      confirmLabel: t("terminal.admin.relaunchBtn"),
    });
    if (!ok) return;
    const res = await desktopTerm.relaunchAsAdmin();
    if (!res.ok) props.onToast(res.error || t("terminal.admin.relaunchFailed"));
  };

  const handleStopSession = async (id: string) => {
    await desktopTerm?.stopSession?.(id);
    await refreshSessions();
    props.onToast(t("terminal.sessions.stoppedOne"));
  };

  const handleStopAll = async () => {
    if (
      !(await confirmDialog(t("terminal.sessions.stopAllConfirm"), {
        title: t("terminal.sessions.stopAllTitle"),
        confirmLabel: t("terminal.sessions.stopAll"),
      }))
    ) {
      return;
    }
    await desktopTerm?.stopAllSessions?.();
    await refreshSessions();
    props.onToast(t("terminal.sessions.stoppedAll"));
  };

  const handleRestartDaemon = async () => {
    if (
      !(await confirmDialog(t("terminal.sessions.restartDaemonConfirm"), {
        title: t("terminal.sessions.restartDaemon"),
        confirmLabel: t("terminal.sessions.restartDaemon"),
      }))
    ) {
      return;
    }
    const res = await desktopTerm?.restartDaemon?.();
    await refreshSessions();
    props.onToast(res?.ok ? t("terminal.sessions.daemonRestarted") : t("terminal.sessions.daemonRestartFailed"));
  };

  const handleAddQuickCommand = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCmdLabel.trim() || !newCmdText.trim()) return;
    const nextItem: TerminalQuickCommand = {
      id: crypto.randomUUID(),
      label: newCmdLabel.trim(),
      command: newCmdText.trim(),
      scope: newCmdScope,
      createdAt: Date.now(),
    };
    await save({ quickCommands: [...prefs.quickCommands, nextItem] });
    setNewCmdLabel("");
    setNewCmdText("");
    setShowAddCmd(false);
    props.onToast(t("terminal.quickCommands.addedToast"));
  };

  const handleDeleteQuickCommand = async (id: string) => {
    await save({ quickCommands: prefs.quickCommands.filter((c) => c.id !== id) });
  };

  const filteredQuickCommands = prefs.quickCommands.filter((item) => {
    if (cmdScopeFilter !== "all" && item.scope !== cmdScopeFilter) return false;
    if (!cmdSearch.trim()) return true;
    const q = cmdSearch.trim().toLowerCase();
    return item.label.toLowerCase().includes(q) || item.command.toLowerCase().includes(q);
  });

  const isWindows = sysInfo?.platform === "win32" || Boolean(desktopTerm?.windows);
  const runningSessions = sessions.filter((s) => s.status === "running");

  return (
    <div className="settings-section">
      <div className="settings-section-head">
        <div>
          <h3>{t("terminal.title")}</h3>
          <p className="settings-desc">{t("terminal.description")}</p>
        </div>
      </div>

      {/* Windows Admin Mode */}
      {isWindows && desktopTerm && (
        <div className="settings-card">
          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">
                {t("terminal.admin.label")}
                <span className={`settings-mini-pill ${sysInfo?.isAdmin ? "is-warn" : ""}`}>
                  {sysInfo?.isAdmin ? t("terminal.admin.elevated") : t("terminal.admin.standard")}
                </span>
              </div>
              <div className="settings-kv-desc">{t("terminal.admin.desc")}</div>
            </div>
            {!sysInfo?.isAdmin && (
              <button type="button" className="btn-secondary" onClick={() => void handleRelaunchAdmin()}>
                {t("terminal.admin.relaunchBtn")}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Shell & Appearance */}
      <div className="settings-card">
        <div className="settings-card-title" style={{ marginBottom: 10 }}>
          {t("terminal.sections.shellAppearance")}
        </div>
        <div className="settings-kv-list">
          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("terminal.defaultShell.label")}</div>
              <div className="settings-kv-desc">{t("terminal.defaultShell.desc")}</div>
            </div>
            <div className="settings-segmented">
              {availableShells.map((sh) => (
                <button
                  key={sh}
                  type="button"
                  disabled={saving}
                  className={`settings-seg-btn ${(prefs.defaultShell || availableShells[0]) === sh ? "active" : ""}`}
                  onClick={() => void save({ defaultShell: sh })}
                >
                  {shellNames[sh] || sh}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("terminal.defaultDir.label")}</div>
              <div className="settings-kv-desc">{t("terminal.defaultDir.desc")}</div>
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <input
                type="text"
                className="settings-input"
                value={dirDraft}
                onChange={(e) => setDirDraft(e.target.value)}
                placeholder={t("terminal.defaultDir.placeholder")}
                style={{ width: 220 }}
              />
              <button
                type="button"
                className="btn-secondary"
                disabled={saving || dirDraft.trim() === prefs.defaultDirectory}
                onClick={() => void save({ defaultDirectory: dirDraft.trim() })}
              >
                {t("common.save")}
              </button>
            </div>
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("terminal.theme.label")}</div>
              <div className="settings-kv-desc">{t("terminal.theme.desc")}</div>
            </div>
            <div className="settings-segmented">
              {(["dark", "light"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  disabled={saving}
                  className={`settings-seg-btn ${prefs.theme === mode ? "active" : ""}`}
                  onClick={() => void save({ theme: mode })}
                >
                  {t(`terminal.theme.modes.${mode}`)}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("terminal.font.label")}</div>
              <div className="settings-kv-desc">{t("terminal.font.desc")}</div>
            </div>
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <InspectorCompactSelect
                ariaLabel={t("terminal.font.label")}
                value={prefs.fontFamily || "system"}
                disabled={saving}
                options={fonts.map((f) => ({
                  value: f,
                  label: f === "system" ? t("terminal.font.systemDefault") : f,
                }))}
                onChange={(v) => void save({ fontFamily: v === "system" ? "" : v })}
              />
              <input
                type="number"
                className="settings-input"
                min={10}
                max={28}
                value={prefs.fontSize}
                disabled={saving}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  if (Number.isFinite(n) && n >= 10 && n <= 28) void save({ fontSize: n });
                }}
                style={{ width: 64 }}
              />
              <span className="settings-kv-desc" style={{ margin: 0 }}>px</span>
            </div>
          </div>
        </div>
      </div>

      {/* Rendering */}
      <div className="settings-card">
        <div className="settings-card-title" style={{ marginBottom: 10 }}>
          {t("terminal.sections.rendering")}
        </div>
        <div className="settings-kv-list">
          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("terminal.gpu.label")}</div>
              <div className="settings-kv-desc">{t("terminal.gpu.desc")}</div>
            </div>
            <div className="settings-segmented">
              {(["auto", "on", "off"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  disabled={saving}
                  className={`settings-seg-btn ${prefs.gpuAcceleration === mode ? "active" : ""}`}
                  onClick={() => void save({ gpuAcceleration: mode })}
                >
                  {t(`terminal.gpu.modes.${mode}`)}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("terminal.contrast.label")}</div>
              <div className="settings-kv-desc">{t("terminal.contrast.desc")}</div>
            </div>
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <div className="settings-segmented">
                {(["auto", "off", "custom"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    disabled={saving}
                    className={`settings-seg-btn ${prefs.contrastMode === mode ? "active" : ""}`}
                    onClick={() => void save({ contrastMode: mode })}
                  >
                    {t(`terminal.contrast.modes.${mode}`)}
                  </button>
                ))}
              </div>
              {prefs.contrastMode === "custom" && (
                <input
                  type="number"
                  className="settings-input"
                  min={1}
                  max={21}
                  step={0.5}
                  value={prefs.customContrastRatio}
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    if (Number.isFinite(n) && n >= 1 && n <= 21) void save({ customContrastRatio: n });
                  }}
                  style={{ width: 68 }}
                />
              )}
            </div>
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("terminal.boldBright.label")}</div>
              <div className="settings-kv-desc">{t("terminal.boldBright.desc")}</div>
            </div>
            <label className="settings-switch">
              <input
                type="checkbox"
                checked={prefs.drawBoldTextInBrightColors}
                disabled={saving}
                onChange={(e) => void save({ drawBoldTextInBrightColors: e.target.checked })}
              />
              <span className="settings-switch-slider" />
            </label>
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("terminal.imagePreview.label")}</div>
              <div className="settings-kv-desc">{t("terminal.imagePreview.desc")}</div>
            </div>
            <label className="settings-switch">
              <input
                type="checkbox"
                checked={prefs.paneHeaderImagePreview}
                disabled={saving}
                onChange={(e) => void save({ paneHeaderImagePreview: e.target.checked })}
              />
              <span className="settings-switch-slider" />
            </label>
          </div>
        </div>
      </div>

      {/* Interaction */}
      <div className="settings-card">
        <div className="settings-card-title" style={{ marginBottom: 10 }}>
          {t("terminal.sections.interaction")}
        </div>
        <div className="settings-kv-list">
          <div className="settings-kv-row" style={{ flexDirection: "column", alignItems: "stretch" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div>
                <div className="settings-kv-label">{t("terminal.scrollSpeed.label")}</div>
                <div className="settings-kv-desc">{t("terminal.scrollSpeed.desc")}</div>
              </div>
              <button
                type="button"
                className="btn-secondary"
                disabled={saving}
                onClick={() =>
                  void save({ scrollSensitivity: 1.15, fastScrollSensitivity: 5, tuiScrollMultiplier: 1 })
                }
              >
                {t("terminal.scrollSpeed.reset")}
              </button>
            </div>
            <div className="settings-slider-grid">
              <div className="settings-slider-card">
                <div className="settings-slider-head">
                  <span>{t("terminal.scrollSpeed.normal")}</span>
                  <strong>{prefs.scrollSensitivity.toFixed(2)}x</strong>
                </div>
                <input
                  type="range"
                  min={0.5}
                  max={3}
                  step={0.05}
                  value={prefs.scrollSensitivity}
                  onChange={(e) => void save({ scrollSensitivity: Number(e.target.value) })}
                />
              </div>
              <div className="settings-slider-card">
                <div className="settings-slider-head">
                  <span>{t("terminal.scrollSpeed.fast")}</span>
                  <strong>{prefs.fastScrollSensitivity}x</strong>
                </div>
                <input
                  type="range"
                  min={1}
                  max={10}
                  step={1}
                  value={prefs.fastScrollSensitivity}
                  onChange={(e) => void save({ fastScrollSensitivity: Number(e.target.value) })}
                />
              </div>
              <div className="settings-slider-card">
                <div className="settings-slider-head">
                  <span>{t("terminal.scrollSpeed.tui")}</span>
                  <strong>{prefs.tuiScrollMultiplier}x</strong>
                </div>
                <input
                  type="range"
                  min={1}
                  max={10}
                  step={1}
                  value={prefs.tuiScrollMultiplier}
                  onChange={(e) => void save({ tuiScrollMultiplier: Number(e.target.value) })}
                />
              </div>
            </div>
          </div>

          {(
            [
              ["scrollOnUserInput", prefs.scrollOnUserInput],
              ["rightClickPaste", prefs.rightClickPaste],
              ["focusFollowsMouse", prefs.focusFollowsMouse],
              ["copyOnSelect", prefs.copyOnSelect],
              ["dedentOnCopy", prefs.dedentOnCopy],
              ["allowOsc52Clipboard", prefs.allowOsc52Clipboard],
            ] as const
          ).map(([key, checked]) => (
            <div key={key} className="settings-kv-row">
              <div className="settings-kv-info">
                <div className="settings-kv-label">{t(`terminal.toggles.${key}.label`)}</div>
                <div className="settings-kv-desc">{t(`terminal.toggles.${key}.desc`)}</div>
              </div>
              <label className="settings-switch">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={saving}
                  onChange={(e) => void save({ [key]: e.target.checked })}
                />
                <span className="settings-switch-slider" />
              </label>
            </div>
          ))}
        </div>
      </div>

      {/* Manage Sessions */}
      {desktopTerm && (
        <div className="settings-card">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10, gap: 8, flexWrap: "wrap" }}>
            <div className="settings-card-title" style={{ margin: 0 }}>
              {t("terminal.sessions.title", { count: runningSessions.length })}
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button type="button" className="btn-secondary" disabled={loadingSessions} onClick={() => void refreshSessions()}>
                <IconRefresh size={12} /> {t("terminal.sessions.refresh")}
              </button>
              <button type="button" className="btn-danger-outline" disabled={runningSessions.length === 0} onClick={() => void handleStopAll()}>
                {t("terminal.sessions.stopAll")}
              </button>
              <button type="button" className="btn-secondary" onClick={() => void handleRestartDaemon()}>
                {t("terminal.sessions.restartDaemon")}
              </button>
            </div>
          </div>
          {sessions.length === 0 ? (
            <div className="settings-kv-desc">{t("terminal.sessions.empty")}</div>
          ) : (
            <div className="settings-kv-list">
              {sessions.map((s) => (
                <div key={s.id} className="settings-kv-row">
                  <div className="settings-kv-info">
                    <div className="settings-kv-label">
                      <span>{shellNames[s.shell] || s.shell}</span>
                      <span className={`settings-mini-pill ${s.status === "running" ? "" : "is-warn"}`}>
                        {s.status === "running" ? `PID ${s.pid ?? "?"}` : t("terminal.sessions.exited")}
                      </span>
                    </div>
                    <div className="settings-kv-desc">{s.cwd}</div>
                  </div>
                  {s.status === "running" && (
                    <button type="button" className="btn-danger-outline" onClick={() => void handleStopSession(s.id)}>
                      {t("terminal.sessions.stopOne")}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Advanced */}
      <div className="settings-card">
        <div className="settings-card-title" style={{ marginBottom: 10 }}>
          {t("terminal.sections.advanced")}
        </div>
        <div className="settings-kv-list">
          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("terminal.scrollback.label")}</div>
              <div className="settings-kv-desc">{t("terminal.scrollback.desc")}</div>
            </div>
            <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end" }}>
              <div className="settings-segmented">
                {SCROLLBACK_PRESETS.map((n) => (
                  <button
                    key={n}
                    type="button"
                    disabled={saving}
                    className={`settings-seg-btn ${prefs.scrollback === n ? "active" : ""}`}
                    onClick={() => void save({ scrollback: n })}
                  >
                    {n / 1000}k
                  </button>
                ))}
              </div>
              <input
                type="number"
                className="settings-input"
                min={500}
                max={100000}
                step={500}
                value={customScrollbackDraft}
                onChange={(e) => setCustomScrollbackDraft(e.target.value)}
                onBlur={() => {
                  const n = Number(customScrollbackDraft);
                  if (Number.isFinite(n) && n >= 500 && n <= 100000 && n !== prefs.scrollback) {
                    void save({ scrollback: Math.round(n) });
                  }
                }}
                style={{ width: 82 }}
              />
            </div>
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">
                {t("terminal.maxTerminals.label")}
                <span className="settings-mini-pill">
                  {sysInfo?.ptyMax
                    ? t("terminal.maxTerminals.systemLimit", { max: sysInfo.ptyMax })
                    : t("terminal.maxTerminals.systemLimitUnavailable")}
                </span>
              </div>
              <div className="settings-kv-desc">{t("terminal.maxTerminals.desc")}</div>
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <input
                type="number"
                className="settings-input"
                min={4}
                max={256}
                value={maxTermDraft}
                onChange={(e) => setMaxTermDraft(e.target.value)}
                onBlur={() => {
                  const n = Number(maxTermDraft);
                  if (Number.isFinite(n) && n >= 4 && n <= 256 && n !== prefs.maxTerminals) {
                    void save({ maxTerminals: Math.round(n) });
                  }
                }}
                style={{ width: 76 }}
              />
            </div>
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("terminal.wordSeparator.label")}</div>
              <div className="settings-kv-desc">{t("terminal.wordSeparator.desc")}</div>
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <input
                type="text"
                className="settings-input"
                style={{ width: 170, fontFamily: "var(--font-mono, monospace)" }}
                value={wordSepDraft}
                onChange={(e) => setWordSepDraft(e.target.value)}
              />
              <button
                type="button"
                className="btn-secondary"
                disabled={saving || wordSepDraft === prefs.wordSeparator}
                onClick={() => void save({ wordSeparator: wordSepDraft })}
              >
                {t("common.save")}
              </button>
            </div>
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("terminal.workspaceHistory.label")}</div>
              <div className="settings-kv-desc">{t("terminal.workspaceHistory.desc")}</div>
            </div>
            <label className="settings-switch">
              <input
                type="checkbox"
                checked={prefs.workspaceShellHistory}
                disabled={saving}
                onChange={(e) => void save({ workspaceShellHistory: e.target.checked })}
              />
              <span className="settings-switch-slider" />
            </label>
          </div>

          {isWindows && (
            <div className="settings-kv-row">
              <div className="settings-kv-info">
                <div className="settings-kv-label">{t("terminal.powershell.label")}</div>
                <div className="settings-kv-desc">
                  {sysInfo?.pwshPath ? (
                    t("terminal.powershell.detected", { path: sysInfo.pwshPath })
                  ) : (
                    <>
                      {t("terminal.powershell.notDetected")}{" "}
                      <a href="https://aka.ms/powershell-release?tag=stable" target="_blank" rel="noreferrer">
                        {t("terminal.powershell.downloadLink")}
                      </a>
                    </>
                  )}
                </div>
              </div>
              <div className="settings-segmented">
                {(["auto", "windows-powershell", "pwsh"] as const).map((ver) => (
                  <button
                    key={ver}
                    type="button"
                    disabled={saving || (ver === "pwsh" && !sysInfo?.pwshPath)}
                    className={`settings-seg-btn ${prefs.powershellVersion === ver ? "active" : ""}`}
                    onClick={() => void save({ powershellVersion: ver })}
                  >
                    {t(`terminal.powershell.modes.${ver}`)}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Quick Commands */}
      <div className="settings-card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10, gap: 8, flexWrap: "wrap" }}>
          <div className="settings-card-title" style={{ margin: 0 }}>
            {t("terminal.quickCommands.title")}
          </div>
          <button type="button" className="btn-secondary" onClick={() => setShowAddCmd((v) => !v)}>
            <IconPlus size={12} /> {t("terminal.quickCommands.addBtn")}
          </button>
        </div>

        <div style={{ display: "flex", gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
          <input
            type="text"
            className="settings-input"
            value={cmdSearch}
            onChange={(e) => setCmdSearch(e.target.value)}
            placeholder={t("terminal.quickCommands.searchPlaceholder")}
            style={{ flex: "1 1 180px" }}
          />
          <div className="settings-inline-select">
            <InspectorCompactSelect
              ariaLabel={t("terminal.quickCommands.scopes.all")}
              value={cmdScopeFilter}
              options={[
                { value: "all", label: t("terminal.quickCommands.scopes.all") },
                { value: "global", label: t("terminal.quickCommands.scopes.global") },
                { value: "project", label: t("terminal.quickCommands.scopes.project") },
                { value: "host", label: t("terminal.quickCommands.scopes.host") },
              ]}
              onChange={(v) => setCmdScopeFilter(v as "all" | TerminalQuickCommandScope)}
            />
          </div>
        </div>

        {showAddCmd && (
          <form onSubmit={(e) => void handleAddQuickCommand(e)} style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 12 }}>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <input
                type="text"
                className="settings-input"
                placeholder={t("terminal.quickCommands.labelPlaceholder")}
                value={newCmdLabel}
                onChange={(e) => setNewCmdLabel(e.target.value)}
                style={{ flex: "1 1 160px" }}
              />
              <div className="settings-inline-select">
                <InspectorCompactSelect
                  ariaLabel={t("terminal.quickCommands.scopes.global")}
                  value={newCmdScope}
                  options={[
                    { value: "global", label: t("terminal.quickCommands.scopes.global") },
                    { value: "project", label: t("terminal.quickCommands.scopes.project") },
                    { value: "host", label: t("terminal.quickCommands.scopes.host") },
                  ]}
                  onChange={(v) => setNewCmdScope(v as TerminalQuickCommandScope)}
                />
              </div>
            </div>
            <input
              type="text"
              className="settings-input"
              placeholder={t("terminal.quickCommands.commandPlaceholder")}
              value={newCmdText}
              onChange={(e) => setNewCmdText(e.target.value)}
              style={{ fontFamily: "var(--font-mono, monospace)" }}
            />
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              <button type="button" className="btn-secondary" onClick={() => setShowAddCmd(false)}>
                {t("common.cancel")}
              </button>
              <button type="submit" className="btn-primary" disabled={saving || !newCmdLabel.trim() || !newCmdText.trim()}>
                {t("common.save")}
              </button>
            </div>
          </form>
        )}

        {filteredQuickCommands.length === 0 ? (
          <div className="settings-kv-desc">{t("terminal.quickCommands.empty")}</div>
        ) : (
          <div className="settings-kv-list">
            {filteredQuickCommands.map((cmd) => (
              <div key={cmd.id} className="settings-kv-row">
                <div className="settings-kv-info">
                  <div className="settings-kv-label">
                    <span>{cmd.label}</span>
                    <span className="settings-mini-pill">{t(`terminal.quickCommands.scopes.${cmd.scope}`)}</span>
                  </div>
                  <div className="settings-kv-desc" style={{ fontFamily: "var(--font-mono, monospace)" }}>
                    {cmd.command}
                  </div>
                </div>
                <button
                  type="button"
                  className="icon-btn"
                  title={t("terminal.quickCommands.deleteTitle")}
                  onClick={() => void handleDeleteQuickCommand(cmd.id)}
                >
                  <IconTrash size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
