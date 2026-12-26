import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { TerminalQuickCommand } from "@haoagent/shared";
import { isCommandText, loadFavorites, saveFavorites } from "../terminal-favorites.js";
import type { Pane } from "../use-terminals.js";
import { IconClose, IconEdit, IconFolder, IconPlay, IconTerminal, IconTrash, IconZap } from "../icons.js";

export function TerminalCommands({
  target,
  quickCommands,
  dismiss,
}: {
  target: Pane;
  quickCommands?: TerminalQuickCommand[];
  dismiss: () => void;
}) {
  const { t } = useTranslation("terminal");
  const [commands, setCommands] = useState(loadFavorites);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(-1);
  const [error, setError] = useState("");

  const scopedQuickCommands = (quickCommands ?? []).filter((cmd) => {
    if (cmd.scope === "global") return true;
    if (cmd.scope === "host") return Boolean(target.hostId);
    return !target.hostId;
  });

  function sendQuickCommand(cmd: TerminalQuickCommand) {
    if (target.controlOwner === "agent" || target.status !== "running") return;
    const suffix = cmd.autoRun === false ? "" : "\r";
    window.__HAOAGENT_TERMINAL__?.send(target.id, { type: "input", data: cmd.command + suffix });
    dismiss();
  }

  function save(next: string[]) {
    if (!saveFavorites(next)) {
      setError(t("commands.errors.saveFailed"));
      return;
    }
    setCommands(next);
    setDraft("");
    setEditing(-1);
    setError("");
  }

  function submitDraft(e: React.FormEvent) {
    e.preventDefault();
    if (!isCommandText(draft)) return;
    save(editing < 0 ? [...commands, draft] : commands.map((c, i) => (i === editing ? draft : c)));
  }

  return (
    <div
      className="term-options term-commands"
      role="dialog"
      aria-modal="true"
      aria-label={t("commands.title")}
    >
      <header className="term-dialog-head">
        <div className="term-dialog-title-group">
          <span className="term-dialog-icon" aria-hidden="true">
            <IconZap size={15} />
          </span>
          <div className="term-dialog-heading">
            <strong>{t("commands.title")}</strong>
            <span className="term-dialog-sub">{t("commands.subtitle")}</span>
          </div>
        </div>
        <button type="button" className="icon-btn" title={t("commands.closeAria")} aria-label={t("commands.closeAria")} onClick={dismiss}>
          <IconClose />
        </button>
      </header>

      <div className="term-dialog-body">
        <div className="term-cmd-target">
          <div className="term-cmd-target-row">
            <span
              className={`term-status-dot ${target.status === "running" ? "running" : "unknown"}`}
              aria-hidden="true"
            />
            <strong className="term-cmd-target-name">{target.title}</strong>
            <span className="term-cmd-pid">PID {target.pid ?? "—"}</span>
            {target.status !== "running" && <span className="term-cmd-state-tag">{t("commands.notRunning")}</span>}
          </div>
          <div className="term-cmd-cwd-row" title={target.cwd}>
            <IconFolder size={12} />
            <span className="term-cmd-cwd">{target.cwd}</span>
          </div>
        </div>

        <form className="term-cmd-composer" onSubmit={submitDraft}>
          <input
            maxLength={4096}
            aria-label={t("commands.inputAria")}
            value={draft}
            placeholder={editing < 0 ? t("commands.inputPlaceholderAdd") : t("commands.inputPlaceholderEdit")}
            onChange={(e) => setDraft(e.target.value)}
          />
          {editing >= 0 && (
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                setEditing(-1);
                setDraft("");
              }}
            >
              {t("actions.cancel")}
            </button>
          )}
          <button type="submit" className="btn primary sm" disabled={!isCommandText(draft)}>
            {editing < 0 ? t("commands.addButton") : t("commands.saveButton")}
          </button>
        </form>

        <p className="term-field-hint">{t("commands.hint")}</p>

        {scopedQuickCommands.length > 0 && (
          <div className="term-cmd-list" style={{ marginBottom: 12 }}>
            <div className="term-section-label">{t("commands.configuredTitle")}</div>
            {scopedQuickCommands.map((cmd) => (
              <div key={cmd.id} className="term-command">
                <span className="term-command-prompt" aria-hidden="true">
                  $
                </span>
                <code title={cmd.command}>
                  <strong>{cmd.label}</strong>{" "}
                  <span className="term-cmd-state-tag">{t(`commands.scopes.${cmd.scope}`)}</span>{" "}
                  <span>{cmd.command}</span>
                </code>
                <div className="term-command-actions">
                  <button
                    type="button"
                    className="term-cmd-run-btn"
                    disabled={target.status !== "running" || target.controlOwner === "agent"}
                    title={
                      target.controlOwner === "agent"
                        ? t("shared.lockedByBotHint")
                        : target.status !== "running"
                          ? t("shared.notRunning")
                          : cmd.autoRun === false
                            ? t("commands.insertOnlyTitle")
                            : t("shared.runTitle")
                    }
                    onClick={() => sendQuickCommand(cmd)}
                  >
                    <IconPlay size={11} />
                    <span>{cmd.autoRun === false ? t("commands.insertBtn") : t("shared.run")}</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {commands.length === 0 ? (
          <div className="term-cmd-empty">
            <span className="term-cmd-empty-icon" aria-hidden="true">
              <IconTerminal size={18} />
            </span>
            <strong>{t("commands.emptyTitle")}</strong>
            <span>{t("commands.emptyHint")}</span>
          </div>
        ) : (
          <div className="term-cmd-list">
            {commands.map((command, i) => (
              <div key={i} className={`term-command${editing === i ? " is-editing" : ""}`}>
                <span className="term-command-prompt" aria-hidden="true">
                  $
                </span>
                <code title={command}>{command}</code>
                <div className="term-command-actions">
                  <button
                    type="button"
                    className="icon-btn"
                    title={t("commands.editAria")}
                    aria-label={t("commands.editAria")}
                    onClick={() => {
                      setDraft(command);
                      setEditing(i);
                    }}
                  >
                    <IconEdit size={13} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn term-cmd-del-btn"
                    title={t("commands.deleteAria")}
                    aria-label={t("commands.deleteAria")}
                    onClick={() => save(commands.filter((_, n) => n !== i))}
                  >
                    <IconTrash size={13} />
                  </button>
                  <button
                    type="button"
                    className="term-cmd-run-btn"
                    disabled={target.status !== "running" || target.controlOwner === "agent" || editing !== -1}
                    title={
                      target.controlOwner === "agent"
                        ? t("shared.lockedByBotHint")
                        : target.status !== "running"
                          ? t("shared.notRunning")
                          : t("shared.runTitle")
                    }
                    onClick={() => {
                      if (target.controlOwner === "agent") return;
                      window.__HAOAGENT_TERMINAL__!.send(target.id, { type: "input", data: command + "\r" });
                      dismiss();
                    }}
                  >
                    <IconPlay size={11} />
                    <span>{t("shared.run")}</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {error && (
          <div className="term-alert" role="alert">
            {error}
          </div>
        )}
      </div>
    </div>
  );
}
