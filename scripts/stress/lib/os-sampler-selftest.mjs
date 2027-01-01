#!/usr/bin/env node
/**
 * Self-test for os-sampler descendant attribution (run: node scripts/stress/lib/os-sampler-selftest.mjs).
 *
 * Guards the regression where Windows stale ParentProcessId values (children of
 * dead parents whose PID got recycled to one of our spawned processes) were
 * misattributed as descendants and later killed as "leftover" processes
 * (observed in smoke: explorer.exe / NVIDIA Web Helper.exe / RayLink.exe).
 */

import assert from "node:assert";
import { descendantsOf, ProcessTracker } from "./os-sampler.mjs";

const T = 1_798_798_000_000; // arbitrary run start timestamp

const processes = [
  { pid: 100, ppid: 1, name: "node.exe", created: T, rssBytes: 1 },
  { pid: 200, ppid: 100, name: "claude.exe", created: T + 5_000, rssBytes: 2 },
  { pid: 300, ppid: 200, name: "kimi-cu.exe", created: T + 6_000, rssBytes: 3 },
  // Stale ppid: created long before its "parent" 200 — not a real child.
  { pid: 2052, ppid: 200, name: "explorer.exe", created: T - 86_400_000, rssBytes: 4 },
  { pid: 999, ppid: 100, name: "RayLink.exe", created: T - 3_600_000, rssBytes: 5 },
];

const kids = descendantsOf(processes, 100, { rootCreated: T - 200, toleranceMs: 1_000 });
assert.deepStrictEqual(kids.map((k) => k.pid).sort(), [200, 300], "only genuine descendants are attributed");

const tracker = new ProcessTracker(100, T - 200);
tracker.record(processes);
assert.deepStrictEqual([...tracker.known.keys()].sort(), [200, 300], "tracker records only genuine descendants");

const leftovers = tracker.aliveLeftovers([
  { pid: 2052, ppid: 200, name: "explorer.exe", created: T - 86_400_000 },
  { pid: 300, ppid: 200, name: "kimi-cu.exe", created: T + 6_000 },
  { pid: 200, ppid: 100, name: "claude.exe", created: T + 7_000 }, // PID reused with different creation time
]);
assert.deepStrictEqual(leftovers.map((p) => p.pid), [300], "only same-created tracked processes count as leftovers");

// A process created before the run can never be reported as leftover, even if tracked.
const oldTracker = new ProcessTracker(100, T);
oldTracker.known.set(42, T - 100_000);
const oldAlive = oldTracker.aliveLeftovers([{ pid: 42, ppid: 1, name: "explorer.exe", created: T - 100_000 }]);
assert.deepStrictEqual(oldAlive, [], "pre-run processes are never leftovers");

console.log("os-sampler selftest: OK (4 assertions groups passed)");
