import React from "react";
import { useTranslation } from "react-i18next";
import type { BrowserDownloadRecord } from "@haoagent/shared";
import { IconClose, IconFolder, IconPause, IconPlay, IconTrash } from "../icons.js";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}

function hostFromUrl(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return "";
  }
}

export function BrowserDownloadsPopover({
  downloads,
  onPause,
  onResume,
  onCancel,
  onShowInFolder,
  onOpenFile,
  onClearCompleted,
  onClose,
}: {
  downloads: BrowserDownloadRecord[];
  onPause: (id: string) => void;
  onResume: (id: string) => void;
  onCancel: (id: string) => void;
  onShowInFolder: (id: string) => void;
  onOpenFile: (id: string) => void;
  onClearCompleted: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation("browser");
  const hasCompleted = downloads.some(
    (d) => d.state === "completed" || d.state === "cancelled" || d.state === "interrupted" || d.state === "blocked"
  );

  return (
    <div className="browser-downloads-popover" role="region" aria-label={t("downloads.ariaLabel")}>
      <div className="browser-downloads-head">
        <strong>{t("downloads.title")}</strong>
        <div className="browser-downloads-head-actions">
          {hasCompleted && (
            <button type="button" className="btn ghost xs" onClick={onClearCompleted}>
              <IconTrash size={12} />
              <span>{t("downloads.clear")}</span>
            </button>
          )}
          <button type="button" className="icon-btn" aria-label={t("downloads.close")} onClick={onClose}>
            <IconClose size={13} />
          </button>
        </div>
      </div>

      {downloads.length === 0 ? (
        <div className="browser-downloads-empty">{t("downloads.empty")}</div>
      ) : (
        <ul className="browser-downloads-list">
          {downloads.map((dl) => {
            const pct =
              dl.totalBytes > 0
                ? Math.min(100, Math.round((dl.receivedBytes / dl.totalBytes) * 100))
                : dl.state === "completed"
                  ? 100
                  : 0;
            const origin = hostFromUrl(dl.url);
            const active = dl.state === "progressing" || dl.state === "paused" || dl.state === "pending_approval";
            return (
              <li key={dl.id} className="browser-download-item">
                <div className="browser-download-row">
                  <div className="browser-download-info">
                    <span className="browser-download-name" title={dl.filename}>
                      {dl.filename}
                    </span>
                    <div className="browser-download-meta">
                      {origin && <span>{origin}</span>}
                      <span>{t(`downloads.state.${dl.state}`)}</span>
                      {dl.state === "progressing" && (
                        <span>
                          {formatBytes(dl.receivedBytes)}
                          {dl.totalBytes > 0 ? ` / ${formatBytes(dl.totalBytes)}` : ""}
                          {dl.speedBytesPerSec > 0 ? ` · ${formatBytes(dl.speedBytesPerSec)}/s` : ""}
                        </span>
                      )}
                      {dl.state === "completed" && dl.totalBytes > 0 && (
                        <span>{formatBytes(dl.totalBytes)}</span>
                      )}
                    </div>
                  </div>
                  <div className="browser-download-actions">
                    {dl.state === "progressing" && (
                      <button
                        type="button"
                        className="icon-btn"
                        title={t("downloads.pause")}
                        aria-label={t("downloads.pause")}
                        onClick={() => onPause(dl.id)}
                      >
                        <IconPause size={12} />
                      </button>
                    )}
                    {dl.state === "paused" && (
                      <button
                        type="button"
                        className="icon-btn"
                        title={t("downloads.resume")}
                        aria-label={t("downloads.resume")}
                        onClick={() => onResume(dl.id)}
                      >
                        <IconPlay size={12} />
                      </button>
                    )}
                    {active && (
                      <button
                        type="button"
                        className="icon-btn"
                        title={t("downloads.cancel")}
                        aria-label={t("downloads.cancel")}
                        onClick={() => onCancel(dl.id)}
                      >
                        <IconClose size={12} />
                      </button>
                    )}
                    {dl.state === "completed" && (
                      <>
                        <button
                          type="button"
                          className="btn ghost xs"
                          onClick={() => onOpenFile(dl.id)}
                        >
                          {t("downloads.open")}
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          title={t("downloads.showInFolder")}
                          aria-label={t("downloads.showInFolder")}
                          onClick={() => onShowInFolder(dl.id)}
                        >
                          <IconFolder size={13} />
                        </button>
                      </>
                    )}
                  </div>
                </div>
                {active && (
                  <div className="browser-download-progress" aria-hidden="true">
                    <div
                      className="browser-download-progress-bar"
                      style={{ width: `${dl.totalBytes > 0 ? pct : 35}%` }}
                    />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
