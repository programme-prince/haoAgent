/**
 * OS-level process sampling for the stress harness.
 *
 * Cross-platform:
 *  - Windows: one PowerShell/CIM call per sample (Win32_Process + Get-Process).
 *  - POSIX: /proc/<pid> for the daemon (Linux) or `ps` fallback.
 *
 * "CLI children" are the descendant processes of OUR isolated daemon (the
 * real runtime CLI subprocesses — claude.exe / codex / opencode — plus their
 * helpers). They are attributed via the process tree, NOT by global name
 * matching, so unrelated CLI processes belonging to the user's own desktop
 * instance never count as ours. A ProcessTracker remembers every descendant
 * (pid + creation key) seen during the run so teardown can verify nothing was
 * orphaned after the daemon is killed.
 */

import { execFile } from "node:child_process";
import { spawnSync } from "node:child_process";
import os from "node:os";

const IS_WIN = process.platform === "win32";

function execFileSafe(cmd, args, timeoutMs = 15_000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      resolve({ err, stdout: typeof stdout === "string" ? stdout : "" });
    });
  });
}

/**
 * Lists processes + daemon resource usage in one OS call.
 * Returns { daemon: {rssBytes, cpuSeconds}, processes: [{pid, ppid, name, rssBytes, created, cmd}] }
 * or null when the probe fails (the caller records blanks and continues).
 */
export async function sampleSystem(daemonPid) {
  if (IS_WIN) {
    // One PowerShell invocation returns both the daemon stats (Get-Process CPU)
    // and the full process table with parent PIDs and creation dates.
    const pid = Number(daemonPid) || 0;
    const script = `
$ErrorActionPreference = 'SilentlyContinue'
$d = if (${pid} -gt 0) { Get-Process -Id ${pid} } else { $null }
$os = Get-CimInstance Win32_OperatingSystem
$procs = Get-CimInstance Win32_Process | ForEach-Object {
  [pscustomobject]@{
    pid = [int]$_.ProcessId
    ppid = [int]$_.ParentProcessId
    name = [string]$_.Name
    rss = [int64]$_.WorkingSetSize
    priv = [int64]$_.PageFileUsage * 1024
    created = if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }
    cmd = if ($_.CommandLine) { [string]$_.CommandLine } else { '' }
  }
}
[pscustomobject]@{
  daemonRss = if ($d) { [int64]$d.WorkingSet64 } else { $null }
  daemonPriv = if ($d) { [int64]$d.PrivateMemorySize64 } else { $null }
  daemonCpu = if ($d) { [double]$d.CPU } else { $null }
  totalMem = if ($os) { [int64]$os.TotalVisibleMemorySize * 1024 } else { $null }
  freeMem = if ($os) { [int64]$os.FreePhysicalMemory * 1024 } else { $null }
  processes = @($procs)
} | ConvertTo-Json -Compress -Depth 4
`;
    const { stdout } = await execFileSafe("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], 25_000);
    try {
      const obj = JSON.parse(stdout);
      const processes = (Array.isArray(obj.processes) ? obj.processes : obj.processes ? [obj.processes] : [])
        .filter((p) => p && Number.isFinite(p.pid))
        .map((p) => ({
          pid: p.pid,
          ppid: p.ppid,
          name: String(p.name || ""),
          rssBytes: Number.isFinite(p.rss) ? p.rss : null,
          privBytes: Number.isFinite(p.priv) ? p.priv : null,
          created: Number.isFinite(p.created) ? p.created : 0,
          cmd: String(p.cmd || ""),
        }));
      return {
        daemon: {
          rssBytes: Number.isFinite(obj.daemonRss) ? obj.daemonRss : null,
          privBytes: Number.isFinite(obj.daemonPriv) ? obj.daemonPriv : null,
          cpuSeconds: Number.isFinite(obj.daemonCpu) ? obj.daemonCpu : null,
        },
        system: {
          totalMemBytes: Number.isFinite(obj.totalMem) ? obj.totalMem : os.totalmem(),
          freeMemBytes: Number.isFinite(obj.freeMem) ? obj.freeMem : os.freemem(),
        },
        processes,
      };
    } catch {
      return null;
    }
  }

  // POSIX: ps gives the process table; /proc/<pid>/stat gives daemon CPU seconds.
  const { stdout } = await execFileSafe("ps", ["-eo", "pid=,ppid=,rss=,etimes=,args="], 20_000);
  if (!stdout) return null;
  const processes = [];
  for (const line of stdout.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    const cmd = m[5] || "";
    processes.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      name: (cmd.split(/\s+/)[0] || "").split("/").pop() || "",
      rssBytes: Number(m[3]) * 1024,
      privBytes: null,
      created: Date.now() - Number(m[4]) * 1000, // approximate start time from etimes
      cmd,
    });
  }
  let daemon = { rssBytes: null, privBytes: null, cpuSeconds: null };
  if (processes.some((p) => p.pid === Number(daemonPid))) {
    try {
      const fs = await import("node:fs");
      const stat = fs.readFileSync(`/proc/${daemonPid}/stat`, "utf8");
      const parts = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const utime = Number(parts[11] ?? 0);
      const stime = Number(parts[12] ?? 0);
      daemon = { rssBytes: null, privBytes: null, cpuSeconds: (utime + stime) / 100 };
    } catch {
      // macOS has no /proc; CPU stays null there.
    }
  }
  return {
    daemon,
    system: {
      totalMemBytes: os.totalmem(),
      freeMemBytes: os.freemem(),
    },
    processes,
  };
}

/**
 * BFS descendants of rootPid in a process snapshot (root itself excluded).
 *
 * Windows keeps a child's ParentProcessId pointing at its parent even after the
 * parent exits, and PIDs get recycled. So a process whose real parent died long
 * ago can appear as a "child" of a new process that happened to receive the
 * same PID. Guard: a genuine child can never be older than its parent — skip
 * any child whose creation time is earlier than its parent's (with a small
 * tolerance for POSIX where creation time is derived from `ps etimes`).
 */
export function descendantsOf(processes, rootPid, { rootCreated = 0, toleranceMs = IS_WIN ? 1000 : 3000 } = {}) {
  const childrenByPpid = new Map();
  for (const p of processes) {
    if (!Number.isFinite(p.ppid)) continue;
    const list = childrenByPpid.get(p.ppid) ?? [];
    list.push(p);
    childrenByPpid.set(p.ppid, list);
  }
  const seen = new Set();
  const out = [];
  const queue = [{ pid: Number(rootPid), created: Number.isFinite(rootCreated) ? rootCreated : 0 }];
  while (queue.length) {
    const current = queue.shift();
    for (const child of childrenByPpid.get(current.pid) ?? []) {
      if (seen.has(child.pid)) continue;
      // Stale ParentProcessId from a recycled PID: child existed before its "parent".
      if (current.created && child.created && child.created + toleranceMs < current.created) continue;
      seen.add(child.pid);
      out.push(child);
      queue.push({ pid: child.pid, created: child.created || 0 });
    }
  }
  return out;
}

const RUNTIME_NAME_RE = /^(?:agy|claude|codex|opencode|pi|dsh)(?:\.exe|\.cmd|\.ps1)?$/i;
const MCP_NAME_RE = /^(?:kimi-cu|external-agent-mcp|agy-fast)(?:\.exe|\.cmd|\.ps1)?$/i;
const MCP_CMD_RE = /(?:agy-fast[\\/](?:dist[\\/])?mcp-server|external-agent-mcp|kimi-cu|mcp-server\.m?js|--mcp\b)/i;

/** Classifies a descendant process as "runtime", "mcp", or "helper" without storing prompts. */
export function classifyDescendant(proc) {
  const name = String(proc?.name || "").toLowerCase();
  const cmd = String(proc?.cmd || "");
  // Check runtime binary name FIRST because CLI `-p` prompts often mention MCP tool names.
  if (RUNTIME_NAME_RE.test(name)) return "runtime";
  if (MCP_NAME_RE.test(name) || MCP_CMD_RE.test(cmd)) return "mcp";
  return "helper";
}

function accumulateBucket(list) {
  let rss = 0;
  let rssKnown = 0;
  let priv = 0;
  let privKnown = 0;
  for (const k of list) {
    if (Number.isFinite(k.rssBytes)) {
      rss += k.rssBytes;
      rssKnown += 1;
    }
    if (Number.isFinite(k.privBytes)) {
      priv += k.privBytes;
      privKnown += 1;
    }
  }
  return {
    count: list.length,
    rssBytes: rssKnown ? rss : null,
    privBytes: privKnown ? priv : null,
  };
}

/** Summarizes the CLI children (descendant processes) in one snapshot, broken down by role. */
export function summarizeChildren(processes, rootPid, rootCreated = 0) {
  // conhost.exe is Windows console-host plumbing, not a CLI/runtime helper.
  const kids = descendantsOf(processes, rootPid, { rootCreated }).filter((k) => k.name.toLowerCase() !== "conhost.exe");
  const runtimeKids = [];
  const mcpKids = [];
  const helperKids = [];
  const sanitized = [];
  for (const k of kids) {
    const category = classifyDescendant(k);
    if (category === "runtime") runtimeKids.push(k);
    else if (category === "mcp") mcpKids.push(k);
    else helperKids.push(k);
    sanitized.push({
      pid: k.pid,
      ppid: k.ppid,
      name: k.name,
      rssBytes: k.rssBytes,
      privBytes: k.privBytes ?? null,
      category,
    });
  }
  const total = accumulateBucket(kids);
  return {
    ...total,
    runtime: accumulateBucket(runtimeKids),
    mcp: accumulateBucket(mcpKids),
    helper: accumulateBucket(helperKids),
    processes: sanitized,
  };
}

/**
 * Read-only summary of an existing Electron desktop root process tree (optional monitoring).
 * Never mutates or kills any process.
 */
export function summarizeElectronTree(processes, rootPid) {
  const pid = Number(rootPid);
  if (!Number.isFinite(pid) || pid <= 0 || !Array.isArray(processes)) return null;
  const root = processes.find((p) => p.pid === pid);
  if (!root) return null;
  const kids = descendantsOf(processes, pid, { rootCreated: root.created || 0 }).filter(
    (p) => p.name.toLowerCase() === "electron.exe" || p.name.toLowerCase().includes("electron")
  );
  const all = [root, ...kids];
  let main = 0;
  let renderer = 0;
  let gpu = 0;
  let daemon = 0;
  let other = 0;
  for (const p of all) {
    const cmd = String(p.cmd || "");
    const priv = Number.isFinite(p.privBytes) ? p.privBytes : Number.isFinite(p.rssBytes) ? p.rssBytes : 0;
    if (/--type=renderer/i.test(cmd)) renderer += priv;
    else if (/--type=gpu-process/i.test(cmd)) gpu += priv;
    else if (/daemon[\\/]dist[\\/]index\.js/i.test(cmd)) daemon += priv;
    else if (p.pid === pid) main += priv;
    else other += priv;
  }
  return {
    ...accumulateBucket(all),
    breakdownPrivBytes: { main, renderer, gpu, daemon, other },
  };
}

/**
 * Ordinary least squares linear slope for [{tMs, yBytes}] -> { slopeMbPerMin, r2 }.
 */
export function computeLinearSlopeMbPerMin(points) {
  const valid = (points || []).filter(
    (pt) => pt && Number.isFinite(pt.tMs) && Number.isFinite(pt.yBytes)
  );
  if (valid.length < 2) return { slopeMbPerMin: null, r2: null, samples: valid.length };
  const t0 = valid[0].tMs;
  const xs = valid.map((p) => (p.tMs - t0) / 60_000);
  const ys = valid.map((p) => p.yBytes / (1024 * 1024));
  const n = xs.length;
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  if (sxx === 0) return { slopeMbPerMin: null, r2: null, samples: n };
  const slope = sxy / sxx;
  const r2 = syy === 0 ? 1 : (sxy * sxy) / (sxx * syy);
  return {
    slopeMbPerMin: Number(slope.toFixed(3)),
    r2: Number(r2.toFixed(3)),
    samples: n,
  };
}

/**
 * Remembers every process ever seen as a descendant of our daemon
 * (keyed by pid+creation key) so teardown can detect orphans precisely.
 * `rootCreatedAt` is the harness timestamp taken right before spawning the
 * daemon; only processes created at/after it can belong to this run.
 */
export class ProcessTracker {
  constructor(rootPid, rootCreatedAt = 0) {
    this.rootPid = Number(rootPid) || 0;
    this.rootCreated = Number(rootCreatedAt) || 0;
    this.known = new Map(); // pid -> created timestamp
    this.toleranceMs = IS_WIN ? 1000 : 3000;
  }
  record(processes) {
    if (!this.rootPid || !processes) return;
    for (const k of descendantsOf(processes, this.rootPid, {
      rootCreated: this.rootCreated,
      toleranceMs: this.toleranceMs,
    })) {
      // Keep the earliest recorded creation key for a PID (a PID could be reused later).
      if (!this.known.has(k.pid)) this.known.set(k.pid, k.created);
    }
  }
  /**
   * Returns tracked processes that are still alive with the same creation key.
   * Double guard: the process must have been created during this run
   * (created >= rootCreated - tolerance), so pre-existing system/user
   * processes can never be reported or killed as leftovers.
   */
  aliveLeftovers(processes) {
    const alive = [];
    for (const p of processes) {
      if (!this.known.has(p.pid)) continue;
      if (p.pid === this.rootPid) continue;
      if (this.known.get(p.pid) !== p.created) continue;
      if (this.rootCreated && p.created && p.created + this.toleranceMs < this.rootCreated) continue;
      alive.push(p);
    }
    return alive;
  }
}

/** Best-effort kill of a process (and its tree on Windows). Returns true if a signal was delivered. */
export function killProcessTree(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    if (IS_WIN) {
      const res = spawnSync("taskkill", ["/PID", String(n), "/T", "/F"], { windowsHide: true, timeout: 15_000 });
      return res.status === 0 || res.status === 128; // 128 = already gone
    }
    process.kill(n, "SIGKILL");
    return true;
  } catch {
    return false;
  }
}
