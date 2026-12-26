import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DesktopControlService } from "./core/desktop-control.js";
import { startDaemonServer, type DaemonInstance } from "./server.js";

describe("desktop control HTTP routes", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;
  let connected: boolean;
  let sentActions: Array<{ action: string; options?: { delayMs?: number; force?: boolean } }>;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-desktop-ctrl-"));
    connected = true;
    sentActions = [];
    const desktopControl = new DesktopControlService({
      isConnected: () => connected,
      send: (msg) => {
        sentActions.push({ action: msg.action, options: msg.options });
        queueMicrotask(() => {
          if (msg.action === "reload-ui") {
            desktopControl.receiveResponse({
              type: "desktop_control_response",
              requestId: msg.requestId,
              ok: true,
              action: "reload-ui",
            });
          } else {
            desktopControl.receiveResponse({
              type: "desktop_control_response",
              requestId: msg.requestId,
              ok: false,
              action: "restart",
              busy: true,
              errorCode: "desktop_busy",
              activeWork: true,
              terminalCount: 1,
            });
          }
        });
      },
    });
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      warmupRuntimes: false,
      startAutomationScheduler: false,
      desktopControl,
    });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("enforces trusted local origin on GET /api/v1/desktop/control/status", async () => {
    const blocked = await fetch(`${daemon.baseUrl}/api/v1/desktop/control/status`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(blocked.status).toBe(403);

    const okRes = await fetch(`${daemon.baseUrl}/api/v1/desktop/control/status`);
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as { status: { managed: boolean; ipcConnected: boolean } };
    expect(body.status.managed).toBe(true);
    expect(body.status.ipcConnected).toBe(true);
  });

  it("enforces loopback auth and trusted origin on POST /api/v1/desktop/control", async () => {
    const noAuth = await fetch(`${daemon.baseUrl}/api/v1/desktop/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "reload_ui" }),
    });
    expect(noAuth.status).toBe(403);

    const badOrigin = await fetch(`${daemon.baseUrl}/api/v1/desktop/control`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
        Authorization: `Bearer ${daemon.sshDesktop.control}`,
      },
      body: JSON.stringify({ action: "reload_ui" }),
    });
    expect(badOrigin.status).toBe(403);
    expect(sentActions).toHaveLength(0);
  });

  it("validates payload and proxies reload_ui, restart_app busy, status, and unmanaged", async () => {
    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${daemon.sshDesktop.control}`,
    };

    const badAction = await fetch(`${daemon.baseUrl}/api/v1/desktop/control`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: "shutdown_universe" }),
    });
    expect(badAction.status).toBe(400);

    const badDelay = await fetch(`${daemon.baseUrl}/api/v1/desktop/control`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: "restart_app", delay_ms: "fast" }),
    });
    expect(badDelay.status).toBe(400);

    const reloadRes = await fetch(`${daemon.baseUrl}/api/v1/desktop/control`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: "reload_ui" }),
    });
    expect(reloadRes.status).toBe(200);
    const reloadBody = (await reloadRes.json()) as { ok: boolean; action: string };
    expect(reloadBody.ok).toBe(true);
    expect(reloadBody.action).toBe("reload-ui");

    const busyRes = await fetch(`${daemon.baseUrl}/api/v1/desktop/control`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: "restart_app", delayMs: 2500 }),
    });
    expect(busyRes.status).toBe(409);
    const busyBody = (await busyRes.json()) as { ok: boolean; busy: boolean; errorCode: string };
    expect(busyBody.ok).toBe(false);
    expect(busyBody.busy).toBe(true);
    expect(busyBody.errorCode).toBe("desktop_busy");
    expect(sentActions[1]).toEqual({
      action: "restart",
      options: { delayMs: 2500, force: false },
    });

    connected = false;
    const unmanagedRes = await fetch(`${daemon.baseUrl}/api/v1/desktop/control`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: "reload_ui" }),
    });
    expect(unmanagedRes.status).toBe(409);
    const unmanagedBody = (await unmanagedRes.json()) as { errorCode: string };
    expect(unmanagedBody.errorCode).toBe("desktop_not_managed");

    connected = true;
    const badDefer = await fetch(`${daemon.baseUrl}/api/v1/desktop/control`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: "restart_app", defer_until_idle: "yes" }),
    });
    expect(badDefer.status).toBe(400);

    const mixedBadDelay = await fetch(`${daemon.baseUrl}/api/v1/desktop/control`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: "restart_app", delayMs: 2000, delay_ms: "bad" }),
    });
    expect(mixedBadDelay.status).toBe(400);

    const mixedBadDefer = await fetch(`${daemon.baseUrl}/api/v1/desktop/control`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: "restart_app", deferUntilIdle: true, defer_until_idle: "bad" }),
    });
    expect(mixedBadDefer.status).toBe(400);

    const deferredRes = await fetch(`${daemon.baseUrl}/api/v1/desktop/control`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: "restart_app", defer_until_idle: true, delay_ms: 3000 }),
    });
    expect(deferredRes.status).toBe(200);
    const deferredBody = (await deferredRes.json()) as { ok: boolean; waitingForIdle: boolean };
    expect(deferredBody.ok).toBe(true);
    expect(deferredBody.waitingForIdle).toBe(true);
    // Should not send IPC until idle monitor ticks
    expect(sentActions).toHaveLength(2);

    const badChannel = await fetch(`${daemon.baseUrl}/api/v1/desktop/control`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: "restart_app", channelId: 123 }),
    });
    expect(badChannel.status).toBe(400);
  });
});
