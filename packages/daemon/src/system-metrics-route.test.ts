import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SystemMetricsSnapshot } from "@haoagent/shared";
import { SystemMetricsCollector, isLoopbackRemoteAddress } from "./core/system-metrics.js";
import { startDaemonServer, type DaemonInstance } from "./server.js";

describe("GET /api/v1/system/metrics", () => {
  let tmpDir = "";
  let daemon: DaemonInstance | undefined;

  afterEach(async () => {
    if (daemon) {
      await daemon.close();
      daemon = undefined;
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it("returns metrics snapshot, respects cache TTL and refresh=1, and rejects untrusted origins", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-metrics-route-"));
    let collectCalls = 0;
    const collector = new SystemMetricsCollector({
      platform: "win32",
      cacheTtlMs: 60_000,
      daemonPid: 500,
      readDaemonMemoryBytes: () => 64_000_000,
      resolveWorkspaces: async () => [
        { id: "project:main", path: "D:\\haoAgent", name: "haoAgent", kind: "project" },
      ],
      resolveDesktopMetrics: async () => ({
        mainPid: 100,
        mainMemoryBytes: 120_000_000,
        renderers: [{ pid: 101, memoryBytes: 180_000_000 }],
        browsers: [{ label: "localhost:5173", webContentsId: 1, pid: 102, memoryBytes: 40_000_000 }],
        terminals: [{ sessionId: "t1", pid: 700, cwd: "D:\\haoAgent", shell: "powershell", status: "running" }],
      }),
      collectRawSample: async () => {
        collectCalls += 1;
        return {
          totalMemoryBytes: 16_000_000_000,
          availableMemoryBytes: 8_000_000_000,
          availableMemorySource: "win32_os",
          cpuSample: {
            totalMs: 10_000 + collectCalls * 2000,
            idleMs: 8_000 + collectCalls * 1200,
            coreCount: 8,
          },
          loadAverage1m: null,
          processes: new Map([[700, { pid: 700, name: "pwsh.exe", memoryBytes: 50_000_000 }]]),
        };
      },
    });

    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      warmupRuntimes: false,
      systemMetricsCollector: collector,
    });

    // First sample: CPU% is null (no previous snapshot)
    const firstRes = await fetch(`${daemon.baseUrl}/api/v1/system/metrics`);
    expect(firstRes.status).toBe(200);
    const first = (await firstRes.json()) as SystemMetricsSnapshot;
    expect(first.host.cpuPercent).toBeNull();
    expect(first.host.cpuCoreCount).toBe(8);
    expect(first.host.availableMemorySource).toBe("win32_os");
    expect(first.terminals).toHaveLength(1);
    expect(first.terminals[0]).toMatchObject({
      sessionId: "t1",
      workspaceName: "haoAgent",
      memoryBytes: 50_000_000,
    });
    expect(first.browsers).toHaveLength(1);
    expect(first.breakdown.trackedBytes).toBeGreaterThan(0);

    // Cache hit within TTL
    const cachedRes = await fetch(`${daemon.baseUrl}/api/v1/system/metrics`);
    expect(cachedRes.status).toBe(200);
    expect(collectCalls).toBe(1);

    // Explicit refresh bypasses cache and computes delta CPU% (busy 800 / total 2000 = 40%)
    const refreshedRes = await fetch(`${daemon.baseUrl}/api/v1/system/metrics?refresh=1`);
    expect(refreshedRes.status).toBe(200);
    const refreshed = (await refreshedRes.json()) as SystemMetricsSnapshot;
    expect(collectCalls).toBe(2);
    expect(refreshed.host.cpuPercent).toBe(40);

    // Untrusted external Origin rejected
    const evilOrigin = await fetch(`${daemon.baseUrl}/api/v1/system/metrics`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(evilOrigin.status).toBe(403);

    // Sandboxed iframe Origin: null rejected
    const nullOrigin = await fetch(`${daemon.baseUrl}/api/v1/system/metrics`, {
      headers: { Origin: "null" },
    });
    expect(nullOrigin.status).toBe(403);

    // Preview server origin rejected
    const previewOrigin = await fetch(`${daemon.baseUrl}/api/v1/system/metrics`, {
      headers: { Origin: daemon.previewBaseUrl },
    });
    expect(previewOrigin.status).toBe(403);

    // Localhost origin allowed
    const localOrigin = await fetch(`${daemon.baseUrl}/api/v1/system/metrics`, {
      headers: { Origin: "http://127.0.0.1:5173" },
    });
    expect(localOrigin.status).toBe(200);
  });

  it("returns 200 with sanitized error when platform is unsupported", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-metrics-err-"));
    const collector = new SystemMetricsCollector({
      platform: "aix" as NodeJS.Platform,
    });

    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      warmupRuntimes: false,
      systemMetricsCollector: collector,
    });

    const res = await fetch(`${daemon.baseUrl}/api/v1/system/metrics`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as SystemMetricsSnapshot;
    expect(body.errorCode).toBe("unsupported_platform");
    expect(body.error).toContain("Unsupported platform");
    expect(body.haoagent.renderers).toEqual([]);
  });

  it("rejects non-loopback remote addresses in the loopback guard", () => {
    expect(isLoopbackRemoteAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackRemoteAddress("::1")).toBe(true);
    expect(isLoopbackRemoteAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackRemoteAddress("192.168.1.50")).toBe(false);
    expect(isLoopbackRemoteAddress("::ffff:10.0.0.2")).toBe(false);
    expect(isLoopbackRemoteAddress(undefined)).toBe(false);
  });
});
