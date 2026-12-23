import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { RuntimeHealthInfo, RuntimeType } from "@haoagent/shared";
import { IconCheck, IconClose, IconImport, IconRefresh, RuntimeBrandIcon } from "../icons.js";
import {
  formatCliVersion,
  getUpdatableRuntimes,
  isInstalledRealRuntime,
  summarizeCliUpdateCheck,
  type CliRowUpdateState,
  type CliUpdateCheckSummary,
  type CliUpdatesController,
} from "../use-cli-updates.js";
import "./cli-update-status.css";

export {
  formatCliVersion,
  getUpdatableRuntimes,
  isInstalledRealRuntime,
  summarizeCliUpdateCheck,
  type CliUpdateCheckSummary,
};

export function CliUpdateStatusBar(props: {
  updates: CliUpdatesController;
  onOpenSettings: () => void;
  defaultOpen?: boolean;
}) {
  const { t } = useTranslation("misc");
  const { updates } = props;
  const [open, setOpen] = useState(Boolean(props.defaultOpen));
  const rootRef = useRef<HTMLDivElement>(null);

  const updatable = updates.updatable;
  const rowStates = updates.rowStates;

  // Merge updatable runtimes with any active/error row so the user sees live progress and errors.
  const rows = useMemo(() => {
    const map = new Map<RuntimeType, { rt: RuntimeHealthInfo; state?: CliRowUpdateState }>();
    for (const rt of updatable) {
      map.set(rt.type, { rt, state: rowStates[rt.type] });
    }
    for (const [type, state] of Object.entries(rowStates) as Array<[RuntimeType, CliRowUpdateState | undefined]>) {
      if (!state || map.has(type)) continue;
      if (state.status === "updating" || state.status === "error") {
        map.set(type, { rt: state.runtime, state });
      }
    }
    return Array.from(map.values());
  }, [updatable, rowStates]);

  const isBusy = updates.isBusy;
  const isUpdating = updates.updatingAll || updates.busyRuntime?.action === "update";
  const hasError = rows.some((row) => row.state?.status === "error");

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  if (rows.length === 0) return null;

  const handleUpdateAll = async () => {
    if (isBusy || updatable.length === 0) return;
    const allOk = await updates.updateAll();
    if (allOk) {
      setOpen(false);
    }
  };

  const triggerTitle = isUpdating
    ? t("cliUpdate.triggerUpdating")
    : isBusy
      ? t("cliUpdate.triggerBusy")
      : updatable.length > 0
        ? t("cliUpdate.triggerUpdatesAvailable", { count: updatable.length })
        : t("cliUpdate.triggerFailed");

  return (
    <div className="cli-update-status" ref={rootRef}>
      <button
        type="button"
        className={`cli-update-trigger${hasError && !isBusy && updatable.length === 0 ? " has-error" : ""}`}
        aria-expanded={open}
        aria-label={triggerTitle}
        title={triggerTitle}
        onClick={() => setOpen((v) => !v)}
      >
        {isUpdating ? (
          <IconRefresh size={12} className="cli-update-spin" />
        ) : (
          <IconImport size={12} />
        )}
      </button>

      {open && (
        <div
          className="cli-update-popover"
          role="dialog"
          aria-label={t("cliUpdate.popoverTitle")}
        >
          <header className="cli-update-head">
            <strong>{t("cliUpdate.popoverTitle")}</strong>
            <div className="cli-update-head-actions">
              {updatable.length > 1 && (
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={isBusy}
                  onClick={() => void handleUpdateAll()}
                >
                  {updates.updatingAll ? t("cliUpdate.updating") : t("cliUpdate.updateAll")}
                </button>
              )}
              <button
                type="button"
                className="icon-btn"
                title={t("cliUpdate.close")}
                aria-label={t("cliUpdate.close")}
                onClick={() => setOpen(false)}
              >
                <IconClose size={12} />
              </button>
            </div>
          </header>

          <div className="cli-update-list">
            {rows.map(({ rt, state }) => {
              const rowUpdating =
                state?.status === "updating" ||
                (updates.busyRuntime?.type === rt.type && updates.busyRuntime?.action === "update");
              const rowError = !rowUpdating && state?.status === "error";
              const rowDone = !rowUpdating && state?.status === "success";
              return (
                <div key={rt.type} className="cli-update-row">
                  <div className="cli-update-row-main">
                    <span className="cli-update-row-icon" aria-hidden="true">
                      <RuntimeBrandIcon type={rt.type} size={16} />
                    </span>
                    <div className="cli-update-row-info">
                      <span className="cli-update-row-title">{rt.displayName || rt.type}</span>
                      <span className="cli-update-row-versions">
                        <span>{formatCliVersion(rt.version)}</span>
                        {rt.latestVersion && (
                          <>
                            <span aria-hidden="true">→</span>
                            <span className="cli-update-version-next">
                              {formatCliVersion(rt.latestVersion)}
                            </span>
                          </>
                        )}
                      </span>
                    </div>
                    <div className="cli-update-row-action">
                      {rowDone ? (
                        <span className="cli-update-done-pill">
                          <IconCheck size={12} /> {t("cliUpdate.updated")}
                        </span>
                      ) : (
                        <>
                          <button
                            type="button"
                            className={`btn sm${rowError ? "" : " primary"}`}
                            disabled={isBusy}
                            onClick={() => void updates.runInstallOrUpdate(rt, "update")}
                          >
                            {rowUpdating ? t("cliUpdate.updating") : rowError ? t("cliUpdate.retry") : t("cliUpdate.downloadUpdate")}
                          </button>
                          {rowError && !updatable.some((u) => u.type === rt.type) && (
                            <button
                              type="button"
                              className="btn-ghost sm"
                              onClick={() => updates.dismissRowState(rt.type)}
                            >
                              {t("cliUpdate.dismiss")}
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                  {rowError && state?.message && (
                    <div className="cli-update-error" role="alert">
                      {state.message}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <footer className="cli-update-foot">
            <span>{t("cliUpdate.sequentialHint")}</span>
            <button
              type="button"
              className="cli-update-link-btn"
              onClick={() => {
                setOpen(false);
                props.onOpenSettings();
              }}
            >
              {t("cliUpdate.openSettings")}
            </button>
          </footer>
        </div>
      )}
    </div>
  );
}
