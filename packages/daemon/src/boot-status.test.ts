import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_STARTUP_ANIMATION_PREFERENCES,
  INTERACTIVE_RUNTIME_TYPES,
  type BootStatusResponse,
  type RuntimeHealthInfo,
  type RuntimeType,
} from "@haoagent/shared";
import { RuntimeManager } from "@haoagent/runtime";
import { startDaemonServer, type DaemonInstance } from "./server.js";

describe("daemon boot status telemetry & startupAnimation settings", () => {
  let tmpDir: string;
  let daemon: DaemonInstance | undefined;

  afterEach(async () => {
    if (daemon) {
      await daemon.close();
      daemon = undefined;
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("defaults legacy DB settings to enabled startupAnimation and persists valid updates", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-boot-settings-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      warmupRuntimes: false,
    });

    const initial = daemon.settingsStore.getSettings().startupAnimation;
    expect(initial).toEqual(DEFAULT_STARTUP_ANIMATION_PREFERENCES);

    const updated = daemon.settingsStore.updateSettings({
      startupAnimation: { enabled: false, theme: "dark", speed: "fast", sound: true },
    });
    expect(updated.startupAnimation).toEqual({
      ...DEFAULT_STARTUP_ANIMATION_PREFERENCES,
      enabled: false,
      theme: "dark",
      speed: "fast",
      sound: true,
    });

    const res = await fetch(`${daemon.baseUrl}/api/v1/system/info`);
    expect(res.ok).toBe(true);
    const info = (await res.json()) as { settings: { startupAnimation: unknown } };
    expect(info.settings.startupAnimation).toEqual(updated.startupAnimation);
  });

  it("reports only INTERACTIVE_RUNTIME_TYPES in /api/v1/boot/status and populates on /runtimes/health when warmup is off", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-boot-status-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      warmupRuntimes: false,
    });

    const beforeRes = await fetch(`${daemon.baseUrl}/api/v1/boot/status`);
    expect(beforeRes.status).toBe(200);
    const before = (await beforeRes.json()) as BootStatusResponse;
    expect(before.daemonReady).toBe(true);
    expect(before.runtimesWarmupStatus).toBe("idle");
    expect(before.runtimes.map((r) => r.type)).toEqual([...INTERACTIVE_RUNTIME_TYPES]);
    expect(before.summary).toEqual({
      total: INTERACTIVE_RUNTIME_TYPES.length,
      completed: 0,
      available: 0,
    });

    for (const [idx, type] of INTERACTIVE_RUNTIME_TYPES.entries()) {
      daemon.runtimeManager.register({
        type,
        capabilities: daemon.runtimeManager.getCapabilities(type),
        checkHealth: async () =>
          idx < 4
            ? { type, available: true, version: `1.${idx}.0`, authStatus: "authenticated" }
            : { type, available: false },
        createSession: async () => {
          throw new Error("not used");
        },
      });
    }
    for (const type of ["acp", "pty", "mock"] as const) {
      daemon.runtimeManager.register({
        type,
        capabilities: daemon.runtimeManager.getCapabilities(type),
        checkHealth: async () => ({ type, available: true }),
        createSession: async () => {
          throw new Error("not used");
        },
      });
    }

    const healthRes = await fetch(`${daemon.baseUrl}/api/v1/runtimes/health`);
    expect(healthRes.status).toBe(200);

    const afterRes = await fetch(`${daemon.baseUrl}/api/v1/boot/status`);
    const after = (await afterRes.json()) as BootStatusResponse;
    expect(after.runtimesWarmupStatus).toBe("done");
    expect(after.runtimes).toHaveLength(INTERACTIVE_RUNTIME_TYPES.length);
    expect(after.summary).toEqual({
      total: INTERACTIVE_RUNTIME_TYPES.length,
      completed: INTERACTIVE_RUNTIME_TYPES.length,
      available: 4,
    });
    expect(after.runtimes[0]).toMatchObject({
      type: INTERACTIVE_RUNTIME_TYPES[0],
      status: "available",
      version: "1.0.0",
      authStatus: "authenticated",
    });
    expect(after.runtimes[4]).toMatchObject({
      type: INTERACTIVE_RUNTIME_TYPES[4],
      status: "unavailable",
    });
  });

  it("emits onItemStarted respecting concurrency=2 so queued items stay pending until started", async () => {
    const manager = new RuntimeManager();
    const blockers: Array<() => void> = [];
    const started: RuntimeType[] = [];
    const checked: RuntimeType[] = [];
    let activeNow = 0;
    let maxActive = 0;

    for (const type of INTERACTIVE_RUNTIME_TYPES) {
      manager.register({
        type,
        capabilities: manager.getCapabilities(type),
        checkHealth: () =>
          new Promise<RuntimeHealthInfo>((resolve) => {
            activeNow += 1;
            maxActive = Math.max(maxActive, activeNow);
            blockers.push(() => {
              activeNow -= 1;
              resolve({ type, available: true, version: "1.0.0" });
            });
          }),
        createSession: async () => {
          throw new Error("not used");
        },
      });
    }

    const promise = manager.checkAllHealth(undefined, {
      checkUpdates: false,
      prioritizeTypes: INTERACTIVE_RUNTIME_TYPES,
      onItemStarted: (type) => started.push(type),
      onItemChecked: (info) => checked.push(info.type),
    });

    await Promise.resolve();
    expect(started).toHaveLength(2);
    expect(maxActive).toBe(2);

    while (blockers.length > 0) {
      const next = blockers.shift()!;
      next();
      await new Promise((r) => setTimeout(r, 5));
    }

    await promise;
    expect(maxActive).toBe(2);
    expect(started.slice(0, INTERACTIVE_RUNTIME_TYPES.length)).toEqual([...INTERACTIVE_RUNTIME_TYPES]);
    expect(checked.length).toBeGreaterThanOrEqual(INTERACTIVE_RUNTIME_TYPES.length);
  });
});
