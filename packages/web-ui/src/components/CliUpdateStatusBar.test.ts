import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { RuntimeHealthInfo } from "@haoagent/shared";
import type { RuntimeInstallResult } from "../api.js";
import {
  CliUpdateStatusBar,
  formatCliVersion,
  getUpdatableRuntimes,
  summarizeCliUpdateCheck,
} from "./CliUpdateStatusBar.js";
import {
  createCliUpdateExecutor,
  type CliUpdateStateSnapshot,
  type CliUpdatesController,
} from "../use-cli-updates.js";

function makeRuntime(overrides: Partial<RuntimeHealthInfo> & Pick<RuntimeHealthInfo, "type" | "available">): RuntimeHealthInfo {
  return {
    displayName: overrides.type,
    installCommand: "npm install -g example",
    ...overrides,
  };
}

function makeResult(ok: boolean, output: string, runtime: RuntimeHealthInfo): RuntimeInstallResult {
  return {
    ok,
    packageName: "example",
    command: "npm install -g example",
    output,
    runtime,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeController(overrides: Partial<CliUpdatesController> & { updatable: RuntimeHealthInfo[] }): CliUpdatesController {
  return {
    busyRuntime: null,
    updatingAll: false,
    isBusy: false,
    rowStates: {},
    actionLogs: {},
    runInstallOrUpdate: async () => false,
    updateAll: async () => false,
    beginLogin: () => true,
    endLogin: () => {},
    dismissRowState: () => {},
    setActionLogVisible: () => {},
    ...overrides,
  };
}

describe("CliUpdateStatusBar helpers", () => {
  it("formats semver versions concisely", () => {
    expect(formatCliVersion("codex-cli 0.178.0")).toBe("v0.178.0");
    expect(formatCliVersion("2.1.4-beta.1")).toBe("v2.1.4-beta.1");
    expect(formatCliVersion("custom-build")).toBe("custom-build");
    expect(formatCliVersion(undefined)).toBe("已安装");
  });

  it("includes only installed, non-debug, updatable runtimes with hasUpdate", () => {
    const runtimes: RuntimeHealthInfo[] = [
      makeRuntime({ type: "codex-app", available: true, version: "0.178.0", latestVersion: "0.179.0", hasUpdate: true }),
      makeRuntime({ type: "claude-sdk", available: true, version: "1.0.0", latestVersion: "1.1.0", hasUpdate: true, canUpdate: false }),
      makeRuntime({ type: "opencode", available: true, version: "1.0.0", latestVersion: "1.1.0", hasUpdate: true, installCommand: undefined }),
      makeRuntime({ type: "pi", available: false, hasUpdate: true }),
      makeRuntime({ type: "mock", available: true, hasUpdate: true }),
      makeRuntime({ type: "acp", available: true, isDebug: true, hasUpdate: true }),
      makeRuntime({ type: "antigravity", available: true, version: "1.5.0", latestVersion: "1.5.0", hasUpdate: false }),
    ];

    expect(getUpdatableRuntimes(runtimes).map((rt) => rt.type)).toEqual(["codex-app"]);
  });

  it("summarizes check results for each state", () => {
    expect(summarizeCliUpdateCheck([makeRuntime({ type: "mock", available: true })]).kind).toBe("none-installed");

    expect(
      summarizeCliUpdateCheck([
        makeRuntime({ type: "codex-app", available: true, version: "0.178.0" }),
      ]).kind
    ).toBe("unavailable");

    expect(
      summarizeCliUpdateCheck([
        makeRuntime({ type: "codex-app", available: true, version: "0.178.0", latestVersion: "0.178.0", hasUpdate: false }),
      ]).kind
    ).toBe("up-to-date");

    const updates = summarizeCliUpdateCheck([
      makeRuntime({ type: "codex-app", available: true, version: "0.178.0", latestVersion: "0.179.0", hasUpdate: true }),
      makeRuntime({ type: "claude-sdk", available: true, version: "1.0.0", latestVersion: "1.2.0", hasUpdate: true }),
    ]);
    expect(updates).toMatchObject({ kind: "updates", count: 2 });
    expect(updates.message).toContain("2 个智能体 CLI");
  });
});

describe("shared CLI update controller", () => {
  it("synchronizes busy/row state, blocks concurrent calls, and refreshes with forceRefresh on success", async () => {
    const rt = makeRuntime({
      type: "antigravity",
      displayName: "Antigravity CLI",
      available: true,
      version: "1.6.1",
      latestVersion: "1.6.2",
      hasUpdate: true,
    });
    const otherRt = makeRuntime({
      type: "pi",
      displayName: "Pi",
      available: false,
    });

    let state: CliUpdateStateSnapshot = {
      busyRuntime: null,
      updatingAll: false,
      rowStates: {},
      actionLogs: {},
    };
    const updateDeferred = createDeferred<RuntimeInstallResult>();
    const refreshDeferred = createDeferred<boolean>();
    const updateRuntime = vi.fn(() => updateDeferred.promise);
    const installRuntime = vi.fn(async () => makeResult(true, "installed", otherRt));
    const onRefresh = vi.fn(() => refreshDeferred.promise);
    const onToast = vi.fn();

    const executor = createCliUpdateExecutor({
      getRuntimes: () => [rt, otherRt],
      getState: () => state,
      setState: (updater) => {
        state = updater(state);
      },
      onRefresh,
      onToast,
      updateRuntime,
      installRuntime,
    });

    const p1 = executor.runInstallOrUpdate(rt, "update");
    expect(state.busyRuntime).toEqual({ type: "antigravity", action: "update" });
    expect(state.rowStates.antigravity?.status).toBe("updating");

    // Concurrent update, install, and login attempts are all blocked.
    await expect(executor.runInstallOrUpdate(rt, "update")).resolves.toBe(false);
    await expect(executor.runInstallOrUpdate(otherRt, "install")).resolves.toBe(false);
    expect(executor.beginLogin("antigravity")).toBe(false);
    expect(updateRuntime).toHaveBeenCalledTimes(1);
    expect(installRuntime).not.toHaveBeenCalled();

    updateDeferred.resolve(
      makeResult(true, "updated", { ...rt, version: "1.6.2", hasUpdate: false })
    );
    await Promise.resolve();
    await Promise.resolve();

    // Still busy/updating until onRefresh(true) completes so neither UI flickers.
    expect(onRefresh).toHaveBeenCalledWith(true);
    expect(state.busyRuntime).toEqual({ type: "antigravity", action: "update" });
    expect(state.rowStates.antigravity?.status).toBe("updating");
    expect(state.actionLogs.antigravity).toEqual({
      action: "update",
      ok: true,
      text: "updated",
      visible: false,
    });

    refreshDeferred.resolve(true);
    await expect(p1).resolves.toBe(true);
    expect(state.busyRuntime).toBeNull();
    expect(state.rowStates.antigravity).toBeUndefined();
    expect(onToast).toHaveBeenCalledWith("Antigravity CLI 更新完成（v1.6.2）");
  });

  it("records errors in both rowStates and actionLogs, and keeps install out of rowStates", async () => {
    const rt = makeRuntime({
      type: "antigravity",
      displayName: "Antigravity CLI",
      available: true,
      version: "1.6.1",
      latestVersion: "1.6.2",
      hasUpdate: true,
    });
    const pi = makeRuntime({ type: "pi", displayName: "Pi", available: false });

    let state: CliUpdateStateSnapshot = {
      busyRuntime: null,
      updatingAll: false,
      rowStates: {},
      actionLogs: {},
    };
    const executor = createCliUpdateExecutor({
      getRuntimes: () => [rt, pi],
      getState: () => state,
      setState: (updater) => {
        state = updater(state);
      },
      onRefresh: async () => true,
      onToast: vi.fn(),
      updateRuntime: async () => makeResult(false, "permission denied", rt),
      installRuntime: async () => makeResult(true, "installed", { ...pi, available: true }),
    });

    await expect(executor.runInstallOrUpdate(rt, "update")).resolves.toBe(false);
    expect(state.rowStates.antigravity).toMatchObject({
      status: "error",
      message: "permission denied",
    });
    expect(state.actionLogs.antigravity).toEqual({
      action: "update",
      ok: false,
      text: "permission denied",
      visible: true,
    });

    executor.setActionLogVisible("antigravity", false);
    expect(state.actionLogs.antigravity?.visible).toBe(false);
    executor.dismissRowState("antigravity");
    expect(state.rowStates.antigravity).toBeUndefined();

    await expect(executor.runInstallOrUpdate(pi, "install")).resolves.toBe(true);
    expect(state.rowStates.pi).toBeUndefined();
    expect(state.actionLogs.pi).toEqual({
      action: "install",
      ok: true,
      text: "installed",
      visible: false,
    });
  });

  it("runs updateAll sequentially and never lets endLogin clobber an active update", async () => {
    const rt1 = makeRuntime({ type: "codex-app", available: true, version: "0.178.0", latestVersion: "0.179.0", hasUpdate: true });
    const rt2 = makeRuntime({ type: "antigravity", available: true, version: "1.6.1", latestVersion: "1.6.2", hasUpdate: true });
    const order: string[] = [];

    let state: CliUpdateStateSnapshot = {
      busyRuntime: null,
      updatingAll: false,
      rowStates: {},
      actionLogs: {},
    };
    const executor = createCliUpdateExecutor({
      getRuntimes: () => [rt1, rt2],
      getState: () => state,
      setState: (updater) => {
        state = updater(state);
      },
      onRefresh: async () => true,
      onToast: vi.fn(),
      updateRuntime: async (type) => {
        order.push(`start:${type}`);
        expect(state.updatingAll).toBe(true);
        executor.endLogin(type);
        expect(state.busyRuntime).toEqual({ type, action: "update" });
        order.push(`end:${type}`);
        return makeResult(true, "ok", type === "codex-app" ? rt1 : rt2);
      },
    });

    await expect(executor.updateAll()).resolves.toBe(true);
    expect(order).toEqual(["start:codex-app", "end:codex-app", "start:antigravity", "end:antigravity"]);
    expect(state.updatingAll).toBe(false);
    expect(state.busyRuntime).toBeNull();
  });

  it("reflects shared update state inside CliUpdateStatusBar", () => {
    const rt = makeRuntime({
      type: "antigravity",
      displayName: "Antigravity CLI",
      available: true,
      version: "1.6.1",
      latestVersion: "1.6.2",
      hasUpdate: true,
    });

    const updatingHtml = renderToStaticMarkup(
      React.createElement(CliUpdateStatusBar, {
        defaultOpen: true,
        onOpenSettings: () => {},
        updates: makeController({
          updatable: [rt],
          busyRuntime: { type: "antigravity", action: "update" },
          isBusy: true,
        }),
      })
    );
    expect(updatingHtml).toContain("更新中…");
    expect(updatingHtml).toContain('disabled=""');
    expect(updatingHtml).toContain("cli-update-spin");

    const otherBusyHtml = renderToStaticMarkup(
      React.createElement(CliUpdateStatusBar, {
        defaultOpen: true,
        onOpenSettings: () => {},
        updates: makeController({
          updatable: [rt],
          busyRuntime: { type: "pi", action: "install" },
          isBusy: true,
        }),
      })
    );
    expect(otherBusyHtml).toContain("下载更新");
    expect(otherBusyHtml).not.toContain("更新中…");
    expect(otherBusyHtml).toContain('disabled=""');
    expect(otherBusyHtml).not.toContain("cli-update-spin");
  });
});
