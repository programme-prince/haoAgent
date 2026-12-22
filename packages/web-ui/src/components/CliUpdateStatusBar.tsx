import { useEffect, useMemo, useRef, useState } from "react";
import type { RuntimeHealthInfo, RuntimeType } from "@haoagent/shared";
import { api } from "../api.js";
import { IconCheck, IconClose, IconImport, IconRefresh, RuntimeBrandIcon } from "../icons.js";
import "./cli-update-status.css";

export type CliUpdateCheckSummary =
  | { kind: "updates"; count: number; message: string }
  | { kind: "none-installed"; count: 0; message: string }
  | { kind: "unavailable"; count: 0; message: string }
  | { kind: "up-to-date"; count: 0; message: string };

export function formatCliVersion(version?: string): string {
  if (!version) return "已安装";
  const match = version.match(/\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/);
  return match ? `v${match[0]}` : version;
}

export function isInstalledRealRuntime(rt: RuntimeHealthInfo): boolean {
  return !rt.isDebug && rt.type !== "mock" && rt.available;
}

export function getUpdatableRuntimes(runtimes: RuntimeHealthInfo[]): RuntimeHealthInfo[] {
  return runtimes.filter(
    (rt) =>
      isInstalledRealRuntime(rt) &&
      rt.canUpdate !== false &&
      Boolean(rt.installCommand) &&
      Boolean(rt.hasUpdate)
  );
}

export function summarizeCliUpdateCheck(runtimes: RuntimeHealthInfo[]): CliUpdateCheckSummary {
  const installed = runtimes.filter(isInstalledRealRuntime);
  if (installed.length === 0) {
    return {
      kind: "none-installed",
      count: 0,
      message: "尚未检测到已安装的智能体 CLI",
    };
  }
  const updatable = getUpdatableRuntimes(runtimes);
  if (updatable.length > 0) {
    return {
      kind: "updates",
      count: updatable.length,
      message: `发现 ${updatable.length} 个智能体 CLI 可更新，可在右下角下载更新`,
    };
  }
  const hasAnyVersionMetadata = installed.some((rt) => Boolean(rt.latestVersion));
  if (!hasAnyVersionMetadata) {
    return {
      kind: "unavailable",
      count: 0,
      message: "未能获取最新版本信息，请检查网络或代理后重试",
    };
  }
  return {
    kind: "up-to-date",
    count: 0,
    message: "已安装的智能体 CLI 均为最新版本",
  };
}

interface RowUpdateState {
  status: "updating" | "success" | "error";
  runtime: RuntimeHealthInfo;
  message?: string;
}

export function CliUpdateStatusBar(props: {
  runtimes: RuntimeHealthInfo[];
  onRefresh: (forceRefresh?: boolean) => Promise<boolean>;
  onOpenSettings: () => void;
  onToast: (msg: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [rowStates, setRowStates] = useState<Partial<Record<RuntimeType, RowUpdateState>>>({});
  const [updatingAll, setUpdatingAll] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const updatable = useMemo(() => getUpdatableRuntimes(props.runtimes), [props.runtimes]);

  // Merge updatable runtimes with any active/error row so the user sees live progress and errors.
  const rows = useMemo(() => {
    const map = new Map<RuntimeType, { rt: RuntimeHealthInfo; state?: RowUpdateState }>();
    for (const rt of updatable) {
      map.set(rt.type, { rt, state: rowStates[rt.type] });
    }
    for (const [type, state] of Object.entries(rowStates) as Array<[RuntimeType, RowUpdateState | undefined]>) {
      if (!state || map.has(type)) continue;
      if (state.status === "updating" || state.status === "error") {
        map.set(type, { rt: state.runtime, state });
      }
    }
    return Array.from(map.values());
  }, [updatable, rowStates]);

  const busyType = useMemo(() => {
    for (const [type, state] of Object.entries(rowStates) as Array<[RuntimeType, RowUpdateState | undefined]>) {
      if (state?.status === "updating") return type;
    }
    return null;
  }, [rowStates]);

  const isBusy = busyType !== null || updatingAll;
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

  // Clear finished success markers once the runtime is no longer updatable.
  useEffect(() => {
    const updatableSet = new Set(updatable.map((rt) => rt.type));
    setRowStates((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const [type, state] of Object.entries(prev) as Array<[RuntimeType, RowUpdateState | undefined]>) {
        if (state?.status === "success" && !updatableSet.has(type)) {
          delete next[type];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [updatable]);

  if (rows.length === 0) return null;

  const updateOne = async (rt: RuntimeHealthInfo, silentSuccess = false): Promise<boolean> => {
    const name = rt.displayName || rt.type;
    setRowStates((prev) => ({
      ...prev,
      [rt.type]: { status: "updating", runtime: rt },
    }));
    try {
      const res = await api.updateRuntime(rt.type);
      if (res.ok) {
        await props.onRefresh(false);
        setRowStates((prev) => {
          const next = { ...prev };
          delete next[rt.type];
          return next;
        });
        if (!silentSuccess) {
          const ver = res.runtime.version ? `（${formatCliVersion(res.runtime.version)}）` : "";
          props.onToast(`${name} 更新完成${ver}`);
        }
        return true;
      }
      const message = res.output || "更新未完成，请前往设置查看完整日志";
      setRowStates((prev) => ({
        ...prev,
        [rt.type]: { status: "error", runtime: res.runtime || rt, message },
      }));
      props.onToast(`${name} 更新未完成，请查看详情`);
      return false;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setRowStates((prev) => ({
        ...prev,
        [rt.type]: { status: "error", runtime: rt, message },
      }));
      props.onToast(`${name} 更新失败：${message}`);
      return false;
    }
  };

  const handleUpdateAll = async () => {
    if (isBusy || updatable.length === 0) return;
    setUpdatingAll(true);
    let okCount = 0;
    try {
      // Run sequentially to avoid concurrent global package manager lock conflicts.
      for (const rt of updatable) {
        const ok = await updateOne(rt, true);
        if (ok) okCount += 1;
      }
      if (okCount === updatable.length) {
        props.onToast(`已完成 ${okCount} 个智能体 CLI 更新`);
        setOpen(false);
      } else {
        props.onToast(`已更新 ${okCount}/${updatable.length} 个智能体 CLI，部分更新失败请查看详情`);
      }
    } finally {
      setUpdatingAll(false);
    }
  };

  const triggerTitle = isBusy
    ? "正在更新智能体 CLI…"
    : updatable.length > 0
      ? `智能体 CLI 有 ${updatable.length} 个更新可用`
      : "智能体 CLI 更新失败，点击查看详情";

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
        {isBusy ? (
          <IconRefresh size={12} className="cli-update-spin" />
        ) : (
          <IconImport size={12} />
        )}
      </button>

      {open && (
        <div
          className="cli-update-popover"
          role="dialog"
          aria-label="智能体 CLI 更新"
        >
          <header className="cli-update-head">
            <strong>智能体 CLI 更新</strong>
            <div className="cli-update-head-actions">
              {updatable.length > 1 && (
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={isBusy}
                  onClick={() => void handleUpdateAll()}
                >
                  {updatingAll ? "更新中…" : "全部更新"}
                </button>
              )}
              <button
                type="button"
                className="icon-btn"
                title="关闭"
                aria-label="关闭"
                onClick={() => setOpen(false)}
              >
                <IconClose size={12} />
              </button>
            </div>
          </header>

          <div className="cli-update-list">
            {rows.map(({ rt, state }) => {
              const rowUpdating = state?.status === "updating";
              const rowError = state?.status === "error";
              const rowDone = state?.status === "success";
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
                          <IconCheck size={12} /> 已更新
                        </span>
                      ) : (
                        <>
                          <button
                            type="button"
                            className={`btn sm${rowError ? "" : " primary"}`}
                            disabled={isBusy}
                            onClick={() => void updateOne(rt)}
                          >
                            {rowUpdating ? "更新中…" : rowError ? "重试" : "下载更新"}
                          </button>
                          {rowError && !updatable.some((u) => u.type === rt.type) && (
                            <button
                              type="button"
                              className="btn-ghost sm"
                              onClick={() =>
                                setRowStates((prev) => {
                                  const next = { ...prev };
                                  delete next[rt.type];
                                  return next;
                                })
                              }
                            >
                              忽略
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
            <span>逐个更新以避免全局安装冲突</span>
            <button
              type="button"
              className="cli-update-link-btn"
              onClick={() => {
                setOpen(false);
                props.onOpenSettings();
              }}
            >
              前往设置
            </button>
          </footer>
        </div>
      )}
    </div>
  );
}
