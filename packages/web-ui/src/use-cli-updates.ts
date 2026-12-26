import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RuntimeHealthInfo, RuntimeType } from "@haoagent/shared";
import { api, type RuntimeInstallResult } from "./api.js";
import { localizeCodedText } from "./i18n/daemon-compat.js";
import { tr } from "./i18n/tr.js";

export type CliUpdateCheckSummary =
  | { kind: "updates"; count: number; message: string }
  | { kind: "none-installed"; count: 0; message: string }
  | { kind: "unavailable"; count: 0; message: string }
  | { kind: "up-to-date"; count: 0; message: string };

export function formatCliVersion(version?: string): string {
  if (!version) return tr("misc:cliUpdateLib.installed");
  const match = version.match(/\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/);
  return match ? `v${match[0]}` : version;
}

export function isInstalledRealRuntime(rt: RuntimeHealthInfo): boolean {
  return !rt.isDebug && rt.type !== "mock" && rt.available;
}

/**
 * Localizes a structured install/update result: the failure hint code resolves the final
 * diagnostic line in the current UI language while the rest of `output` (raw CLI stderr
 * and infrastructure diagnostics) is passed through unchanged.
 */
export function localizeInstallOutput(res: RuntimeInstallResult): string | undefined {
  if (!res.failureHintCode || !res.output) return undefined;
  const lines = res.output.split("\n\n");
  const last = lines.at(-1) ?? "";
  const localized = localizeCodedText(res.failureHintCode, res.failureHintParams, last);
  if (!localized || localized === last) return undefined;
  return [...lines.slice(0, -1), localized].join("\n\n");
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
      message: tr("misc:cliUpdateLib.noneDetected"),
    };
  }
  const updatable = getUpdatableRuntimes(runtimes);
  if (updatable.length > 0) {
    return {
      kind: "updates",
      count: updatable.length,
      message: tr("misc:cliUpdateLib.updatesAvailable", { count: updatable.length }),
    };
  }
  const hasAnyVersionMetadata = installed.some((rt) => Boolean(rt.latestVersion));
  if (!hasAnyVersionMetadata) {
    return {
      kind: "unavailable",
      count: 0,
      message: tr("misc:cliUpdateLib.fetchFailed"),
    };
  }
  return {
    kind: "up-to-date",
    count: 0,
    message: tr("misc:cliUpdateLib.allLatest"),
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
    const actionLabel = action === "update"
      ? tr("misc:cliUpdateLib.updateAction")
      : tr("misc:cliUpdateLib.installAction");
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
            text: localizeInstallOutput(res)
              || res.output
              || (res.ok ? tr("misc:cliUpdateLib.execDone") : tr("misc:cliUpdateLib.execFailed")),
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
          const ver = res.runtime.version
            ? tr("misc:cliUpdateLib.versionSuffix", { version: formatCliVersion(res.runtime.version) })
            : "";
          deps.onToast(tr("misc:cliUpdateLib.updateDone", { name, action: actionLabel, version: ver }));
        }
        return true;
      }

      const message =
        localizeInstallOutput(res) ||
        res.output ||
        (action === "update"
          ? tr("misc:cliUpdateLib.updateIncomplete")
          : tr("misc:cliUpdateLib.installIncomplete"));
      if (action === "update") {
        deps.setState((prev) => ({
          ...prev,
          rowStates: {
            ...prev.rowStates,
            [rt.type]: { status: "error", runtime: res.runtime || rt, message },
          },
        }));
      }
      deps.onToast(tr("misc:cliUpdateLib.actionIncomplete", { name, action: actionLabel }));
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
      deps.onToast(tr("misc:cliUpdateLib.actionFailed", { name, action: actionLabel, message }));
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
        deps.onToast(tr("misc:cliUpdateLib.batchDone", { count: okCount }));
        return true;
      }
      deps.onToast(tr("misc:cliUpdateLib.batchPartial", { done: okCount, total: targets.length }));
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
