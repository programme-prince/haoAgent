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
import {
  descendantsOf,
  ProcessTracker,
  classifyDescendant,
  summarizeChildren,
  summarizeElectronTree,
  computeLinearSlopeMbPerMin,
} from "./os-sampler.mjs";
import {
  classifyTurnError,
  computeErrorBackoffMs,
  CircuitBreaker,
} from "./stress-utils.mjs";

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

// 5. Process classification (runtime vs mcp vs helper) and sanitized output
const procSnap = [
  { pid: 100, ppid: 1, name: "node.exe", rssBytes: 100 * 1024 * 1024, privBytes: 120 * 1024 * 1024, created: 1000, cmd: "daemon/dist/index.js" },
  { pid: 101, ppid: 100, name: "agy.exe", rssBytes: 150 * 1024 * 1024, privBytes: 200 * 1024 * 1024, created: 2000, cmd: "agy.exe -p 'use agy-fast mcp-server and kimi-cu'" },
  { pid: 102, ppid: 101, name: "node.exe", rssBytes: 40 * 1024 * 1024, privBytes: 60 * 1024 * 1024, created: 3000, cmd: "node agy-fast/dist/mcp-server.mjs" },
  { pid: 103, ppid: 101, name: "conhost.exe", rssBytes: 5 * 1024 * 1024, privBytes: 5 * 1024 * 1024, created: 3001, cmd: "conhost.exe" },
];
assert.strictEqual(classifyDescendant(procSnap[1]), "runtime");
assert.strictEqual(classifyDescendant(procSnap[2]), "mcp");
const summaryKids = summarizeChildren(procSnap, 100, 1000);
assert.strictEqual(summaryKids.count, 2);
assert.strictEqual(summaryKids.runtime.count, 1);
assert.strictEqual(summaryKids.mcp.count, 1);
assert.strictEqual(summaryKids.privBytes, 260 * 1024 * 1024);
assert.strictEqual("cmd" in summaryKids.processes[0], false, "sanitized output must not retain raw cmd/prompt");

// 6. Electron read-only tree breakdown
const elSnap = [
  { pid: 200, ppid: 1, name: "electron.exe", rssBytes: 70e6, privBytes: 140e6, created: 1000, cmd: "electron.exe ." },
  { pid: 201, ppid: 200, name: "electron.exe", rssBytes: 700e6, privBytes: 850e6, created: 2000, cmd: "electron.exe --type=renderer" },
  { pid: 202, ppid: 200, name: "electron.exe", rssBytes: 80e6, privBytes: 250e6, created: 2000, cmd: "electron.exe --type=gpu-process" },
];
const el = summarizeElectronTree(elSnap, 200);
assert.strictEqual(el.count, 3);
assert.strictEqual(el.breakdownPrivBytes.renderer, 850e6);
assert.strictEqual(el.breakdownPrivBytes.gpu, 250e6);

// 7. Linear regression slope (MB/min)
const slope = computeLinearSlopeMbPerMin([
  { tMs: 0, yBytes: 100 * 1024 * 1024 },
  { tMs: 60_000, yBytes: 110 * 1024 * 1024 },
  { tMs: 120_000, yBytes: 120 * 1024 * 1024 },
]);
assert.strictEqual(slope.slopeMbPerMin, 10);
assert.strictEqual(slope.r2, 1);

// 8. Error classification, backoff, and circuit breaker
assert.strictEqual(classifyTurnError("account is held signed out until it is signed in again"), "auth");
assert.strictEqual(classifyTurnError("quota exceeded for today"), "quota");
assert.strictEqual(classifyTurnError("insufficient account balance to continue"), "quota");
assert.strictEqual(classifyTurnError("free tier daily limit reached"), "quota");
assert.strictEqual(classifyTurnError("HTTP 429 rate limit reached"), "rate-limit");
assert.strictEqual(classifyTurnError("fetch failed: ECONNRESET"), "network");
assert.strictEqual(classifyTurnError("syntax error in tool output"), "other");

// ReDoS regression guard: adversarial long input must stay linear.
const redosStart = Date.now();
assert.strictEqual(classifyTurnError("insufficient " + "x".repeat(50_000)), "other");
assert.strictEqual(classifyTurnError("free tier ".repeat(5_000)), "other");
assert.ok(Date.now() - redosStart < 250, "classifyTurnError must run in linear time on adversarial inputs");

const b1 = computeErrorBackoffMs(1, { baseMs: 2000, maxMs: 60_000, category: "other", jitter: false });
const b3 = computeErrorBackoffMs(3, { baseMs: 2000, maxMs: 60_000, category: "other", jitter: false });
const bQuota = computeErrorBackoffMs(1, { baseMs: 2000, maxMs: 60_000, quotaCooldownMs: 30_000, category: "quota", jitter: false });
assert.strictEqual(b1, 2000);
assert.strictEqual(b3, 8000);
assert.strictEqual(bQuota, 30_000);

const cb = new CircuitBreaker({ maxProfileConsecutive: 3, maxAuthConsecutive: 2, maxGlobalConsecutive: 4 });
assert.strictEqual(cb.recordFailure("p1", "auth").profileTripped, false);
assert.strictEqual(cb.recordFailure("p1", "auth").profileTripped, true);
assert.strictEqual(cb.isProfileTripped("p1"), true);
assert.strictEqual(cb.recordFailure("p2", "quota").globalTripped, false);
assert.strictEqual(cb.recordFailure("p2", "quota").globalTripped, true);

console.log("os-sampler & stress-utils selftest: OK (8 assertions groups passed)");
