import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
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

  it("probes only requested types when onlyTypes is specified", async () => {
    const manager = new RuntimeManager();
    const called: RuntimeType[] = [];
    for (const type of [...INTERACTIVE_RUNTIME_TYPES, "acp", "pty", "mock"] as const) {
      manager.register({
        type,
        capabilities: manager.getCapabilities(type),
        checkHealth: async () => {
          called.push(type);
          return { type, available: true, version: "1.0.0" };
        },
        createSession: async () => {
          throw new Error("not used");
        },
      });
    }

    const res = await manager.checkAllHealth(undefined, {
      checkUpdates: false,
      onlyTypes: INTERACTIVE_RUNTIME_TYPES,
    });
    expect(res.map((r) => r.type)).toEqual([...INTERACTIVE_RUNTIME_TYPES]);
    expect(called).toEqual([...INTERACTIVE_RUNTIME_TYPES]);
    expect(called).not.toContain("acp");
    expect(called).not.toContain("pty");
  });

  it("single-flights /api/v1/runtimes/health onto active interactive warmup and defers non-interactive probes", async () => {
    let releaseInteractive!: () => void;
    let releaseNonInteractive!: () => void;
    const interactiveGate = new Promise<void>((resolve) => {
      releaseInteractive = resolve;
    });
    const nonInteractiveGate = new Promise<void>((resolve) => {
      releaseNonInteractive = resolve;
    });
    const calls: Array<{ onlyTypes?: readonly RuntimeType[] }> = [];
    let cachedItems: RuntimeHealthInfo[] = [];
    const spy = vi
      .spyOn(RuntimeManager.prototype, "checkAllHealth")
      .mockImplementation(async function (this: RuntimeManager, _overrides, options) {
        calls.push({ onlyTypes: options?.onlyTypes });
        const types = options?.onlyTypes ?? [...INTERACTIVE_RUNTIME_TYPES, "acp", "pty", "mock"];
        const isInteractivePass = types.every((t) =>
          (INTERACTIVE_RUNTIME_TYPES as readonly string[]).includes(t)
        );
        if (isInteractivePass) {
          for (const t of types) options?.onItemStarted?.(t);
          await interactiveGate;
          const items: RuntimeHealthInfo[] = types.map((type) => ({
            type,
            available: true,
            version: "1.2.3",
          }));
          cachedItems = items;
          for (const info of items) options?.onItemChecked?.(info, 12);
          return items;
        }
        await nonInteractiveGate;
        return types.map((type) => ({ type, available: false }));
      });
    const cachedSpy = vi
      .spyOn(RuntimeManager.prototype, "getCachedHealth")
      .mockImplementation(() => cachedItems);
    const refreshVersionsSpy = vi
      .spyOn(RuntimeManager.prototype, "refreshLatestVersions")
      .mockResolvedValue(false);

    try {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-boot-singleflight-"));
      daemon = await startDaemonServer({
        port: 0,
        dataDir: tmpDir,
        dbPath: path.join(tmpDir, "haoagent.db"),
        seedDefaults: false,
        watchMemoryFiles: false,
        warmupRuntimes: true,
      });

      // Exactly one warmup sweep launched for interactive types only.
      expect(calls).toHaveLength(1);
      expect(calls[0]?.onlyTypes).toEqual([...INTERACTIVE_RUNTIME_TYPES]);

      // Track when both GET /runtimes/health handlers have actually entered the route.
      let entered = 0;
      const bothEntered = new Promise<void>((resolve) => {
        const orig = daemon!.aiAccountStore.getSnapshot.bind(daemon!.aiAccountStore);
        vi.spyOn(daemon!.aiAccountStore, "getSnapshot").mockImplementation(async () => {
          entered += 1;
          if (entered >= 2) resolve();
          return orig();
        });
      });

      // Two concurrent GET /runtimes/health requests must wait on the SAME warmup task.
      const p1 = fetch(`${daemon.baseUrl}/api/v1/runtimes/health`).then((r) => r.json());
      const p2 = fetch(`${daemon.baseUrl}/api/v1/runtimes/health`).then((r) => r.json());
      await bothEntered;
      expect(calls).toHaveLength(1);

      releaseInteractive();
      const [b1, b2] = (await Promise.all([p1, p2])) as Array<{ runtimes: RuntimeHealthInfo[] }>;
      expect(b1.runtimes.map((r) => r.type)).toEqual([...INTERACTIVE_RUNTIME_TYPES]);
      expect(b2.runtimes.map((r) => r.type)).toEqual([...INTERACTIVE_RUNTIME_TYPES]);

      // Boot status is already done even though non-interactive background probe is still blocked.
      const status = (await fetch(`${daemon.baseUrl}/api/v1/boot/status`).then((r) =>
        r.json()
      )) as BootStatusResponse;
      expect(status.runtimesWarmupStatus).toBe("done");
      expect(status.summary).toEqual({
        total: INTERACTIVE_RUNTIME_TYPES.length,
        completed: INTERACTIVE_RUNTIME_TYPES.length,
        available: INTERACTIVE_RUNTIME_TYPES.length,
      });

      // A third GET arriving while non-interactive background probe is still blocked
      // must return immediately from cache without invoking checkAllHealth.
      const b3 = (await fetch(`${daemon.baseUrl}/api/v1/runtimes/health`).then((r) =>
        r.json()
      )) as { runtimes: RuntimeHealthInfo[] };
      expect(b3.runtimes.map((r) => r.type)).toEqual([...INTERACTIVE_RUNTIME_TYPES]);
      expect(calls).toHaveLength(2);
      expect(calls[1]?.onlyTypes).not.toContain("codex-app");

      const warmupEvent = new Promise<{ type: string; reason?: string }>((resolve, reject) => {
        const ws = new WebSocket(`ws://${daemon!.host}:${daemon!.port}/ws`);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("timed out waiting for runtimes.updated warmup event"));
        }, 3000);
        ws.once("open", () => {
          ws.send(JSON.stringify({ type: "subscribe", channelIds: ["*"] }));
          releaseNonInteractive();
        });
        ws.on("message", (raw) => {
          const parsed = JSON.parse(raw.toString()) as {
            event?: { type?: string; reason?: string };
          };
          if (parsed.event?.type === "runtimes.updated" && parsed.event.reason === "warmup") {
            clearTimeout(timer);
            ws.close();
            resolve({ type: parsed.event.type, reason: parsed.event.reason });
          }
        });
        ws.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      await expect(warmupEvent).resolves.toEqual({ type: "runtimes.updated", reason: "warmup" });
    } finally {
      spy.mockRestore();
      cachedSpy.mockRestore();
      refreshVersionsSpy.mockRestore();
    }
  });
});
