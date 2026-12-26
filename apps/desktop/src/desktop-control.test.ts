import { afterEach, describe, expect, it, vi } from "vitest";
import { isDesktopControlRequest } from "@haoagent/shared";
import { createDesktopControlHandler } from "./desktop-control.js";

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
});
