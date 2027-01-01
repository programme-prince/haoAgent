import { describe, expect, it, vi } from "vitest";
import {
  PortsScanner,
  attributePidToWorkspace,
  buildListeningPortsResponse,
  normalizePathForMatch,
  parseEndpoint,
  parseLinuxProcNetTcp,
  parseLinuxSs,
  parseLsofCwd,
  parseMacLsofSockets,
  parsePsArgsOutput,
  parsePsOutput,
  parseWindowsNetstat,
  parseWindowsProcessesJson,
  parseWindowsTasklistCsv,
  parseWindowsTcpConnectionsJson,
  pathHasPrefix,
  textContainsWorkspacePath,
  type ProcessInfo,
  type RawListeningSocket,
  type WorkspaceTarget,
} from "./ports-scanner.js";

describe("path normalization & workspace matching", () => {
  it("normalizes Windows extended-length prefixes, slashes, and casing", () => {
    expect(normalizePathForMatch("\\\\?\\D:\\Desktop\\Agent\\haoAgent\\", "win32")).toBe(
      "d:/desktop/agent/haoagent"
    );
    expect(normalizePathForMatch("\\\\?\\UNC\\server\\share\\repo\\", "win32")).toBe(
      "//server/share/repo"
    );
    expect(normalizePathForMatch("D://Desktop///haoAgent////", "win32")).toBe(
      "d:/desktop/haoagent"
    );
    expect(normalizePathForMatch("  \"C:\\proj\\\"  ", "win32")).toBe("c:/proj");
    expect(normalizePathForMatch("/Users/dev/haoAgent///", "darwin")).toBe("/Users/dev/haoAgent");
    expect(normalizePathForMatch("/", "linux")).toBe("/");
  });

  it("enforces path boundaries on prefix matching", () => {
    expect(pathHasPrefix("D:\\repo\\sub\\app", "D:\\repo", "win32")).toBe(true);
    expect(pathHasPrefix("D:\\repo", "D:\\repo", "win32")).toBe(true);
    expect(pathHasPrefix("D:\\repo-evil\\app", "D:\\repo", "win32")).toBe(false);
    expect(pathHasPrefix("/home/user/proj-other", "/home/user/proj", "linux")).toBe(false);
    expect(pathHasPrefix("/home/user/proj/packages/web", "/home/user/proj", "linux")).toBe(true);
  });

  it("matches workspace paths inside command lines with boundary safety", () => {
    const cmd = 'node.exe "D:\\Desktop\\haoAgent\\.haoagent\\worktrees\\wt-1\\index.js" --port 3000';
    expect(textContainsWorkspacePath(cmd, "D:\\Desktop\\haoAgent\\.haoagent\\worktrees\\wt-1", "win32")).toBe(true);
    expect(textContainsWorkspacePath(cmd, "D:\\Desktop\\haoAgent", "win32")).toBe(true);
    expect(textContainsWorkspacePath(cmd, "D:\\Desktop\\hao", "win32")).toBe(false);
    expect(textContainsWorkspacePath("node /srv/app-staging/server.js", "/srv/app", "linux")).toBe(false);
    expect(textContainsWorkspacePath("node /srv/app/server.js", "/srv/app", "linux")).toBe(true);
    // Never match bare filesystem roots.
    expect(textContainsWorkspacePath("C:\\Windows\\System32\\svchost.exe", "C:\\", "win32")).toBe(false);
    expect(textContainsWorkspacePath("/usr/sbin/sshd", "/", "linux")).toBe(false);
  });

  it("handles long slash runs in linear time (no ReDoS)", () => {
    const longPath = "D:/repo" + "/".repeat(50_000);
    const start = Date.now();
    expect(normalizePathForMatch(longPath, "win32")).toBe("d:/repo");
    expect(Date.now() - start).toBeLessThan(200);
  });

  it("prefers the longest matching workspace (worktree beats main repo) and traverses parent chains", () => {
    const workspaces: WorkspaceTarget[] = [
      { id: "project:main", path: "D:\\haoAgent", name: "haoAgent", kind: "project" },
      {
        id: "worktree:ports",
        path: "D:\\haoAgent\\.haoagent\\worktrees\\haohao-ports-panel",
        name: "haohao-ports-panel",
        kind: "worktree",
      },
    ];
    const processes = new Map<number, ProcessInfo>([
      [100, { pid: 100, name: "electron.exe", parentPid: 1, commandLine: "electron.exe D:\\haoAgent" }],
      [200, { pid: 200, name: "agy.exe", parentPid: 100, commandLine: "agy.exe --cwd D:\\haoAgent\\.haoagent\\worktrees\\haohao-ports-panel" }],
      [201, { pid: 201, name: "node.exe", parentPid: 200, commandLine: "node.exe server.js" }],
      [300, { pid: 300, name: "svchost.exe", parentPid: 1, executablePath: "C:\\Windows\\System32\\svchost.exe" }],
      // Cycle guard check
      [400, { pid: 400, name: "a.exe", parentPid: 401 }],
      [401, { pid: 401, name: "b.exe", parentPid: 400 }],
    ]);

    expect(attributePidToWorkspace(100, processes, workspaces, "win32")?.name).toBe("haoAgent");
    expect(attributePidToWorkspace(200, processes, workspaces, "win32")?.name).toBe("haohao-ports-panel");
    // Child with bare cmdline inherits parent's more specific worktree.
    expect(attributePidToWorkspace(201, processes, workspaces, "win32")?.name).toBe("haohao-ports-panel");
    expect(attributePidToWorkspace(300, processes, workspaces, "win32")).toBeUndefined();
    expect(attributePidToWorkspace(400, processes, workspaces, "win32")).toBeUndefined();
  });
});

describe("platform output parsers", () => {
  it("parses endpoints across IPv4, IPv6, and wildcard forms", () => {
    expect(parseEndpoint("127.0.0.1:18790")).toEqual({ address: "127.0.0.1", port: 18790, family: "ipv4" });
    expect(parseEndpoint("[::1]:5173")).toEqual({ address: "::1", port: 5173, family: "ipv6" });
    expect(parseEndpoint("[::]:135")).toEqual({ address: "::", port: 135, family: "ipv6" });
    expect(parseEndpoint("*:3000")).toEqual({ address: "0.0.0.0", port: 3000, family: "ipv4" });
    expect(parseEndpoint("invalid")).toBeNull();
    expect(parseEndpoint("127.0.0.1:0")).toBeNull();
  });

  it("parses Windows netstat -ano output including IPv6 and localized listen state", () => {
    const sample = [
      "Active Connections",
      "  Proto  Local Address          Foreign Address        State           PID",
      "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1768",
      "  TCP    127.0.0.1:18790        0.0.0.0:0              LISTENING       38800",
      "  TCP    127.0.0.1:50000        127.0.0.1:18790        ESTABLISHED     38800",
      "  TCP    [::]:135               [::]:0                 LISTENING       1768",
      "  TCP    [::1]:29197            [::]:0                 LISTEN_LOCALE   45508",
      "  UDP    0.0.0.0:5353           *:*                                    1234",
    ].join("\r\n");

    expect(parseWindowsNetstat(sample)).toEqual([
      { port: 135, pid: 1768, address: "0.0.0.0", family: "ipv4" },
      { port: 18790, pid: 38800, address: "127.0.0.1", family: "ipv4" },
      { port: 135, pid: 1768, address: "::", family: "ipv6" },
      { port: 29197, pid: 45508, address: "::1", family: "ipv6" },
    ]);
  });

  it("parses Windows PowerShell JSON outputs (array and single object)", () => {
    const singleConn = JSON.stringify({ LocalAddress: "::1", LocalPort: 4200, OwningProcess: 99 });
    expect(parseWindowsTcpConnectionsJson(singleConn)).toEqual([
      { port: 4200, pid: 99, address: "::1", family: "ipv6" },
    ]);

    const procJson = JSON.stringify([
      {
        ProcessId: 38800,
        Name: "electron.exe",
        ParentProcessId: 10,
        ExecutablePath: "D:\\haoAgent\\node_modules\\electron\\dist\\electron.exe",
        CommandLine: "electron.exe packages/daemon/dist/index.js",
      },
    ]);
    const procs = parseWindowsProcessesJson(procJson);
    expect(procs.get(38800)).toMatchObject({
      pid: 38800,
      name: "electron.exe",
      parentPid: 10,
    });
  });

  it("parses Windows tasklist CSV fallback", () => {
    const csv = '"System","4","Services","0","144 K"\r\n"node.exe","1234","Console","1","45,120 K"';
    const procs = parseWindowsTasklistCsv(csv);
    expect(procs.get(4)?.name).toBe("System");
    expect(procs.get(1234)?.name).toBe("node.exe");
  });

  it("parses macOS lsof sockets, cwd output, and ps output", () => {
    const lsofOut = [
      "COMMAND   PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME",
      "node    12345  dev   22u  IPv4  0x123      0t0  TCP 127.0.0.1:5173 (LISTEN)",
      "agy     67890  dev   15u  IPv6  0x456      0t0  TCP [::1]:29197 (LISTEN)",
    ].join("\n");
    expect(parseMacLsofSockets(lsofOut)).toEqual([
      { port: 5173, pid: 12345, address: "127.0.0.1", family: "ipv4", processName: "node" },
      { port: 29197, pid: 67890, address: "::1", family: "ipv6", processName: "agy" },
    ]);

    const cwdOut = "p12345\nfcwd\nn/Users/dev/haoAgent\np67890\nfcwd\nn/Users/dev/haoAgent/.haoagent/worktrees/wt-1\n";
    const cwdMap = parseLsofCwd(cwdOut);
    expect(cwdMap.get(12345)).toBe("/Users/dev/haoAgent");
    expect(cwdMap.get(67890)).toBe("/Users/dev/haoAgent/.haoagent/worktrees/wt-1");

    const psOut = "12345 100 /opt/homebrew/bin/node /opt/homebrew/bin/node server.js\n";
    const psMap = parsePsOutput(psOut);
    expect(psMap.get(12345)).toMatchObject({
      pid: 12345,
      parentPid: 100,
      name: "node",
    });

    // Space-containing macOS app/workspace paths stay intact with parsePsArgsOutput,
    // and lsof \x20 escapes are unescaped without being overwritten by a truncated comm.
    const lsofSpaced = [
      "COMMAND   PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME",
      "Google\\x20Chrome 54321 dev 22u IPv4 0x789 0t0 TCP 127.0.0.1:9222 (LISTEN)",
    ].join("\n");
    const spacedSockets = parseMacLsofSockets(lsofSpaced);
    expect(spacedSockets[0]?.processName).toBe("Google Chrome");

    const psArgsOut = [
      "54321 1 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=9222",
      "54322 1 /Users/dev/My Project/bin/server --port 4000",
    ].join("\n");
    const psArgsMap = parsePsArgsOutput(psArgsOut);
    expect(psArgsMap.get(54321)).toMatchObject({
      pid: 54321,
      parentPid: 1,
      name: "",
      commandLine: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=9222",
    });
    const macRes = buildListeningPortsResponse(
      [
        ...spacedSockets,
        { port: 4000, pid: 54322, address: "127.0.0.1", family: "ipv4", processName: "server" },
      ],
      psArgsMap,
      [{ id: "project:spaced", path: "/Users/dev/My Project", name: "My Project", kind: "project" }],
      { platform: "darwin", scannedAt: "2027-01-01T00:00:00.000Z" }
    );
    expect(macRes.ports.find((p) => p.port === 9222)?.processName).toBe("Google Chrome");
    expect(macRes.ports.find((p) => p.port === 4000)?.workspaceName).toBe("My Project");
  });

  it("parses Linux ss -ltnpH and /proc/net/tcp outputs", () => {
    const ssOut = [
      'LISTEN 0 511 127.0.0.1:18790 0.0.0.0:* users:(("node",pid=4321,fd=20))',
      'LISTEN 0 128 [::]:3000 [::]:* users:(("vite",pid=5432,fd=18),("vite",pid=5433,fd=18))',
      "LISTEN 0 128 0.0.0.0:22 0.0.0.0:*",
    ].join("\n");
    expect(parseLinuxSs(ssOut)).toEqual([
      { port: 18790, pid: 4321, address: "127.0.0.1", family: "ipv4", processName: "node" },
      { port: 3000, pid: 5432, address: "::", family: "ipv6", processName: "vite" },
      { port: 3000, pid: 5433, address: "::", family: "ipv6", processName: "vite" },
      { port: 22, pid: 0, address: "0.0.0.0", family: "ipv4" },
    ]);

    const procTcp = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:4966 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 98765 1",
      "   1: 0100007F:C350 0100007F:4966 01 00000000:00000000 00:00000000 00000000  1000        0 11111 1",
    ].join("\n");
    const inodeMap = new Map([["98765", 4321]]);
    expect(parseLinuxProcNetTcp(procTcp, "ipv4", inodeMap)).toEqual([
      { port: 0x4966, pid: 4321, address: "127.0.0.1", family: "ipv4" },
    ]);

    const procTcp6 = [
      "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode",
      "   0: 00000000000000000000000001000000:1435 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 55555 1",
    ].join("\n");
    expect(parseLinuxProcNetTcp(procTcp6, "ipv6", new Map([["55555", 999]]))).toEqual([
      { port: 0x1435, pid: 999, address: "::1", family: "ipv6" },
    ]);
  });
});

describe("buildListeningPortsResponse & PortsScanner", () => {
  it("deduplicates, preserves all external ports without truncation, and omits raw command lines", () => {
    const sockets: RawListeningSocket[] = [
      { port: 18790, pid: 10, address: "127.0.0.1", family: "ipv4" },
      { port: 18790, pid: 10, address: "127.0.0.1", family: "ipv4" },
      ...Array.from({ length: 65 }, (_, idx) => ({
        port: 10000 + idx,
        pid: 500 + idx,
        address: "0.0.0.0",
        family: "ipv4" as const,
      })),
    ];
    const processes = new Map<number, ProcessInfo>([
      [10, { pid: 10, name: "electron.exe", commandLine: "electron.exe D:\\haoAgent --secret=do-not-leak" }],
    ]);
    const res = buildListeningPortsResponse(
      sockets,
      processes,
      [{ id: "project:1", path: "D:\\haoAgent", name: "haoAgent", kind: "project" }],
      { platform: "win32", scannedAt: "2027-01-01T00:00:00.000Z" }
    );

    expect(res.counts).toEqual({ workspace: 1, external: 65 });
    expect(res.ports).toHaveLength(66);
    expect(res.ports[0]).toEqual({
      port: 18790,
      pid: 10,
      processName: "electron.exe",
      address: "127.0.0.1",
      family: "ipv4",
      workspaceId: "project:1",
      workspacePath: "D:\\haoAgent",
      workspaceName: "haoAgent",
      external: false,
    });
    expect(JSON.stringify(res)).not.toContain("do-not-leak");
  });

  it("caches within TTL, deduplicates concurrent scans, supports forceRefresh, and handles errors safely", async () => {
    let clock = 1000;
    let calls = 0;
    const scanner = new PortsScanner({
      platform: "win32",
      cacheTtlMs: 2500,
      now: () => clock,
      resolveWorkspaces: async () => [],
      collectRawSnapshot: async () => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 15));
        if (calls === 2) throw new Error("boom");
        return {
          sockets: [{ port: 3000 + calls, pid: 1, address: "127.0.0.1", family: "ipv4" }],
          processes: new Map([[1, { pid: 1, name: "node.exe" }]]),
        };
      },
    });

    const [a, b] = await Promise.all([scanner.scan(), scanner.scan()]);
    expect(calls).toBe(1);
    expect(a).toEqual(b);

    // Within TTL -> returns cached value.
    clock += 1000;
    const c = await scanner.scan();
    expect(calls).toBe(1);
    expect(c.ports[0].port).toBe(3001);

    // Force refresh triggers new scan; failure returns empty + error instead of throwing.
    const d = await scanner.scan(true);
    expect(calls).toBe(2);
    expect(d.ports).toEqual([]);
    expect(d.error).toContain("boom");
    expect(d.errorCode).toBe("enumeration_failed");

    // Advance past short error TTL -> recovers cleanly.
    clock += 3000;
    const e = await scanner.scan();
    expect(calls).toBe(3);
    expect(e.error).toBeUndefined();
    expect(e.ports[0].port).toBe(3003);
  });

  it("uses a short TTL when collectRawSnapshot returns a soft error", async () => {
    let clock = 1000;
    let calls = 0;
    const scanner = new PortsScanner({
      platform: "win32",
      cacheTtlMs: 60_000,
      now: () => clock,
      resolveWorkspaces: async () => [],
      collectRawSnapshot: async () => {
        calls += 1;
        if (calls === 1) {
          return {
            sockets: [],
            processes: new Map(),
            error: "transient soft failure",
            errorCode: "enumeration_failed",
          };
        }
        return {
          sockets: [{ port: 4100, pid: 1, address: "127.0.0.1", family: "ipv4" }],
          processes: new Map([[1, { pid: 1, name: "node.exe" }]]),
        };
      },
    });

    const first = await scanner.scan();
    expect(first.error).toBe("transient soft failure");
    expect(calls).toBe(1);

    // After 1.5s (well before 60s normal TTL), soft error cache expires and retries.
    clock += 1500;
    const second = await scanner.scan();
    expect(calls).toBe(2);
    expect(second.error).toBeUndefined();
    expect(second.ports[0].port).toBe(4100);
  });
});
