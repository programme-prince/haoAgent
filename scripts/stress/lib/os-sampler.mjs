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
$procs = Get-CimInstance Win32_Process | ForEach-Object {
  [pscustomobject]@{
    pid = [int]$_.ProcessId
    ppid = [int]$_.ParentProcessId
    name = [string]$_.Name
    rss = [int64]$_.WorkingSetSize
    created = if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }
    cmd = if ($_.CommandLine) { [string]$_.CommandLine } else { '' }
  }
}
[pscustomobject]@{
  daemonRss = if ($d) { [int64]$d.WorkingSet64 } else { $null }
  daemonCpu = if ($d) { [double]$d.CPU } else { $null }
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
          created: Number.isFinite(p.created) ? p.created : 0,
          cmd: String(p.cmd || ""),
        }));
      return {
        daemon: {
          rssBytes: Number.isFinite(obj.daemonRss) ? obj.daemonRss : null,
          cpuSeconds: Number.isFinite(obj.daemonCpu) ? obj.daemonCpu : null,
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
      created: Date.now() - Number(m[4]) * 1000, // approximate start time from etimes
      cmd,
    });
  }
  let daemon = { rssBytes: null, cpuSeconds: null };
  if (processes.some((p) => p.pid === Number(daemonPid))) {
    try {
      const fs = await import("node:fs");
      const stat = fs.readFileSync(`/proc/${daemonPid}/stat`, "utf8");
      const parts = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const utime = Number(parts[11] ?? 0);
      const stime = Number(parts[12] ?? 0);
      daemon = { rssBytes: null, cpuSeconds: (utime + stime) / 100 };
    } catch {
      // macOS has no /proc; CPU stays null there.
    }
  }
  return { daemon, processes };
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

/** Summarizes the CLI children (descendant processes) in one snapshot. */
export function summarizeChildren(processes, rootPid, rootCreated = 0) {
  // conhost.exe is Windows console-host plumbing, not a CLI/runtime helper.
  const kids = descendantsOf(processes, rootPid, { rootCreated }).filter((k) => k.name.toLowerCase() !== "conhost.exe");
  let rss = 0;
  let rssKnown = 0;
  for (const k of kids) {
    if (Number.isFinite(k.rssBytes)) {
      rss += k.rssBytes;
      rssKnown += 1;
    }
  }
  return {
    count: kids.length,
    rssBytes: rssKnown ? rss : null,
    processes: kids,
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
