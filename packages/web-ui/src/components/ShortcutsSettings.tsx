import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  SHORTCUT_DEFINITION_MAP,
  cloneDefaultKeyboardShortcuts,
  type KeyboardShortcutPreferences,
  type KeyboardShortcutPreferencesPatch,
  type ShortcutActionId,
  type ShortcutScope,
} from "@haoagent/shared";
import {
  captureChordFromEvent,
  detectShortcutConflicts,
  findConflictsForCandidate,
  formatShortcutKeycaps,
  formatShortcutLabel,
  getShortcutDefinitionsByScope,
  isReservedChordForScope,
  resolveShortcutChord,
} from "../shortcuts/registry.js";
import { confirmDialog } from "../app-dialog.js";
import { IconRefresh, IconSearch } from "../icons.js";
import { InspectorCompactSelect } from "./InspectorSelect.js";

export function ShortcutsSettings(props: {
  preferences: KeyboardShortcutPreferences;
  onSave: (patch: KeyboardShortcutPreferencesPatch) => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation("settings");
  const [query, setQuery] = useState("");
  const [scopeFilter, setScopeFilter] = useState<"all" | ShortcutScope>("all");
  const [onlyModified, setOnlyModified] = useState(false);
  const [recordingId, setRecordingId] = useState<ShortcutActionId | null>(null);
  const [pendingConflict, setPendingConflict] = useState<{
    actionId: ShortcutActionId;
    chord: string;
    conflicts: ShortcutActionId[];
  } | null>(null);
  const [saving, setSaving] = useState(false);

  const prefs = props.preferences ?? cloneDefaultKeyboardShortcuts();
  const conflictsMap = useMemo(() => detectShortcutConflicts(prefs), [prefs]);
  const groups = useMemo(() => getShortcutDefinitionsByScope(), []);
  const modifiedCount = Object.keys(prefs.bindings ?? {}).length;

  const commitBinding = async (
    actionId: ShortcutActionId,
    chord: string | null,
    unbindIds: ShortcutActionId[] = []
  ) => {
    setSaving(true);
    try {
      const bindings: Partial<Record<ShortcutActionId, string | null>> = { [actionId]: chord };
      for (const other of unbindIds) {
        bindings[other] = null;
      }
      await props.onSave({ bindings });
      setPendingConflict(null);
      setRecordingId(null);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("shortcuts.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleResetOne = async (actionId: ShortcutActionId) => {
    setSaving(true);
    try {
      await props.onSave({ bindings: { [actionId]: SHORTCUT_DEFINITION_MAP[actionId].defaultChord } });
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("shortcuts.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleResetAll = async () => {
    if (
      !(await confirmDialog(t("shortcuts.resetAllConfirm"), {
        title: t("shortcuts.resetAllTitle"),
        confirmLabel: t("shortcuts.resetAll"),
      }))
    ) {
      return;
    }
    setSaving(true);
    try {
      await props.onSave({ resetAll: true });
      setPendingConflict(null);
      setRecordingId(null);
      props.onToast(t("shortcuts.resetAllDone"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("shortcuts.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleRecordKeyDown = (actionId: ShortcutActionId, e: React.KeyboardEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") {
      setRecordingId(null);
      setPendingConflict(null);
      return;
    }
    if (e.key === "Backspace" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
      void commitBinding(actionId, null);
      return;
    }
    const chord = captureChordFromEvent(e.nativeEvent);
    if (!chord) return;
    const def = SHORTCUT_DEFINITION_MAP[actionId];
    if (isReservedChordForScope(chord, def.scope)) {
      props.onToast(t("shortcuts.reservedChord", { chord: formatShortcutLabel(chord) }));
      return;
    }
    const conflicts = findConflictsForCandidate(actionId, chord, prefs);
    if (conflicts.length > 0) {
      setPendingConflict({ actionId, chord, conflicts });
      setRecordingId(null);
      return;
    }
    void commitBinding(actionId, chord);
  };

  const q = query.trim().toLowerCase();

  return (
    <div className="settings-section">
      <div className="settings-section-head">
        <div>
          <h3>{t("shortcuts.title")}</h3>
          <p className="settings-desc">{t("shortcuts.description")}</p>
        </div>
        <button
          type="button"
          className="btn-secondary"
          disabled={saving || modifiedCount === 0}
          onClick={() => void handleResetAll()}
        >
          <IconRefresh size={13} /> {t("shortcuts.resetAll")}
        </button>
      </div>

      <div className="settings-card" style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
        <div className="settings-search-input-wrap" style={{ flex: "1 1 220px", display: "flex", alignItems: "center", gap: 6 }}>
          <IconSearch size={14} />
          <input
            type="text"
            className="settings-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("shortcuts.searchPlaceholder")}
            aria-label={t("shortcuts.searchPlaceholder")}
            style={{ width: "100%" }}
          />
        </div>
        <InspectorCompactSelect
          ariaLabel={t("shortcuts.scopeFilterAria")}
          value={scopeFilter}
          options={[
            { value: "all", label: t("shortcuts.scopes.all") },
            { value: "global", label: t("shortcuts.scopes.global") },
            { value: "chat", label: t("shortcuts.scopes.chat") },
            { value: "terminal", label: t("shortcuts.scopes.terminal") },
            { value: "browser", label: t("shortcuts.scopes.browser") },
            { value: "file-tree", label: t("shortcuts.scopes.file-tree") },
          ]}
          onChange={(v) => setScopeFilter(v as "all" | ShortcutScope)}
        />
        <label className="settings-inline-check" style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={onlyModified}
            onChange={(e) => setOnlyModified(e.target.checked)}
          />
          <span>{t("shortcuts.onlyModified", { count: modifiedCount })}</span>
        </label>
      </div>

      {pendingConflict && (
        <div className="settings-card settings-conflict-banner" role="alert">
          <div style={{ flex: 1 }}>
            <strong>{t("shortcuts.conflictTitle")}</strong>
            <div className="settings-hint">
              {t("shortcuts.conflictDetail", {
                chord: formatShortcutLabel(pendingConflict.chord),
                names: pendingConflict.conflicts.map((id) => t(`shortcuts.actions.${id}.label`)).join(", "),
              })}
            </div>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="btn-primary"
              disabled={saving}
              onClick={() =>
                void commitBinding(pendingConflict.actionId, pendingConflict.chord, pendingConflict.conflicts)
              }
            >
              {t("shortcuts.replaceAndUnbind")}
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setPendingConflict(null)}
            >
              {t("shortcuts.cancel")}
            </button>
          </div>
        </div>
      )}

      {groups
        .filter((g) => scopeFilter === "all" || g.scope === scopeFilter)
        .map((group) => {
          const visibleItems = group.items.filter((def) => {
            const isModified = Object.prototype.hasOwnProperty.call(prefs.bindings, def.id);
            if (onlyModified && !isModified) return false;
            if (!q) return true;
            const label = t(`shortcuts.actions.${def.id}.label`).toLowerCase();
            const desc = t(`shortcuts.actions.${def.id}.desc`).toLowerCase();
            const chord = formatShortcutLabel(resolveShortcutChord(def.id, prefs)).toLowerCase();
            return label.includes(q) || desc.includes(q) || chord.includes(q) || def.id.toLowerCase().includes(q);
          });
          if (visibleItems.length === 0) return null;
          return (
            <div key={group.scope} className="settings-card">
              <div className="settings-card-title" style={{ marginBottom: 10 }}>
                {t(`shortcuts.scopes.${group.scope}`)}
              </div>
              <div className="settings-kv-list">
                {visibleItems.map((def) => {
                  const effective = resolveShortcutChord(def.id, prefs);
                  const isModified = Object.prototype.hasOwnProperty.call(prefs.bindings, def.id);
                  const isRecording = recordingId === def.id;
                  const conflict = conflictsMap.get(def.id);
                  const keycaps = formatShortcutKeycaps(effective);
                  return (
                    <div key={def.id} className="settings-kv-row shortcut-row">
                      <div className="settings-kv-info">
                        <div className="settings-kv-label">
                          {t(`shortcuts.actions.${def.id}.label`)}
                          {isModified && <span className="settings-mini-pill">{t("shortcuts.modifiedBadge")}</span>}
                          {conflict && (
                            <span className="settings-mini-pill is-warn" title={conflict.conflictingWith.join(", ")}>
                              {t("shortcuts.conflictBadge")}
                            </span>
                          )}
                        </div>
                        <div className="settings-kv-desc">{t(`shortcuts.actions.${def.id}.desc`)}</div>
                      </div>
                      <div className="shortcut-row-controls">
                        <button
                          type="button"
                          className={`shortcut-recorder-btn ${isRecording ? "recording" : ""} ${!effective ? "unbound" : ""}`}
                          disabled={saving}
                          onClick={() => {
                            setPendingConflict(null);
                            setRecordingId(isRecording ? null : def.id);
                          }}
                          onBlur={() => {
                            if (isRecording) setRecordingId(null);
                          }}
                          onKeyDown={(e) => {
                            if (isRecording) handleRecordKeyDown(def.id, e);
                          }}
                          title={t("shortcuts.recorderHint")}
                        >
                          {isRecording ? (
                            <span>{t("shortcuts.pressKeys")}</span>
                          ) : keycaps.length > 0 ? (
                            <span className="shortcut-keycaps">
                              {keycaps.map((cap, idx) => (
                                <kbd key={`${cap}-${idx}`} className="shortcut-kbd">{cap}</kbd>
                              ))}
                            </span>
                          ) : (
                            <span className="shortcut-unbound-label">{t("shortcuts.unbound")}</span>
                          )}
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          disabled={saving || !isModified}
                          title={t("shortcuts.resetOneTitle")}
                          aria-label={t("shortcuts.resetOneTitle")}
                          onClick={() => void handleResetOne(def.id)}
                        >
                          <IconRefresh size={13} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
    </div>
  );
}
