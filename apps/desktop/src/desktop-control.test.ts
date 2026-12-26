import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isDesktopControlRequest } from "@haoagent/shared";
import {
  createDesktopControlHandler,
  notifyDaemonRestartExecuting,
  sendDaemonRestartCancelled,
} from "./desktop-control.js";

describe("createDesktopControlHandler", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("validates incoming IPC request shape", () => {
    expect(
      isDesktopControlRequest({
        type: "desktop_control_request",
        requestId: "req_1",
        action: "reload-ui",
      })
    ).toBe(true);
    expect(
      isDesktopControlRequest({
        type: "desktop_control_request",
        requestId: "req_2",
        action: "restart",
        options: { delayMs: 2000, force: true },
      })
    ).toBe(true);
    expect(
      isDesktopControlRequest({
        type: "desktop_control_request",
        requestId: "req_3",
        action: "delete-all",
      })
    ).toBe(false);
    expect(isDesktopControlRequest({ type: "daemon_ready" })).toBe(false);
  });

  it("handles reload-ui when main window exists or is missing", async () => {
    let hasWin = true;
    const reloadMainWindow = vi.fn();
    const handler = createDesktopControlHandler({
      hasMainWindow: () => hasWin,
      reloadMainWindow,
      checkHealth: async () => ({ activeWork: false }),
      getTerminalCounts: () => ({ count: 0, remoteCount: 0 }),
      performRestart: async () => {},
      getLocale: () => "en-US",
      log: () => {},
    });

    const okRes = await handler.handleRequest({
      type: "desktop_control_request",
      requestId: "r1",
      action: "reload-ui",
    });
    expect(okRes).toEqual({
      type: "desktop_control_response",
      requestId: "r1",
      ok: true,
      action: "reload-ui",
    });
    expect(reloadMainWindow).toHaveBeenCalledTimes(1);

    hasWin = false;
    const missingRes = await handler.handleRequest({
      type: "desktop_control_request",
      requestId: "r2",
      action: "reload-ui",
    });
    expect(missingRes.ok).toBe(false);
    expect(missingRes.errorCode).toBe("desktop_window_unavailable");
  });

  it("refuses restart when busy, health is unknown, or terminals are open unless force=true", async () => {
    vi.useFakeTimers();
    const performRestart = vi.fn(async () => {});
    let health: { activeWork?: boolean } | null = { activeWork: true };
    let terminals = { count: 0, remoteCount: 0 };

    const handler = createDesktopControlHandler({
      hasMainWindow: () => true,
      reloadMainWindow: () => {},
      checkHealth: async () => health,
      getTerminalCounts: () => terminals,
      performRestart,
      getLocale: () => "en-US",
      log: () => {},
    });

    const activeRes = await handler.handleRequest({
      type: "desktop_control_request",
      requestId: "r1",
      action: "restart",
    });
    expect(activeRes.ok).toBe(false);
    expect(activeRes.busy).toBe(true);
    expect(activeRes.errorCode).toBe("desktop_busy");
    expect(activeRes.activeWork).toBe(true);

    health = null;
    const unknownRes = await handler.handleRequest({
      type: "desktop_control_request",
      requestId: "r2",
      action: "restart",
    });
    expect(unknownRes.ok).toBe(false);
    expect(unknownRes.busy).toBe(true);
    expect(unknownRes.reason).toContain("unable to verify");

    health = { activeWork: false };
    terminals = { count: 2, remoteCount: 1 };
    const termRes = await handler.handleRequest({
      type: "desktop_control_request",
      requestId: "r3",
      action: "restart",
    });
    expect(termRes.ok).toBe(false);
    expect(termRes.busy).toBe(true);
    expect(termRes.terminalCount).toBe(2);
    expect(termRes.remoteTerminalCount).toBe(1);
    expect(performRestart).not.toHaveBeenCalled();

    // Force bypasses busy checks and schedules restart without blocking response
    const forceRes = await handler.handleRequest({
      type: "desktop_control_request",
      requestId: "r4",
      action: "restart",
      options: { delayMs: 2000, force: true },
    });
    expect(forceRes).toMatchObject({
      ok: true,
      action: "restart",
      alreadyScheduled: false,
      scheduledDelayMs: 2000,
      forced: true,
    });
    expect(performRestart).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2000);
    expect(performRestart).toHaveBeenCalledTimes(1);
  });

  it("schedules idle restart after returning ok, deduplicates repeats, and supports cancel", async () => {
    vi.useFakeTimers();
    const performRestart = vi.fn(async () => {});
    const handler = createDesktopControlHandler({
      hasMainWindow: () => true,
      reloadMainWindow: () => {},
      checkHealth: async () => ({ activeWork: false }),
      getTerminalCounts: () => ({ count: 0, remoteCount: 0 }),
      performRestart,
      getLocale: () => "zh-CN",
      log: () => {},
    });

    const first = await handler.handleRequest({
      type: "desktop_control_request",
      requestId: "r1",
      action: "restart",
      options: { delayMs: 99_999 },
    });
    expect(first).toMatchObject({
      ok: true,
      action: "restart",
      alreadyScheduled: false,
      scheduledDelayMs: 30_000,
    });

    await vi.advanceTimersByTimeAsync(5000);
    const second = await handler.handleRequest({
      type: "desktop_control_request",
      requestId: "r2",
      action: "restart",
    });
    expect(second).toMatchObject({
      ok: true,
      action: "restart",
      alreadyScheduled: true,
      scheduledDelayMs: 25_000,
    });

    handler.cancelPendingRestart();
    expect(handler.getPendingRestart()).toBeNull();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(performRestart).not.toHaveBeenCalled();
  });

  it("aborts a scheduled non-force restart if work or terminals start before the timer fires", async () => {
    vi.useFakeTimers();
    const performRestart = vi.fn(async () => {});
    let health: { activeWork?: boolean } | null = { activeWork: false };
    let terminals = { count: 0, remoteCount: 0 };

    const handler = createDesktopControlHandler({
      hasMainWindow: () => true,
      reloadMainWindow: () => {},
      checkHealth: async () => health,
      getTerminalCounts: () => terminals,
      performRestart,
      getLocale: () => "en-US",
      log: () => {},
    });

    const scheduled = await handler.handleRequest({
      type: "desktop_control_request",
      requestId: "r1",
      action: "restart",
      options: { delayMs: 5000 },
    });
    expect(scheduled).toMatchObject({ ok: true, alreadyScheduled: false, scheduledDelayMs: 5000 });

    // A new turn starts during the 5s grace window
    health = { activeWork: true };
    await vi.advanceTimersByTimeAsync(5000);
    expect(performRestart).not.toHaveBeenCalled();
    expect(handler.getPendingRestart()).toBeNull();

    // Schedule again, then open a terminal before timer fires
    health = { activeWork: false };
    await handler.handleRequest({
      type: "desktop_control_request",
      requestId: "r2",
      action: "restart",
      options: { delayMs: 5000 },
    });
    terminals = { count: 1, remoteCount: 0 };
    await vi.advanceTimersByTimeAsync(5000);
    expect(performRestart).not.toHaveBeenCalled();
  });

  it("allows an explicit force restart to preempt a pending non-force restart", async () => {
    vi.useFakeTimers();
    const performRestart = vi.fn(async () => {});
    const handler = createDesktopControlHandler({
      hasMainWindow: () => true,
      reloadMainWindow: () => {},
      checkHealth: async () => ({ activeWork: false }),
      getTerminalCounts: () => ({ count: 0, remoteCount: 0 }),
      performRestart,
      getLocale: () => "en-US",
      log: () => {},
    });

    const nonForce = await handler.handleRequest({
      type: "desktop_control_request",
      requestId: "r1",
      action: "restart",
      options: { delayMs: 30_000 },
    });
    expect(nonForce).toMatchObject({ ok: true, alreadyScheduled: false, scheduledDelayMs: 30_000 });

    const forced = await handler.handleRequest({
      type: "desktop_control_request",
      requestId: "r2",
      action: "restart",
      options: { delayMs: 1000, force: true },
    });
    expect(forced).toMatchObject({
      ok: true,
      alreadyScheduled: false,
      scheduledDelayMs: 1000,
      forced: true,
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(performRestart).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(performRestart).toHaveBeenCalledTimes(1);
  });

  it("ignores a cancelled non-force timer callback that resumes after inspectBusy resolves", async () => {
    vi.useFakeTimers();
    const performRestart = vi.fn(async () => {});
    let releaseSecondHealth!: (val: { activeWork?: boolean }) => void;
    let callCount = 0;

    const handler = createDesktopControlHandler({
      hasMainWindow: () => true,
      reloadMainWindow: () => {},
      checkHealth: () => {
        callCount += 1;
        if (callCount === 1) return Promise.resolve({ activeWork: false });
        return new Promise((resolve) => {
          releaseSecondHealth = resolve;
        });
      },
      getTerminalCounts: () => ({ count: 0, remoteCount: 0 }),
      performRestart,
      getLocale: () => "en-US",
      log: () => {},
    });

    await handler.handleRequest({
      type: "desktop_control_request",
      requestId: "r1",
      action: "restart",
      options: { delayMs: 2000 },
    });

    await vi.advanceTimersByTimeAsync(2000);
    expect(callCount).toBe(2);

    // Cancel while the timer's pre-restart health re-check is still in flight
    handler.cancelPendingRestart();
    releaseSecondHealth({ activeWork: false });
    await Promise.resolve();
    await Promise.resolve();

    expect(performRestart).not.toHaveBeenCalled();
  });

  it("deduplicates concurrent non-force restart requests while health check is in flight", async () => {
    vi.useFakeTimers();
    const performRestart = vi.fn(async () => {});
    const resolvers: Array<(val: { activeWork?: boolean }) => void> = [];
    let checks = 0;
    const handler = createDesktopControlHandler({
      hasMainWindow: () => true,
      reloadMainWindow: () => {},
      checkHealth: () => {
        checks += 1;
        if (checks <= 2) {
          return new Promise((resolve) => {
            resolvers.push(resolve);
          });
        }
        return Promise.resolve({ activeWork: false });
      },
      getTerminalCounts: () => ({ count: 0, remoteCount: 0 }),
      performRestart,
      getLocale: () => "en-US",
      log: () => {},
    });

    const p1 = handler.handleRequest({
      type: "desktop_control_request",
      requestId: "r1",
      action: "restart",
      options: { delayMs: 2000 },
    });
    const p2 = handler.handleRequest({
      type: "desktop_control_request",
      requestId: "r2",
      action: "restart",
      options: { delayMs: 2000 },
    });
    for (const resolve of resolvers) {
      resolve({ activeWork: false });
    }
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toMatchObject({ ok: true, alreadyScheduled: false });
    expect(r2).toMatchObject({ ok: true, alreadyScheduled: true });

    await vi.advanceTimersByTimeAsync(2000);
    expect(performRestart).toHaveBeenCalledTimes(1);
  });
});

describe("restart executing IPC handshake helpers", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function createFakeChild(sendImpl?: (msg: unknown) => void) {
    const emitter = new EventEmitter();
    return Object.assign(emitter, {
      connected: true,
      send: vi.fn((msg: unknown) => {
        sendImpl?.(msg);
      }),
    });
  }

  it("resolves with markerId on matching desktop_restart_executing_ack", async () => {
    const sent: unknown[] = [];
    const child = createFakeChild((msg) => {
      sent.push(msg);
      const req = msg as { requestId: string };
      queueMicrotask(() => {
        // Ignore mismatched ack first
        child.emit("message", {
          type: "desktop_restart_executing_ack",
          requestId: "other",
          ok: true,
          markerId: "wrong",
        });
        child.emit("message", {
          type: "desktop_restart_executing_ack",
          requestId: req.requestId,
          ok: true,
          markerId: "rst_abc",
        });
      });
    });

    const result = await notifyDaemonRestartExecuting(child, { requestId: "exec_1", timeoutMs: 500 });
    expect(sent).toEqual([{ type: "desktop_restart_executing", requestId: "exec_1" }]);
    expect(result).toEqual({ requestId: "exec_1", acked: true, markerId: "rst_abc" });
  });

  it("does not hang or throw on timeout, disconnect, or send failure", async () => {
    vi.useFakeTimers();
    const hanging = createFakeChild();
    const pTimeout = notifyDaemonRestartExecuting(hanging, { requestId: "exec_to", timeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    await expect(pTimeout).resolves.toEqual({ requestId: "exec_to", acked: false });

    const disconnected = createFakeChild();
    disconnected.connected = false;
    await expect(notifyDaemonRestartExecuting(disconnected)).resolves.toBeNull();

    const failing = createFakeChild(() => {
      throw new Error("pipe closed");
    });
    await expect(notifyDaemonRestartExecuting(failing, { requestId: "exec_err" })).resolves.toEqual({
      requestId: "exec_err",
      acked: false,
    });

    const cancelled: unknown[] = [];
    const child = createFakeChild((msg) => cancelled.push(msg));
    sendDaemonRestartCancelled(child, { requestId: "exec_1", markerId: "rst_abc" });
    expect(cancelled).toEqual([
      { type: "desktop_restart_cancelled", requestId: "exec_1", markerId: "rst_abc" },
    ]);
  });
});
