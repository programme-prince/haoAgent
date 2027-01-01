import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ListeningPortsResponse } from "@haoagent/shared";
import { PortsScanner } from "./core/ports-scanner.js";
import { startDaemonServer, type DaemonInstance } from "./server.js";

describe("GET /api/v1/system/ports", () => {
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

  it("returns attributed workspace and external ports and supports refresh=1", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-ports-route-"));
    let scanCalls = 0;
    const scanner = new PortsScanner({
      platform: "win32",
      cacheTtlMs: 60_000,
      resolveWorkspaces: async () => [
        { id: "project:main", path: "D:\\haoAgent", name: "haoAgent", kind: "project" },
      ],
      collectRawSnapshot: async () => {
        scanCalls += 1;
        return {
          sockets: [
            { port: 18790, pid: 100, address: "127.0.0.1", family: "ipv4" },
            { port: 135, pid: 200, address: "0.0.0.0", family: "ipv4" },
          ],
          processes: new Map([
            [100, { pid: 100, name: "electron.exe", commandLine: "electron.exe D:\\haoAgent" }],
            [200, { pid: 200, name: "svchost.exe" }],
          ]),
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
      portsScanner: scanner,
    });

    const firstRes = await fetch(`${daemon.baseUrl}/api/v1/system/ports`);
    expect(firstRes.status).toBe(200);
    const first = (await firstRes.json()) as ListeningPortsResponse;
    expect(first.counts).toEqual({ workspace: 1, external: 1 });
    expect(first.ports[0]).toMatchObject({
      port: 18790,
      processName: "electron.exe",
      workspaceName: "haoAgent",
      external: false,
    });
    expect(first.ports[1]).toMatchObject({
      port: 135,
      processName: "svchost.exe",
      external: true,
    });

    // Cached hit
    await fetch(`${daemon.baseUrl}/api/v1/system/ports`);
    expect(scanCalls).toBe(1);

    // Explicit refresh bypasses cache
    const refreshed = await fetch(`${daemon.baseUrl}/api/v1/system/ports?refresh=1`);
    expect(refreshed.status).toBe(200);
    expect(scanCalls).toBe(2);

    // Untrusted Origin rejected
    const forbidden = await fetch(`${daemon.baseUrl}/api/v1/system/ports`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(forbidden.status).toBe(403);

    // Sandboxed iframe / data URL Origin: null rejected
    const nullOrigin = await fetch(`${daemon.baseUrl}/api/v1/system/ports`, {
      headers: { Origin: "null" },
    });
    expect(nullOrigin.status).toBe(403);
  });

  it("returns 200 with empty list and error when port enumeration fails", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-ports-err-"));
    const failingScanner = new PortsScanner({
      platform: "win32",
      collectRawSnapshot: async () => ({
        sockets: [],
        processes: new Map(),
        error: "mock enumeration failure",
        errorCode: "enumeration_failed",
      }),
    });

    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      warmupRuntimes: false,
      portsScanner: failingScanner,
    });

    const res = await fetch(`${daemon.baseUrl}/api/v1/system/ports`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ListeningPortsResponse;
    expect(body.ports).toEqual([]);
    expect(body.counts).toEqual({ workspace: 0, external: 0 });
    expect(body.error).toBe("mock enumeration failure");
    expect(body.errorCode).toBe("enumeration_failed");
  });
});
