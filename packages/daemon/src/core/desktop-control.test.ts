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
  formatDaemonStatusMessage,
  formatDaemonUptime,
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

  it("defers tool-triggered restart until idle, waits on active work and open terminals, then sends non-force IPC", async () => {
    vi.useFakeTimers();
    let activeWork = true;
    let desktopBusy = true;
    const sent: DesktopControlRequest[] = [];
    const service = new DesktopControlService({
      isConnected: () => true,
      hasActiveWork: () => activeWork,
      idlePollMs: 100,
      send: (msg) => {
        sent.push(msg);
        queueMicrotask(() => {
          if (desktopBusy) {
            service.receiveResponse({
              type: "desktop_control_response",
              requestId: msg.requestId,
              ok: false,
              action: "restart",
              busy: true,
              errorCode: "desktop_busy",
              activeWork: false,
              terminalCount: 1,
              remoteTerminalCount: 1,
            });
          } else {
            service.receiveResponse({
              type: "desktop_control_response",
              requestId: msg.requestId,
              ok: true,
              action: "restart",
              alreadyScheduled: false,
              scheduledDelayMs: msg.options?.delayMs ?? 5000,
            });
          }
        });
      },
    });

    // Tool restart must not self-lock when activeWork is true
    const first = await service.request("restart", { source: "tool", delayMs: 2500 });
    expect(first).toEqual({
      ok: true,
      action: "restart",
      waitingForIdle: true,
      alreadyScheduled: false,
      scheduledDelayMs: 2500,
    });
    expect(sent).toHaveLength(0);
    expect(formatDesktopControlResult(first, "zh-CN")).toContain("自动重启");
    expect(formatDesktopControlResult(first, "en-US")).toContain("automatically restart");

    // Repeated tool call deduplicates while waiting
    const second = await service.request("restart", { source: "tool" });
    expect(second).toMatchObject({
      ok: true,
      waitingForIdle: true,
      alreadyScheduled: true,
      scheduledDelayMs: 2500,
    });
    expect(sent).toHaveLength(0);

    // Still busy with other bot turn: never sends restart IPC
    await vi.advanceTimersByTimeAsync(300);
    expect(sent).toHaveLength(0);
    expect(service.getStatus().pendingRestart?.waitingForIdle).toBe(true);
    expect(formatDesktopControlStatus(service.getStatus(), "zh-CN")).toContain("等待空闲");
    expect(formatDesktopControlStatus(service.getStatus(), "en-US")).toContain("waiting to restart when idle");

    // Bot turns finish, but SSH terminal is still open: desktop returns busy, daemon keeps waiting
    activeWork = false;
    await vi.advanceTimersByTimeAsync(100);
    await Promise.resolve();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.options).toEqual({ delayMs: 2500, force: false });
    expect(service.getStatus().pendingRestart?.waitingForIdle).toBe(true);
    expect(formatDesktopControlStatus(service.getStatus(), "en-US")).toContain("1 SSH remote terminal");

    // Terminal closes: next poll succeeds and transitions to scheduled countdown
    desktopBusy = false;
    await vi.advanceTimersByTimeAsync(100);
    await Promise.resolve();
    expect(sent).toHaveLength(2);
    expect(sent[1]?.options).toEqual({ delayMs: 2500, force: false });
    expect(service.getStatus().pendingRestart?.waitingForIdle).toBe(false);
    expect(service.getStatus().pendingRestart?.delayMs).toBe(2500);
  });

  it("keeps gateway restart busy-refused while tool restart waits, and lets explicit force preempt with risk receipt", async () => {
    vi.useFakeTimers();
    const sent: DesktopControlRequest[] = [];
    const service = new DesktopControlService({
      isConnected: () => true,
      hasActiveWork: () => true,
      idlePollMs: 100,
      send: (msg) => {
        sent.push(msg);
        queueMicrotask(() => {
          if (msg.options?.force) {
            service.receiveResponse({
              type: "desktop_control_response",
              requestId: msg.requestId,
              ok: true,
              action: "restart",
              alreadyScheduled: false,
              scheduledDelayMs: msg.options.delayMs ?? 5000,
              forced: true,
            });
          } else {
            service.receiveResponse({
              type: "desktop_control_response",
              requestId: msg.requestId,
              ok: false,
              action: "restart",
              busy: true,
              errorCode: "desktop_busy",
              activeWork: true,
            });
          }
        });
      },
    });

    const deferred = await service.request("restart", { source: "tool" });
    expect(deferred).toMatchObject({ ok: true, waitingForIdle: true });
    expect(sent).toHaveLength(0);

    // Gateway /restart without force must still check desktop and return busy immediately
    const gwBusy = await service.request("restart", { source: "gateway", force: false });
    expect(gwBusy.ok).toBe(false);
    expect(gwBusy.busy).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.options?.force).toBe(false);
    const zhBusy = formatDesktopControlResult(gwBusy, "zh-CN", { includeFeishuForceHint: true });
    expect(zhBusy).toContain("/重启 force");
    expect(zhBusy).toContain("中断");

    // Explicit force preempts the deferred wait immediately and warns about interrupted/killed risk
    const forced = await service.request("restart", { source: "gateway", force: true, delayMs: 1500 });
    expect(forced).toMatchObject({
      ok: true,
      action: "restart",
      forced: true,
      scheduledDelayMs: 1500,
    });
    expect(sent).toHaveLength(2);
    expect(sent[1]?.options).toEqual({ delayMs: 1500, force: true });
    expect(formatDesktopControlResult(forced, "zh-CN")).toContain("中断");
    expect(formatDesktopControlResult(forced, "zh-CN")).toContain("终端");
    expect(formatDesktopControlResult(forced, "en-US")).toContain("interrupted");
    expect(formatDesktopControlResult(forced, "en-US")).toContain("killed");

    // Deferred timer must have been cancelled
    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toHaveLength(2);
  });

  it("does not let a late non-force IPC response downgrade a forced pending restart", async () => {
    vi.useFakeTimers();
    const sent: DesktopControlRequest[] = [];
    const service = new DesktopControlService({
      isConnected: () => true,
      hasActiveWork: () => false,
      idlePollMs: 100,
      send: (msg) => sent.push(msg),
    });

    // Start deferred restart and let poll dispatch non-force IPC (stays in flight)
    await service.request("restart", { source: "tool", delayMs: 5000 });
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toHaveLength(1);
    const nonForceReqId = sent[0]!.requestId;

    // Force preempts while non-force IPC is still in flight
    const forcePromise = service.request("restart", { source: "gateway", force: true, delayMs: 1000 });
    expect(sent).toHaveLength(2);
    const forceReqId = sent[1]!.requestId;

    // Force resolves first
    service.receiveResponse({
      type: "desktop_control_response",
      requestId: forceReqId,
      ok: true,
      action: "restart",
      alreadyScheduled: false,
      scheduledDelayMs: 1000,
      forced: true,
    });
    await expect(forcePromise).resolves.toMatchObject({ ok: true, forced: true, scheduledDelayMs: 1000 });
    expect(service.getStatus().pendingRestart?.force).toBe(true);

    // Late non-force response arrives with ok=true
    service.receiveResponse({
      type: "desktop_control_response",
      requestId: nonForceReqId,
      ok: true,
      action: "restart",
      alreadyScheduled: false,
      scheduledDelayMs: 5000,
    });
    await Promise.resolve();
    expect(service.getStatus().pendingRestart?.force).toBe(true);
    expect(service.getStatus().pendingRestart?.delayMs).toBe(1000);
  });

  it("fails closed when hasActiveWork throws and stops deferred polling on lost()", async () => {
    vi.useFakeTimers();
    const sent: DesktopControlRequest[] = [];
    const service = new DesktopControlService({
      isConnected: () => true,
      hasActiveWork: () => {
        throw new Error("boom");
      },
      idlePollMs: 50,
      send: (msg) => sent.push(msg),
    });

    const deferred = await service.request("restart", { source: "tool" });
    expect(deferred).toMatchObject({ ok: true, waitingForIdle: true });
    await vi.advanceTimersByTimeAsync(200);
    expect(sent).toHaveLength(0);

    service.lost();
    expect(service.getStatus().pendingRestart).toBeNull();
    await vi.advanceTimersByTimeAsync(200);
    expect(sent).toHaveLength(0);
  });

  it("formats daemon uptime and localized /status messages", () => {
    expect(formatDaemonUptime(42_000, "zh-CN")).toContain("42");
    expect(formatDaemonUptime(42_000, "en-US")).toBe("42s");
    expect(formatDaemonUptime(5 * 60_000, "en-US")).toBe("5m");
    expect(formatDaemonUptime(5 * 60_000 + 12_000, "en-US")).toBe("5m 12s");
    expect(formatDaemonUptime(2 * 3600_000, "en-US")).toBe("2h");
    expect(formatDaemonUptime(2 * 3600_000 + 15 * 60_000, "en-US")).toBe("2h 15m");
    expect(formatDaemonUptime(26 * 3600_000 + 3 * 60_000, "en-US")).toBe("1d 2h 3m");

    const nowMs = 100_000;
    const onlineZh = formatDaemonStatusMessage(
      { status: { managed: true, ipcConnected: true, pendingRestart: null }, uptimeMs: 125_000, nowMs },
      "zh-CN"
    );
    expect(onlineZh).toContain("\u5728\u7ebf");
    expect(onlineZh).toContain("2 \u5206 5 \u79d2");
    expect(onlineZh).toContain("\u5df2\u8fde\u63a5");
    expect(onlineZh).toContain("\u65e0");

    const pendingEn = formatDaemonStatusMessage(
      {
        status: {
          managed: true,
          ipcConnected: true,
          pendingRestart: { scheduledAt: nowMs - 1000, delayMs: 5000, force: false },
        },
        uptimeMs: 65_000,
        nowMs,
      },
      "en-US"
    );
    expect(pendingEn).toContain("online");
    expect(pendingEn).toContain("1m 5s");
    expect(pendingEn).toContain("4s");

    const waitingEn = formatDaemonStatusMessage(
      {
        status: {
          managed: true,
          ipcConnected: true,
          pendingRestart: {
            scheduledAt: nowMs - 1000,
            delayMs: 5000,
            force: false,
            waitingForIdle: true,
            waitingInfo: { activeWork: true },
          },
        },
        uptimeMs: 10_000,
        nowMs,
      },
      "en-US"
    );
    expect(waitingEn).toContain("waiting for idle");
    expect(waitingEn).toContain("tasks are still running");

    const unmanagedEn = formatDaemonStatusMessage(
      { status: { managed: false, ipcConnected: false, pendingRestart: null }, uptimeMs: 5_000, nowMs },
      "en-US"
    );
    expect(unmanagedEn).toContain("not managed");
  });
});
