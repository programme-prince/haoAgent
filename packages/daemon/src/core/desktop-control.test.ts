import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DESKTOP_CONTROL_DEFAULT_RESTART_DELAY_MS,
  DESKTOP_CONTROL_MAX_RESTART_DELAY_MS,
  DESKTOP_CONTROL_MIN_RESTART_DELAY_MS,
  type DesktopControlRequest,
  type DesktopControlResponse,
} from "@haoagent/shared";
import {
  DesktopControlService,
  formatDesktopControlResult,
  formatDesktopControlStatus,
} from "./desktop-control.js";

describe("DesktopControlService", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns desktop_not_managed when not connected to desktop IPC", async () => {
    const service = new DesktopControlService({ isConnected: () => false });
    expect(service.isManaged()).toBe(false);
    expect(service.getStatus()).toEqual({
      managed: false,
      ipcConnected: false,
      pendingRestart: null,
    });

    const res = await service.reloadUi();
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe("desktop_not_managed");
    expect(formatDesktopControlResult(res, "zh-CN")).toContain("桌面端");
    expect(formatDesktopControlResult(res, "en-US")).toContain("desktop app");
  });

  it("sends reload-ui and resolves on matching desktop_control_response", async () => {
    const sent: DesktopControlRequest[] = [];
    const service = new DesktopControlService({
      isConnected: () => true,
      send: (msg) => sent.push(msg),
    });

    const promise = service.reloadUi();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: "desktop_control_request",
      action: "reload-ui",
    });

    // Ignore unrelated or malformed messages
    expect(service.receiveResponse({ type: "other" })).toBe(false);
    expect(service.receiveResponse({ type: "desktop_control_response", requestId: "wrong", ok: true })).toBe(false);

    const response: DesktopControlResponse = {
      type: "desktop_control_response",
      requestId: sent[0]!.requestId,
      ok: true,
      action: "reload-ui",
    };
    expect(service.receiveResponse(response)).toBe(true);
    await expect(promise).resolves.toEqual({ ok: true, action: "reload-ui" });
  });

  it("passes through window unavailable and busy errors with localized formatting", async () => {
    const sent: DesktopControlRequest[] = [];
    const service = new DesktopControlService({
      isConnected: () => true,
      send: (msg) => sent.push(msg),
    });

    const reloadPromise = service.reloadUi();
    service.receiveResponse({
      type: "desktop_control_response",
      requestId: sent[0]!.requestId,
      ok: false,
      action: "reload-ui",
      errorCode: "desktop_window_unavailable",
      error: "missing",
    });
    const reloadRes = await reloadPromise;
    expect(reloadRes.ok).toBe(false);
    expect(reloadRes.errorCode).toBe("desktop_window_unavailable");
    expect(formatDesktopControlResult(reloadRes, "en-US")).toContain("window");

    const restartPromise = service.restart();
    expect(sent[1]?.options?.delayMs).toBe(DESKTOP_CONTROL_DEFAULT_RESTART_DELAY_MS);
    expect(sent[1]?.options?.force).toBe(false);
    service.receiveResponse({
      type: "desktop_control_response",
      requestId: sent[1]!.requestId,
      ok: false,
      action: "restart",
      busy: true,
      errorCode: "desktop_busy",
      activeWork: true,
      terminalCount: 2,
      remoteTerminalCount: 1,
    });
    const restartRes = await restartPromise;
    expect(restartRes.ok).toBe(false);
    expect(restartRes.busy).toBe(true);
    expect(restartRes.errorCode).toBe("desktop_busy");
    const zhBusy = formatDesktopControlResult(restartRes, "zh-CN", { includeFeishuForceHint: true });
    expect(zhBusy).toContain("任务");
    expect(zhBusy).toContain("2 个终端");
    expect(zhBusy).toContain("1 个为 SSH");
    expect(zhBusy).toContain("/重启 force");

    const enBusy = formatDesktopControlResult(restartRes, "en-US", { includeFeishuForceHint: true });
    expect(enBusy).toContain("tasks");
    expect(enBusy).toContain("2 terminals");
    expect(enBusy).toContain("1 SSH");
    expect(enBusy).toContain("/restart force");
  });

  it("clamps restart delayMs and deduplicates already-scheduled restarts", async () => {
    let nowMs = 1_000;
    const sent: DesktopControlRequest[] = [];
    const service = new DesktopControlService({
      isConnected: () => true,
      send: (msg) => sent.push(msg),
      now: () => nowMs,
    });

    const p1 = service.restart({ delayMs: -500 });
    expect(sent[0]?.options?.delayMs).toBe(DESKTOP_CONTROL_MIN_RESTART_DELAY_MS);
    service.receiveResponse({
      type: "desktop_control_response",
      requestId: sent[0]!.requestId,
      ok: true,
      action: "restart",
      alreadyScheduled: false,
      scheduledDelayMs: 6000,
    });
    await expect(p1).resolves.toMatchObject({ ok: true, scheduledDelayMs: 6000 });

    // Second request while pending should return alreadyScheduled without sending IPC
    nowMs = 3_000;
    const p2 = await service.restart({ delayMs: 99_999 });
    expect(sent).toHaveLength(1);
    expect(p2).toEqual({
      ok: true,
      action: "restart",
      alreadyScheduled: true,
      scheduledDelayMs: 4000,
    });
    expect(formatDesktopControlResult(p2, "zh-CN")).toContain("4 秒");
    expect(formatDesktopControlStatus(service.getStatus(), "en-US", nowMs)).toContain("4 second");

    // Advance past grace expiry and verify delay clamping at max
    nowMs = 20_000;
    const p3 = service.restart({ delayMs: 99_999, force: true });
    expect(sent).toHaveLength(2);
    expect(sent[1]?.options?.delayMs).toBe(DESKTOP_CONTROL_MAX_RESTART_DELAY_MS);
    expect(sent[1]?.options?.force).toBe(true);
    service.receiveResponse({
      type: "desktop_control_response",
      requestId: sent[1]!.requestId,
      ok: true,
      action: "restart",
      scheduledDelayMs: DESKTOP_CONTROL_MAX_RESTART_DELAY_MS,
    });
    await expect(p3).resolves.toMatchObject({ ok: true, scheduledDelayMs: 30_000 });
  });

  it("coalesces concurrent identical in-flight requests", async () => {
    const sent: DesktopControlRequest[] = [];
    const service = new DesktopControlService({
      isConnected: () => true,
      send: (msg) => sent.push(msg),
    });

    const p1 = service.reloadUi();
    const p2 = service.reloadUi();
    expect(sent).toHaveLength(1);

    service.receiveResponse({
      type: "desktop_control_response",
      requestId: sent[0]!.requestId,
      ok: true,
      action: "reload-ui",
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ ok: true, action: "reload-ui" });
    expect(r2).toEqual({ ok: true, action: "reload-ui" });
  });

  it("times out when desktop never responds", async () => {
    vi.useFakeTimers();
    const service = new DesktopControlService({
      isConnected: () => true,
      send: () => {},
      timeoutMs: 250,
    });

    const promise = service.reloadUi();
    await vi.advanceTimersByTimeAsync(250);
    await expect(promise).resolves.toMatchObject({
      ok: false,
      action: "reload-ui",
      errorCode: "desktop_timeout",
    });
  });

  it("returns desktop_ipc_failed on synchronous send error and clears pending on lost()", async () => {
    const failing = new DesktopControlService({
      isConnected: () => true,
      send: () => {
        throw new Error("boom");
      },
    });
    await expect(failing.reloadUi()).resolves.toMatchObject({
      ok: false,
      errorCode: "desktop_ipc_failed",
    });

    const service = new DesktopControlService({
      isConnected: () => true,
      send: () => {},
    });
    const pending = service.restart();
    service.lost();
    await expect(pending).resolves.toMatchObject({
      ok: false,
      action: "restart",
      errorCode: "desktop_not_managed",
    });
    expect(service.getStatus().pendingRestart).toBeNull();
  });
});
