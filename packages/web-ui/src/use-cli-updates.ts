import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RuntimeHealthInfo, RuntimeType } from "@haoagent/shared";
import { api, type RuntimeInstallResult } from "./api.js";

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

export type CliRuntimeAction = "install" | "update" | "login";

export interface CliBusyRuntime {
  type: RuntimeType;
  action: CliRuntimeAction;
}

export interface CliRowUpdateState {
  status: "updating" | "success" | "error";
  runtime: RuntimeHealthInfo;
  message?: string;
}

export interface CliActionLog {
  action: "install" | "update";
  ok: boolean;
  text: string;
  visible: boolean;
}

export interface CliUpdateStateSnapshot {
  busyRuntime: CliBusyRuntime | null;
  updatingAll: boolean;
  rowStates: Partial<Record<RuntimeType, CliRowUpdateState>>;
  actionLogs: Partial<Record<RuntimeType, CliActionLog>>;
}

export interface CliUpdateRunOptions {
  silentSuccess?: boolean;
}

export interface CliUpdateExecutorDeps {
  getRuntimes: () => RuntimeHealthInfo[];
  getState: () => CliUpdateStateSnapshot;
  setState: (updater: (prev: CliUpdateStateSnapshot) => CliUpdateStateSnapshot) => void;
  onRefresh: (forceRefresh?: boolean) => Promise<boolean | void>;
  onToast: (msg: string) => void;
  installRuntime?: (type: RuntimeType) => Promise<RuntimeInstallResult>;
  updateRuntime?: (type: RuntimeType) => Promise<RuntimeInstallResult>;
}

export interface CliUpdatesController {
  updatable: RuntimeHealthInfo[];
  busyRuntime: CliBusyRuntime | null;
  updatingAll: boolean;
  isBusy: boolean;
  rowStates: Partial<Record<RuntimeType, CliRowUpdateState>>;
  actionLogs: Partial<Record<RuntimeType, CliActionLog>>;
  runInstallOrUpdate: (
    rt: RuntimeHealthInfo,
    action: "install" | "update",
    opts?: CliUpdateRunOptions
  ) => Promise<boolean>;
  updateAll: () => Promise<boolean>;
  beginLogin: (type: RuntimeType) => boolean;
  endLogin: (type: RuntimeType) => void;
  dismissRowState: (type: RuntimeType) => void;
  setActionLogVisible: (type: RuntimeType, visible: boolean) => void;
}

export function createCliUpdateExecutor(deps: CliUpdateExecutorDeps) {
  let busyGuard: CliBusyRuntime | null = null;
  let updatingAllGuard = false;

  const installFn = deps.installRuntime ?? ((type: RuntimeType) => api.installRuntime(type));
  const updateFn = deps.updateRuntime ?? ((type: RuntimeType) => api.updateRuntime(type));

  const executeOne = async (
    rt: RuntimeHealthInfo,
    action: "install" | "update",
    opts?: CliUpdateRunOptions
  ): Promise<boolean> => {
    const name = rt.displayName || rt.type;
    const actionLabel = action === "update" ? "更新" : "安装";
    const entry: CliBusyRuntime = { type: rt.type, action };
    busyGuard = entry;

    deps.setState((prev) => ({
      ...prev,
      busyRuntime: entry,
      rowStates:
        action === "update"
          ? {
              ...prev.rowStates,
              [rt.type]: { status: "updating", runtime: rt },
            }
          : prev.rowStates,
    }));

    try {
      const res = action === "update" ? await updateFn(rt.type) : await installFn(rt.type);
      deps.setState((prev) => ({
        ...prev,
        actionLogs: {
          ...prev.actionLogs,
          [rt.type]: {
            action,
            ok: res.ok,
            text: res.output || (res.ok ? "执行完成" : "执行失败"),
            visible: !res.ok,
          },
        },
      }));

      if (res.ok) {
        await deps.onRefresh(true);
        if (action === "update") {
          deps.setState((prev) => {
            const nextRows = { ...prev.rowStates };
            delete nextRows[rt.type];
            return { ...prev, rowStates: nextRows };
          });
        }
        if (!opts?.silentSuccess) {
          const ver = res.runtime.version ? `（${formatCliVersion(res.runtime.version)}）` : "";
          deps.onToast(`${name} ${actionLabel}完成${ver}`);
        }
        return true;
      }

      const message =
        res.output ||
        (action === "update"
          ? "更新未完成，请前往设置查看完整日志"
          : "安装未完成，请查看执行日志");
      if (action === "update") {
        deps.setState((prev) => ({
          ...prev,
          rowStates: {
            ...prev.rowStates,
            [rt.type]: { status: "error", runtime: res.runtime || rt, message },
          },
        }));
      }
      deps.onToast(`${name} ${actionLabel}未完成，请查看详情`);
      return false;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      deps.setState((prev) => ({
        ...prev,
        actionLogs: {
          ...prev.actionLogs,
          [rt.type]: { action, ok: false, text: message, visible: true },
        },
        rowStates:
          action === "update"
            ? {
                ...prev.rowStates,
                [rt.type]: { status: "error", runtime: rt, message },
              }
            : prev.rowStates,
      }));
      deps.onToast(`${name} ${actionLabel}失败：${message}`);
      return false;
    } finally {
      if (busyGuard === entry) {
        busyGuard = null;
      }
      deps.setState((prev) => ({
        ...prev,
        busyRuntime: prev.busyRuntime === entry ? null : prev.busyRuntime,
      }));
    }
  };

  const runInstallOrUpdate = async (
    rt: RuntimeHealthInfo,
    action: "install" | "update",
    opts?: CliUpdateRunOptions
  ): Promise<boolean> => {
    if (busyGuard !== null || updatingAllGuard) return false;
    return executeOne(rt, action, opts);
  };

  const updateAll = async (): Promise<boolean> => {
    if (busyGuard !== null || updatingAllGuard) return false;
    const targets = getUpdatableRuntimes(deps.getRuntimes());
    if (targets.length === 0) return false;

    updatingAllGuard = true;
    deps.setState((prev) => ({ ...prev, updatingAll: true }));
    let okCount = 0;
    try {
      // Run sequentially to avoid concurrent global package manager lock conflicts.
      for (const rt of targets) {
        const ok = await executeOne(rt, "update", { silentSuccess: true });
        if (ok) okCount += 1;
      }
      if (okCount === targets.length) {
        deps.onToast(`已完成 ${okCount} 个智能体 CLI 更新`);
        return true;
      }
      deps.onToast(`已更新 ${okCount}/${targets.length} 个智能体 CLI，部分更新失败请查看详情`);
      return false;
    } finally {
      updatingAllGuard = false;
      deps.setState((prev) => ({ ...prev, updatingAll: false }));
    }
  };

  const beginLogin = (type: RuntimeType): boolean => {
    if (busyGuard !== null || updatingAllGuard) return false;
    const entry: CliBusyRuntime = { type, action: "login" };
    busyGuard = entry;
    deps.setState((prev) => ({ ...prev, busyRuntime: entry }));
    return true;
  };

  const endLogin = (type: RuntimeType): void => {
    if (busyGuard?.type === type && busyGuard.action === "login") {
      busyGuard = null;
    }
    deps.setState((prev) =>
      prev.busyRuntime?.type === type && prev.busyRuntime.action === "login"
        ? { ...prev, busyRuntime: null }
        : prev
    );
  };

  const dismissRowState = (type: RuntimeType): void => {
    deps.setState((prev) => {
      if (!(type in prev.rowStates)) return prev;
      const nextRows = { ...prev.rowStates };
      delete nextRows[type];
      return { ...prev, rowStates: nextRows };
    });
  };

  const setActionLogVisible = (type: RuntimeType, visible: boolean): void => {
    deps.setState((prev) => {
      const existing = prev.actionLogs[type];
      if (!existing) return prev;
      return {
        ...prev,
        actionLogs: {
          ...prev.actionLogs,
          [type]: { ...existing, visible },
        },
      };
    });
  };

  return {
    runInstallOrUpdate,
    updateAll,
    beginLogin,
    endLogin,
    dismissRowState,
    setActionLogVisible,
  };
}

export function useCliUpdates(params: {
  runtimes: RuntimeHealthInfo[];
  onRefresh: (forceRefresh?: boolean) => Promise<boolean | void>;
  onToast: (msg: string) => void;
}): CliUpdatesController {
  const [state, setState] = useState<CliUpdateStateSnapshot>({
    busyRuntime: null,
    updatingAll: false,
    rowStates: {},
    actionLogs: {},
  });

  const runtimesRef = useRef(params.runtimes);
  runtimesRef.current = params.runtimes;
  const stateRef = useRef(state);
  stateRef.current = state;
  const onRefreshRef = useRef(params.onRefresh);
  onRefreshRef.current = params.onRefresh;
  const onToastRef = useRef(params.onToast);
  onToastRef.current = params.onToast;

  const updatable = useMemo(() => getUpdatableRuntimes(params.runtimes), [params.runtimes]);

  const executor = useMemo(
    () =>
      createCliUpdateExecutor({
        getRuntimes: () => runtimesRef.current,
        getState: () => stateRef.current,
        setState: (updater) => setState(updater),
        onRefresh: (forceRefresh) => onRefreshRef.current(forceRefresh),
        onToast: (msg) => onToastRef.current(msg),
      }),
    []
  );

  // Clear finished success markers once the runtime is no longer updatable.
  useEffect(() => {
    const updatableSet = new Set(updatable.map((rt) => rt.type));
    setState((prev) => {
      let changed = false;
      const nextRows = { ...prev.rowStates };
      for (const [type, row] of Object.entries(prev.rowStates) as Array<
        [RuntimeType, CliRowUpdateState | undefined]
      >) {
        if (row?.status === "success" && !updatableSet.has(type)) {
          delete nextRows[type];
          changed = true;
        }
      }
      return changed ? { ...prev, rowStates: nextRows } : prev;
    });
  }, [updatable]);

  const runInstallOrUpdate = useCallback(executor.runInstallOrUpdate, [executor]);
  const updateAll = useCallback(executor.updateAll, [executor]);
  const beginLogin = useCallback(executor.beginLogin, [executor]);
  const endLogin = useCallback(executor.endLogin, [executor]);
  const dismissRowState = useCallback(executor.dismissRowState, [executor]);
  const setActionLogVisible = useCallback(executor.setActionLogVisible, [executor]);

  return {
    updatable,
    busyRuntime: state.busyRuntime,
    updatingAll: state.updatingAll,
    isBusy: state.busyRuntime !== null || state.updatingAll,
    rowStates: state.rowStates,
    actionLogs: state.actionLogs,
    runInstallOrUpdate,
    updateAll,
    beginLogin,
    endLogin,
    dismissRowState,
    setActionLogVisible,
  };
}
