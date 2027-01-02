import { describe, expect, it } from "vitest";
import type { DesktopMetricsPayload } from "@haoagent/shared";
import {
  DesktopMetricsBridge,
  SystemMetricsCollector,
  buildSystemMetricsSnapshot,
  collectRawSystemMetricsSample,
  computeHostCpuPercent,
  parseLinuxProcMeminfo,
  parseMacVmStat,
  parsePosixPsMetrics,
  parseWindowsCombinedCimJson,
  parseWindowsOperatingSystemJson,
  parseWindowsProcessMetricsJson,
  parseWindowsTasklistCsvWithMemory,
  sanitizeMetricsError,
  type ProcessResourceInfo,
  type RawSystemMetricsSample,
} from "./system-metrics.js";

describe("system-metrics parsers and platform fallbacks", () => {
  it("computes host CPU percent from two samples and returns null on first sample", () => {
    const first = { totalMs: 1000, idleMs: 800, coreCount: 8 };
    const second = { totalMs: 2000, idleMs: 1400, coreCount: 8 };
    expect(computeHostCpuPercent(null, first)).toBeNull();
    // deltaTotal = 1000, deltaIdle = 600 => busy = 400 => 40%
    expect(computeHostCpuPercent(first, second)).toBe(40);
    // Zero delta returns null rather than NaN
    expect(computeHostCpuPercent(second, second)).toBeNull();
  });

  it("parses macOS vm_stat with explicit page size", () => {
    const sample = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                               10000.",
      "Pages active:                             50000.",
      "Pages inactive:                           20000.",
      "Pages speculative:                         5000.",
      "Pages purgeable:                           2500.",
    ].join("\n");
    expect(parseMacVmStat(sample)).toBe((10000 + 20000 + 5000 + 2500) * 16384);
    expect(parseMacVmStat("")).toBeNull();
  });

  it("parses Linux /proc/meminfo MemAvailable and falls back to null when absent", () => {
    const meminfo = [
      "MemTotal:       16384000 kB",
      "MemFree:         2048000 kB",
      "MemAvailable:    8192000 kB",
    ].join("\n");
    expect(parseLinuxProcMeminfo(meminfo)).toBe(8192000 * 1024);
    expect(parseLinuxProcMeminfo("MemTotal: 16384000 kB\nMemFree: 2048000 kB\n")).toBeNull();
  });

  it("parses Windows Win32_OperatingSystem, Win32_Process, and combined CIM JSON", () => {
    expect(
      parseWindowsOperatingSystemJson(
        JSON.stringify({ FreePhysicalMemory: 4096000, TotalVisibleMemorySize: 16384000 })
      )
    ).toEqual({
      freeBytes: 4096000 * 1024,
      totalBytes: 16384000 * 1024,
    });

    const procs = parseWindowsProcessMetricsJson(
      JSON.stringify([
        {
          ProcessId: 100,
          ParentProcessId: 10,
          Name: "node.exe",
          ExecutablePath: "C:\\Program Files\\nodejs\\node.exe",
          CommandLine: "node.exe D:\\repo\\app.js",
          WorkingSetSize: 52428800,
          KernelModeTime: 10_000_000,
          UserModeTime: 25_000_000,
        },
      ])
    );
    expect(procs.get(100)).toMatchObject({
      pid: 100,
      parentPid: 10,
      name: "node.exe",
      memoryBytes: 52428800,
      cpuTimeMs: 3500,
    });

    const combined = parseWindowsCombinedCimJson(
      JSON.stringify({
        os: { FreePhysicalMemory: 2000000, TotalVisibleMemorySize: 8000000 },
        processes: [
          { ProcessId: 42, ParentProcessId: 1, Name: "pwsh.exe", WorkingSetSize: 10485760 },
        ],
      })
    );
    expect(combined.osInfo).toEqual({
      freeBytes: 2000000 * 1024,
      totalBytes: 8000000 * 1024,
    });
    expect(combined.processes.get(42)?.memoryBytes).toBe(10485760);
  });

  it("parses Windows tasklist CSV fallback with localized memory formatting", () => {
    const csv = [
      "\"pwsh.exe\",\"1234\",\"Console\",\"1\",\"45,120 K\"",
      "\"node.exe\",\"5678\",\"Console\",\"1\",\"102.400 KB\"",
    ].join("\r\n");
    const map = parseWindowsTasklistCsvWithMemory(csv);
    expect(map.get(1234)).toEqual({ pid: 1234, name: "pwsh.exe", memoryBytes: 45120 * 1024 });
    expect(map.get(5678)).toEqual({ pid: 5678, name: "node.exe", memoryBytes: 102400 * 1024 });
  });

  it("parses POSIX ps output including decimal comma locales", () => {
    const psOut = [
      "  101     1  12.5 51200 /usr/bin/node /srv/app/server.js",
      "  202   101   3,4 10240 /bin/zsh -l",
    ].join("\n");
    const map = parsePosixPsMetrics(psOut);
    expect(map.get(101)).toMatchObject({
      pid: 101,
      parentPid: 1,
      name: "node",
      cpuPercent: 12.5,
      memoryBytes: 51200 * 1024,
    });
    expect(map.get(202)).toMatchObject({
      pid: 202,
      parentPid: 101,
      name: "zsh",
      cpuPercent: 3.4,
      memoryBytes: 10240 * 1024,
    });
  });

  it("sanitizes errors to strip stack traces, execFile command lines, local paths, tokens, and URL secrets in linear time", () => {
    const err = new Error(
      "Request failed for https://alice:pw123@host.local/api?token=secret123#frag Bearer abc.def.ghi Basic dXNlcjpwYXNz Authorization: secret_hdr C:\\Users\\alice\\secrets\\key.pem /Users/alice/.ssh/id_rsa\n    at collect (/app/secret/path.ts:42:10)"
    );
    const cleaned = sanitizeMetricsError(err);
    expect(cleaned).not.toContain("secret123");
    expect(cleaned).not.toContain("pw123");
    expect(cleaned).not.toContain("abc.def.ghi");
    expect(cleaned).not.toContain("dXNlcjpwYXNz");
    expect(cleaned).not.toContain("secret_hdr");
    expect(cleaned).not.toContain("C:\\Users\\alice");
    expect(cleaned).not.toContain("/Users/alice");
    expect(cleaned).not.toContain("at collect");
    expect(cleaned).toContain("Bearer [redacted]");
    expect(cleaned).toContain("Basic [redacted]");
    expect(cleaned).toContain("Authorization: [redacted]");
    expect(cleaned).toContain("https://[redacted]@host.local/api?[redacted]#frag");

    // Node execFile errors include the full binary path and command line — must be stripped
    const execErr = new Error(
      "Command failed: C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -Command Get-CimInstance"
    );
    const cleanedExec = sanitizeMetricsError(execErr);
    expect(cleanedExec).toBe("Command execution failed");
    expect(cleanedExec).not.toContain("powershell.exe");
    expect(cleanedExec).not.toContain("Get-CimInstance");

    // Killed/timed-out subprocess maps cleanly
    const timeoutErr = Object.assign(new Error("Command failed: ps -e"), { killed: true, signal: "SIGTERM" });
    expect(sanitizeMetricsError(timeoutErr)).toBe("Command timed out");

    // Linear-time guard against polynomial ReDoS on repeated http:// without '?'
    const hostile = "http://a".repeat(8000);
    const start = performance.now();
    const res = sanitizeMetricsError(hostile);
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(200);
    expect(res.length).toBeLessThanOrEqual(300);
  });

  it("returns unsupported_platform on unknown OS platforms", async () => {
    const raw = await collectRawSystemMetricsSample("aix" as NodeJS.Platform);
    expect(raw.errorCode).toBe("unsupported_platform");
    expect(raw.error).toContain("Unsupported platform");
  });
});

describe("buildSystemMetricsSnapshot attribution and breakdown", () => {
  it("handles headless (non-Electron) environment with empty renderers and no error", () => {
    const raw: RawSystemMetricsSample = {
      totalMemoryBytes: 16 * 1024 ** 3,
      availableMemoryBytes: 8 * 1024 ** 3,
      availableMemorySource: "proc_meminfo",
      cpuSample: { totalMs: 1000, idleMs: 700, coreCount: 8 },
      loadAverage1m: 1.25,
      processes: new Map(),
    };
    const snap = buildSystemMetricsSnapshot({
      raw,
      previousCpuSample: null,
      desktopMetrics: null,
      activeAgents: [],
      workspaces: [],
      daemonPid: 500,
      daemonMemoryBytes: 120 * 1024 * 1024,
      platform: "linux",
      sampledAt: "2027-01-02T00:00:00.000Z",
    });

    expect(snap.error).toBeUndefined();
    expect(snap.host.cpuPercent).toBeNull();
    expect(snap.host.availableMemorySource).toBe("proc_meminfo");
    expect(snap.haoagent.renderers).toEqual([]);
    expect(snap.haoagent.desktopMetricsAvailable).toBe(false);
    expect(snap.haoagent.daemon).toBe(120 * 1024 * 1024);
    expect(snap.breakdown.haoagentBytes).toBe(120 * 1024 * 1024);
    expect(snap.breakdown.otherBytes).toBe(snap.host.usedMemoryBytes - 120 * 1024 * 1024);
    expect(snap.unmeasuredTerminalCount).toBe(0);
  });

  it("attributes terminal trees, agent trees, browsers, Electron processes, and tracks unmeasured terminals honestly", () => {
    const processes = new Map<number, ProcessResourceInfo>([
      [100, { pid: 100, name: "electron.exe", memoryBytes: 100_000_000 }],
      [500, { pid: 500, parentPid: 100, name: "node.exe", memoryBytes: 80_000_000 }],
      // Terminal 1 root + child process
      [700, { pid: 700, parentPid: 100, name: "pwsh.exe", memoryBytes: 30_000_000, cpuPercent: 1.5 }],
      [701, { pid: 701, parentPid: 700, name: "vitest.exe", memoryBytes: 70_000_000, cpuPercent: 12.5 }],
      // Agent 1 descendant of daemon (pid 500) matching workspace cwd in commandLine
      [
        800,
        {
          pid: 800,
          parentPid: 500,
          name: "codex.exe",
          commandLine: "codex.exe --cwd D:\\repo\\haoAgent",
          memoryBytes: 200_000_000,
          cpuPercent: 15.0,
        },
      ],
      [801, { pid: 801, parentPid: 800, name: "node.exe", memoryBytes: 50_000_000, cpuPercent: 5.0 }],
    ]);

    const desktopMetrics: DesktopMetricsPayload = {
      mainPid: 100,
      mainMemoryBytes: 100_000_000,
      renderers: [{ pid: 101, memoryBytes: 150_000_000, label: "Renderer" }],
      utilityMemoryBytes: 40_000_000,
      utilityPids: [102],
      browsers: [{ label: "localhost:5173", webContentsId: 7, pid: 103, memoryBytes: 90_000_000 }],
      terminals: [
        { sessionId: "term-1", pid: 700, cwd: "D:\\repo\\haoAgent", shell: "powershell", label: "PowerShell", status: "running" },
        // Unmeasured terminal: PID missing from process table
        { sessionId: "term-2", pid: 9999, cwd: "D:\\repo\\haoAgent", shell: "cmd", label: "CMD", status: "running" },
        // Exited terminal should be ignored
        { sessionId: "term-exited", pid: 700, cwd: "D:\\repo\\haoAgent", shell: "cmd", status: "exited" },
      ],
    };

    const snap = buildSystemMetricsSnapshot({
      raw: {
        totalMemoryBytes: 10_000_000_000,
        availableMemoryBytes: 6_000_000_000,
        availableMemorySource: "win32_os",
        cpuSample: { totalMs: 2000, idleMs: 1500, coreCount: 8 },
        loadAverage1m: null,
        processes,
      },
      previousCpuSample: { totalMs: 1000, idleMs: 800, coreCount: 8 },
      desktopMetrics,
      activeAgents: [
        {
          sessionId: "ch_1:bot_1",
          label: "jiejie",
          botId: "bot_1",
          channelId: "ch_1",
          runtimeType: "codex",
          cwd: "D:\\repo\\haoAgent",
        },
        // Unmatched agent (no running child process) -> must stay null, never fabricated as 0
        {
          sessionId: "ch_2:bot_2",
          label: "haohao",
          botId: "bot_2",
          channelId: "ch_2",
          runtimeType: "claude",
          cwd: "D:\\repo\\other-project",
        },
      ],
      workspaces: [{ id: "project:main", path: "D:\\repo\\haoAgent", name: "haoAgent", kind: "project" }],
      daemonPid: 500,
      daemonMemoryBytes: 80_000_000,
      platform: "win32",
      sampledAt: "2027-01-02T00:00:01.000Z",
    });

    expect(snap.host.cpuPercent).toBe(30);
    expect(snap.host.usedMemoryBytes).toBe(4_000_000_000);
    expect(snap.haoagent.totalMemoryBytes).toBe(100_000_000 + 80_000_000 + 150_000_000 + 40_000_000);
    expect(snap.haoagent.desktopMetricsAvailable).toBe(true);

    // Terminal 1 sums root + child; Terminal 2 is unmeasured (null, not 0).
    expect(snap.terminals).toHaveLength(2);
    expect(snap.terminals[0]).toMatchObject({
      sessionId: "term-1",
      workspaceName: "haoAgent",
      memoryBytes: 100_000_000,
      cpuPercent: 14,
    });
    expect(snap.terminals[1]).toMatchObject({
      sessionId: "term-2",
      workspaceName: "haoAgent",
      memoryBytes: null,
      cpuPercent: null,
    });
    expect(snap.unmeasuredTerminalCount).toBe(1);

    // Agent 1 sums pid 800 + child 801; Agent 2 is unmeasured.
    expect(snap.agents).toHaveLength(2);
    expect(snap.agents[0]).toMatchObject({
      sessionId: "ch_1:bot_1",
      workspaceName: "haoAgent",
      memoryBytes: 250_000_000,
      cpuPercent: 20,
    });
    expect(snap.agents[1]).toMatchObject({
      sessionId: "ch_2:bot_2",
      memoryBytes: null,
      cpuPercent: null,
    });
    expect(snap.unmeasuredAgentCount).toBe(1);

    // Breakdown sums cleanly into the 5 categories
    expect(snap.breakdown).toEqual({
      haoagentBytes: 370_000_000,
      agentsBytes: 250_000_000,
      terminalsBytes: 100_000_000,
      browsersBytes: 90_000_000,
      trackedBytes: 810_000_000,
      otherBytes: 4_000_000_000 - 810_000_000,
    });
  });

  it("avoids double-counting shared renderer/browser PIDs, splits shared unmeasured browser PIDs, and ignores probe subprocesses during agent attribution", () => {
    const processes = new Map<number, ProcessResourceInfo>([
      [101, { pid: 101, name: "electron.exe", memoryBytes: 200_000_000 }],
      [300, { pid: 300, name: "electron.exe", memoryBytes: 100_000_000 }],
      // Probe subprocess under daemon with workspace path in args — must NOT be attributed as agent
      [
        510,
        {
          pid: 510,
          parentPid: 500,
          name: "git.exe",
          commandLine: "git.exe -C D:\\repo\\haoAgent worktree list --porcelain",
          memoryBytes: 15_000_000,
          cpuPercent: 4.0,
        },
      ],
      // Real codex process under daemon for runtimeType "codex-app"
      [
        520,
        {
          pid: 520,
          parentPid: 500,
          name: "codex.exe",
          commandLine: "codex.exe --cwd D:\\repo\\haoAgent",
          memoryBytes: 180_000_000,
          cpuPercent: 9.5,
        },
      ],
    ]);

    const snap = buildSystemMetricsSnapshot({
      raw: {
        totalMemoryBytes: 8_000_000_000,
        availableMemoryBytes: 4_000_000_000,
        availableMemorySource: "win32_os",
        cpuSample: { totalMs: 1000, idleMs: 500, coreCount: 4 },
        loadAverage1m: null,
        processes,
      },
      previousCpuSample: null,
      desktopMetrics: {
        mainPid: 100,
        mainMemoryBytes: 100_000_000,
        renderers: [{ pid: 101, memoryBytes: 200_000_000 }],
        browsers: [
          // Shares PID with app renderer 101 -> must stay null (not double-counted)
          { label: "shared-renderer", webContentsId: 1, pid: 101, memoryBytes: null },
          // Two unmeasured webviews sharing unclaimed PID 300 -> split 100MB / 2 = 50MB each
          { label: "preview-a", webContentsId: 2, pid: 300, memoryBytes: null },
          { label: "preview-b", webContentsId: 3, pid: 300, memoryBytes: null },
        ],
        terminals: [],
      },
      activeAgents: [
        {
          sessionId: "ch_1:bot_1",
          label: "xinxin",
          runtimeType: "codex-app",
          cwd: "D:\\repo\\haoAgent",
        },
      ],
      workspaces: [{ id: "project:main", path: "D:\\repo\\haoAgent", name: "haoAgent", kind: "project" }],
      daemonPid: 500,
      daemonMemoryBytes: 60_000_000,
      platform: "win32",
      sampledAt: "2027-01-02T00:00:02.000Z",
    });

    expect(snap.browsers[0].memoryBytes).toBeNull();
    expect(snap.browsers[1].memoryBytes).toBe(50_000_000);
    expect(snap.browsers[2].memoryBytes).toBe(50_000_000);
    expect(snap.breakdown.browsersBytes).toBe(100_000_000);
    expect(snap.agents[0]).toMatchObject({
      pid: 520,
      memoryBytes: 180_000_000,
      cpuPercent: 9.5,
    });
  });
});

describe("SystemMetricsCollector caching, delta CPU, and partial errors", () => {
  it("respects TTL cache, computes CPU delta on refresh, and surfaces sanitized partial errors", async () => {
    let nowMs = 1_000_000;
    let calls = 0;
    const collector = new SystemMetricsCollector({
      platform: "win32",
      cacheTtlMs: 2500,
      now: () => nowMs,
      daemonPid: 500,
      readDaemonMemoryBytes: () => 50_000_000,
      resolveDesktopMetrics: async () => ({
        renderers: [],
        browsers: [],
        terminals: [{ sessionId: "t1", pid: 700, status: "running" }],
      }),
      collectRawSample: async () => {
        calls += 1;
        if (calls === 1) {
          return {
            totalMemoryBytes: 8_000_000_000,
            availableMemoryBytes: 4_000_000_000,
            availableMemorySource: "win32_os",
            cpuSample: { totalMs: 10_000, idleMs: 8_000, coreCount: 4 },
            loadAverage1m: null,
            processes: new Map([[700, { pid: 700, name: "pwsh.exe", memoryBytes: 20_000_000, cpuTimeMs: 1000 }]]),
          };
        }
        return {
          totalMemoryBytes: 8_000_000_000,
          availableMemoryBytes: 3_500_000_000,
          availableMemorySource: "freemem",
          cpuSample: { totalMs: 14_000, idleMs: 10_000, coreCount: 4 },
          loadAverage1m: null,
          processes: new Map([[700, { pid: 700, name: "pwsh.exe", memoryBytes: 25_000_000, cpuTimeMs: 2600 }]]),
          error: "CIM timed out; fallback active",
          errorCode: "collection_failed",
        };
      },
    });

    const first = await collector.collect();
    expect(calls).toBe(1);
    expect(first.host.cpuPercent).toBeNull();
    expect(first.terminals[0].cpuPercent).toBeNull();

    // Cached within 2.5s TTL
    nowMs += 1000;
    const cached = await collector.collect();
    expect(calls).toBe(1);
    expect(cached).toBe(first);

    // After TTL expires, next sample computes both host CPU% and Windows per-process delta CPU%
    nowMs += 3000; // total elapsed = 4000ms, 4 cores => denom = 16000ms; deltaCpu = 1600ms => 10%
    const second = await collector.collect();
    expect(calls).toBe(2);
    expect(second.host.cpuPercent).toBe(50);
    expect(second.terminals[0].cpuPercent).toBe(10);
    expect(second.error).toBe("CIM timed out; fallback active");
    expect(second.errorCode).toBe("collection_failed");
  });

  it("recovers gracefully when collectRawSample throws", async () => {
    const collector = new SystemMetricsCollector({
      platform: "linux",
      collectRawSample: async () => {
        throw new Error("spawn ps ENOENT Bearer super_secret_tok");
      },
    });
    const snap = await collector.collect();
    expect(snap.errorCode).toBe("collection_failed");
    expect(snap.error).toContain("spawn ps ENOENT");
    expect(snap.error).not.toContain("super_secret_tok");
    expect(snap.haoagent.renderers).toEqual([]);
  });
});

describe("DesktopMetricsBridge", () => {
  it("immediately returns null in headless mode and resolves IPC responses when connected", async () => {
    const headless = new DesktopMetricsBridge({ isConnected: () => false });
    expect(await headless.request()).toBeNull();

    const sent: Array<{ type: "desktop_metrics_request"; requestId: string }> = [];
    const bridge = new DesktopMetricsBridge({
      isConnected: () => true,
      send: (msg) => sent.push(msg),
      timeoutMs: 2000,
    });
    const pending = bridge.request();
    expect(sent).toHaveLength(1);
    expect(bridge.receiveResponse({ type: "desktop_metrics_response", requestId: "wrong", ok: true })).toBe(false);
    expect(
      bridge.receiveResponse({
        type: "desktop_metrics_response",
        requestId: sent[0].requestId,
        ok: true,
        metrics: {
          mainMemoryBytes: 50_000_000,
          renderers: [{ pid: 12, memoryBytes: 80_000_000 }],
          browsers: [],
          terminals: [],
        },
      })
    ).toBe(true);
    const res = await pending;
    expect(res?.mainMemoryBytes).toBe(50_000_000);
    expect(res?.renderers).toHaveLength(1);

    const pendingLost = bridge.request();
    const pendingCoalesced = bridge.request();
    // Single-flight coalescing: only 1 additional IPC message sent for concurrent callers
    expect(sent).toHaveLength(2);
    bridge.lost();
    expect(await pendingLost).toBeNull();
    expect(await pendingCoalesced).toBeNull();
  });
});
