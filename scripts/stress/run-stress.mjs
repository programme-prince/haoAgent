#!/usr/bin/env node
/**
 * haoAgent multi-Agent multi-runtime real-CLI stress harness.
 *
 * Spawns an ISOLATED daemon (HAOAGENT_DATA_DIR → temp dir, never the user's
 * real ~/.haoagent), creates N stress bots rotating across runtime profiles
 * (claude-sdk / codex-app / opencode by default, workbuddy free-group models),
 * then drives real turns through the public HTTP API in concurrency tiers while
 * sampling /api/v1/metrics and OS-level process stats. Produces a Markdown +
 * JSON report at the end and cleans up its own daemon, CLI children and data
 * dir. No real secrets are embedded.
 *
 * Modes:
 *   node scripts/stress/run-stress.mjs --smoke
 *       3 bots (one per runtime: claude-sdk / codex-app / opencode) × 1 turn.
 *       Narrow with --runtime claude-sdk for a single-runtime smoke.
 *   node scripts/stress/run-stress.mjs --dry-run
 *       print the plan and exit without starting anything
 *   node scripts/stress/run-stress.mjs --tiers 10,30,60 --tier-seconds 1500
 *   node scripts/stress/run-stress.mjs --daemon-url http://127.0.0.1:PORT
 *
 * Safety: Ctrl+C, SIGTERM or the global watchdog tear everything down
 * (cancel turns, kill ONLY the daemon this script spawned and its descendant
 * CLI processes, delete only its temp data dir).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { seedWorkspace, TASK_POOL, SHORT_TASK_POOL } from "./lib/task-pool.mjs";
import {
  sampleSystem,
  summarizeChildren,
  summarizeElectronTree,
  computeLinearSlopeMbPerMin,
  ProcessTracker,
  killProcessTree,
} from "./lib/os-sampler.mjs";
import {
  classifyTurnError,
  computeErrorBackoffMs,
  CircuitBreaker,
} from "./lib/stress-utils.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..", "..");
const DAEMON_ENTRY = path.join(REPO_ROOT, "packages", "daemon", "dist", "index.js");
const IS_WIN = process.platform === "win32";

// ─── Runtime profiles (default: three-engine mix, workbuddy free group) ─────

/**
 * Interleaved so bot index % length starts with one bot per runtime
 * (smoke uses the first profile of each runtime).
 */
const DEFAULT_PROFILES = [
  { runtime: "claude-sdk", model: "group/wb-deepseek-v4.1-flash[1m]", effort: "medium" },
  { runtime: "codex-app", model: "group/wb-deepseek-v4.1-flash", effort: "high" },
  { runtime: "opencode", model: "opencode/deepseek-v4.1-flash-free", effort: "high" },
  { runtime: "claude-sdk", model: "group/wb-glm-5.3-flash[1m]", effort: "medium" },
  { runtime: "codex-app", model: "group/wb-glm-5.3-flash", effort: "high" },
  { runtime: "claude-sdk", model: "group/wb-hy4.1-flash-free", effort: "medium" },
  { runtime: "codex-app", model: "group/wb-hy4.1-flash-free", effort: "high" },
  { runtime: "antigravity", model: "gemini-helium", effort: "low" },
  { runtime: "antigravity", model: "gemini-4-hydrogen", effort: "low" },
];

function profileKey(p) {
  return `${p.runtime}|${p.model}|${p.effort ?? ""}`;
}

function parseProfileSpec(spec) {
  // "runtime|model|effort"
  const parts = String(spec).split("|").map((s) => s.trim());
  if (parts.length < 2 || !parts[0] || !parts[1]) throw new Error(`Invalid profile spec: ${spec}`);
  return { runtime: parts[0], model: parts[1], effort: parts[2] || undefined };
}

function loadProfiles(args) {
  let profiles;
  if (args.profilesRaw) {
    // Inline "rt|model|effort;rt|model|effort" or path to a JSON file.
    let raw = args.profilesRaw;
    if (fs.existsSync(raw)) {
      const parsed = JSON.parse(fs.readFileSync(raw, "utf8"));
      profiles = (Array.isArray(parsed) ? parsed : parsed.profiles).map((p) =>
        typeof p === "string" ? parseProfileSpec(p) : { runtime: p.runtime, model: p.model, effort: p.effort }
      );
    } else {
      profiles = raw.split(";").map((s) => parseProfileSpec(s));
    }
  } else if (args.models.length) {
    // Back-compat: --models m1,m2 rotates models under a single runtime (--runtime[0] or claude-sdk).
    const runtime = args.runtimes[0] || "claude-sdk";
    profiles = args.models.map((m) => ({ runtime, model: m, effort: args.effort || "medium" }));
  } else {
    profiles = DEFAULT_PROFILES.map((p) => ({ ...p }));
    if (args.runtimes.length) {
      const allowed = new Set(args.runtimes);
      profiles = profiles.filter((p) => allowed.has(p.runtime));
      if (!profiles.length) throw new Error(`No default profiles for runtime(s): ${args.runtimes.join(",")}`);
    }
    if (args.effort) profiles.forEach((p) => { p.effort = args.effort; });
  }
  for (const p of profiles) {
    if (!p.runtime || !p.model) throw new Error(`Profile missing runtime/model: ${JSON.stringify(p)}`);
    if (!p.effort) p.effort = args.effort || "medium";
  }
  return profiles;
}

// ─── CLI args ────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = {
    smoke: false,
    dryRun: false,
    tiers: [1, 4, 8, 12],
    tierSeconds: 1500, // 25 min per tier
    roundsPerBot: 0, // 0 = unlimited within tierSeconds (smoke forces 1)
    shortPrompts: false,
    bots: 0, // 0 = max(tiers) (ladder) or one per smoke profile
    runtimes: [],
    models: [],
    profilesRaw: null,
    effort: null,
    approvalPolicy: "full-auto",
    sampleIntervalSec: 5,
    pollIntervalMs: 1500,
    tierCooldownSec: 5,
    errorBackoffBaseMs: 2_000,
    errorBackoffMaxMs: 60_000,
    quotaCooldownMs: 60_000,
    maxConsecutiveErrors: 5,
    maxAuthErrors: 2,
    maxGlobalConsecutiveErrors: 12,
    minFreeRamMb: 1_024, // host safety fuse
    watchElectronPid: 0, // optional read-only monitoring of existing desktop tree
    daemonUrl: null,
    keepData: false,
    outDir: null,
    turnTimeoutSec: 600, // per-turn watchdog
    watchdogSec: 0, // global watchdog; 0 = auto
    maxRssMb: undefined,
    maxErrorRate: undefined,
    maxRejected: undefined,
    maxSlotTimeouts: undefined,
    maxResync: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`Missing value for ${a}`);
      return v;
    };
    if (a === "--smoke") args.smoke = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--tiers") args.tiers = next().split(",").map(Number).filter((n) => n > 0);
    else if (a === "--tier-seconds") args.tierSeconds = Number(next());
    else if (a === "--rounds-per-bot") args.roundsPerBot = Number(next());
    else if (a === "--short-prompts") args.shortPrompts = true;
    else if (a === "--bots") args.bots = Number(next());
    else if (a === "--runtime" || a === "--runtimes") args.runtimes = next().split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--models") args.models = next().split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--profiles") args.profilesRaw = next();
    else if (a === "--effort") args.effort = next();
    else if (a === "--approval") args.approvalPolicy = next();
    else if (a === "--sample-interval") args.sampleIntervalSec = Number(next());
    else if (a === "--poll-interval") args.pollIntervalMs = Number(next());
    else if (a === "--tier-cooldown") args.tierCooldownSec = Number(next());
    else if (a === "--error-backoff-base-ms") args.errorBackoffBaseMs = Number(next());
    else if (a === "--error-backoff-max-ms") args.errorBackoffMaxMs = Number(next());
    else if (a === "--quota-cooldown-ms") args.quotaCooldownMs = Number(next());
    else if (a === "--max-consecutive-errors") args.maxConsecutiveErrors = Number(next());
    else if (a === "--max-auth-errors") args.maxAuthErrors = Number(next());
    else if (a === "--max-global-errors") args.maxGlobalConsecutiveErrors = Number(next());
    else if (a === "--min-free-ram-mb") args.minFreeRamMb = Number(next());
    else if (a === "--watch-electron-pid") args.watchElectronPid = Number(next());
    else if (a === "--daemon-url") args.daemonUrl = next();
    else if (a === "--keep-data") args.keepData = true;
    else if (a === "--out-dir") args.outDir = next();
    else if (a === "--turn-timeout") args.turnTimeoutSec = Number(next());
    else if (a === "--watchdog-seconds") args.watchdogSec = Number(next());
    else if (a === "--max-rss-mb") args.maxRssMb = Number(next());
    else if (a === "--max-error-rate") args.maxErrorRate = Number(next());
    else if (a === "--max-rejected") args.maxRejected = Number(next());
    else if (a === "--max-slot-timeouts") args.maxSlotTimeouts = Number(next());
    else if (a === "--max-resync") args.maxResync = Number(next());
    else if (a === "--help" || a === "-h") args.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!args.tiers.length) throw new Error("--tiers needs at least one positive number");
  args.profiles = loadProfiles(args);
  if (args.smoke) {
    if (args.bots && args.bots > 0) {
      // Respect explicit --bots but still one turn per bot.
    } else {
      // One bot per distinct runtime, using the first profile of each runtime.
      const seen = new Set();
      const picked = [];
      for (const p of args.profiles) {
        if (seen.has(p.runtime)) continue;
        seen.add(p.runtime);
        picked.push(p);
      }
      args.profiles = picked;
      args.bots = picked.length;
    }
    args.tiers = [args.bots];
    args.tierSeconds = 0; // 0 = exactly one turn per bot, no wall-clock cap
    if (!args.watchdogSec) args.watchdogSec = 480;
    if (args.turnTimeoutSec === 600) args.turnTimeoutSec = 300;
  } else {
    if (!args.bots) args.bots = Math.max(...args.tiers);
    if (!args.watchdogSec) args.watchdogSec = Math.max(60, args.tierSeconds * args.tiers.length + 900);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`Usage: node scripts/stress/run-stress.mjs [options]
  --smoke              1 bot per runtime × 1 turn (default: claude-sdk + codex-app + opencode)
  --dry-run            print the plan and exit without starting anything
  --tiers 1,4,8,12     concurrency ladder (default 1,4,8,12)
  --tier-seconds N     duration of each tier (default 1500 = 25 min)
  --rounds-per-bot N   max rounds per bot per tier (default 0 = unlimited)
  --short-prompts      use concise low-token prompts to save quota
  --bots N             total stress bots (default = max tier; smoke = one per runtime)
  --runtime r1,r2      filter default profiles by runtime (claude-sdk, codex-app, opencode, antigravity)
  --models m1,m2       custom model rotation under one runtime (default claude-sdk)
  --profiles SPEC      custom profiles: "rt|model|effort;rt|model|effort" or a JSON file
  --effort E           override reasoning effort for profiles
  --approval P         bot + session approval policy (default full-auto; sandboxed workspace only)
  --sample-interval N  metrics sampling interval seconds (default 5)
  --poll-interval MS   per-turn message poll interval ms (default 1500)
  --tier-cooldown N    cool-down seconds between tiers (default 5)
  --error-backoff-base-ms MS  initial error backoff (default 2000)
  --error-backoff-max-ms MS   max error backoff (default 60000)
  --quota-cooldown-ms MS      minimum backoff on quota/429 errors (default 60000)
  --max-consecutive-errors N  per-profile circuit breaker (default 5)
  --max-auth-errors N         per-profile auth error breaker (default 2)
  --max-global-errors N       global consecutive error breaker (default 12)
  --min-free-ram-mb N         host free RAM safety fuse (default 1024; 0 disables)
  --watch-electron-pid PID    optional read-only monitoring of an existing Electron tree
  --turn-timeout N     per-turn watchdog seconds (default 600; smoke 300)
  --watchdog-seconds N global run watchdog seconds (default: smoke 480; ladder auto)
  --max-rss-mb N       daemon RSS peak threshold in MB (default 2048)
  --max-error-rate F   turn failure rate threshold 0..1 excluding guard rejections (default 0.1)
  --max-rejected N     hard cap on per-bot turn-limiter rejections (default: report only)
  --max-slot-timeouts N hard cap on turn-queue slot timeouts (default: report only)
  --max-resync N       WS resync threshold (default 50)
  --daemon-url URL     attach to an already-running daemon instead of spawning one
  --keep-data          keep the isolated temp data dir after the run
  --out-dir DIR        report output dir (default scripts/stress/out)`);
  process.exit(0);
}

// ─── Tiny HTTP client (loopback only, no secrets) ────────────────────────────

function stripTrailingSlashes(raw) {
  let out = String(raw || "");
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

class Api {
  constructor(baseUrl) {
    this.baseUrl = stripTrailingSlashes(baseUrl);
  }
  async #req(method, pathname, body, timeoutMs = 30_000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(this.baseUrl + pathname, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
      return { status: res.status, ok: res.ok, json, text };
    } finally {
      clearTimeout(timer);
    }
  }
  health() { return this.#req("GET", "/api/v1/health", undefined, 5_000); }
  metrics() { return this.#req("GET", "/api/v1/metrics", undefined, 5_000); }
  createBot(input) { return this.#req("POST", "/api/v1/bots", input); }
  deleteBot(id) { return this.#req("DELETE", `/api/v1/bots/${encodeURIComponent(id)}`); }
  sendMessage(channelId, input) {
    return this.#req("POST", `/api/v1/channels/${encodeURIComponent(channelId)}/messages`, input, 60_000);
  }
  cancelChannel(channelId) {
    return this.#req("POST", `/api/v1/channels/${encodeURIComponent(channelId)}/cancel`, {});
  }
  messages(channelId, limit = 30) {
    return this.#req("GET", `/api/v1/channels/${encodeURIComponent(channelId)}/messages?limit=${limit}`);
  }
  patchSession(channelId, patch) {
    return this.#req("PATCH", `/api/v1/channels/${encodeURIComponent(channelId)}/session`, patch);
  }
}

// ─── State shared by teardown paths ──────────────────────────────────────────

let dataDir = null;
let daemonChild = null;
let daemonPid = null;
let port = null;
let api = null;
let daemonLogPath = null;
let tracker = null;
const spawnedBotIds = [];
let aborting = false;
let abortReason = "";
let cleaning = false;
let hardExitTimer = null;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function sleepInterruptible(ms, shouldStop) {
  const deadline = Date.now() + Math.max(0, ms);
  while (Date.now() < deadline) {
    if (shouldStop()) return;
    await sleep(Math.min(250, Math.max(10, deadline - Date.now())));
  }
}

// ─── Isolated daemon lifecycle ───────────────────────────────────────────────

async function waitHealthy(targetApi, { deadlineMs = 120_000 } = {}) {
  const started = Date.now();
  let lastErr = null;
  while (Date.now() - started < deadlineMs) {
    try {
      const res = await targetApi.health();
      if (res.ok && res.json?.ok) return true;
    } catch (err) {
      lastErr = err;
    }
    await sleep(500);
  }
  console.log(`[stress] daemon did not become healthy within ${deadlineMs}ms: ${lastErr?.message ?? "timeout"}`);
  return false;
}

function spawnIsolatedDaemon(dir, listenPort, logPath) {
  if (!fs.existsSync(DAEMON_ENTRY)) {
    throw new Error(
      `Daemon build missing at ${DAEMON_ENTRY}. Run "pnpm build" (or pnpm --filter @haoagent/daemon build) first.`
    );
  }
  const child = spawn(process.execPath, [DAEMON_ENTRY], {
    env: {
      ...process.env,
      HAOAGENT_RUN_DAEMON: "1",
      HAOAGENT_HOST: "127.0.0.1",
      HAOAGENT_PORT: String(listenPort),
      HAOAGENT_DATA_DIR: dir,
      // Never talk to the desktop IPC privacy-key channel.
      HAOAGENT_EXPECT_IPC_PRIVACY_KEY: undefined,
      ELECTRON_RUN_AS_NODE: undefined,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const logStream = fs.createWriteStream(logPath, { flags: "a" });
  const forward = (chunk, isErr) => {
    const text = String(chunk);
    logStream.write(text);
    if (/unrecognized_model|\[[^\]\r\n]{0,80}error\]|Bot turn failed|fatal/i.test(text)) {
      console.error(`[daemon${isErr ? ":err" : ""}] ${text.trimEnd().slice(0, 300)}`);
    }
  };
  child.stdout.on("data", (d) => forward(d, false));
  child.stderr.on("data", (d) => forward(d, true));
  return child;
}

async function pickFreePort(preferred) {
  const net = await import("node:net");
  const tryPort = (p) =>
    new Promise((resolve) => {
      const srv = net.createServer();
      srv.once("error", () => resolve(false));
      srv.once("listening", () => srv.close(() => resolve(true)));
      srv.listen(p, "127.0.0.1");
    });
  for (let offset = 0; offset < 30; offset++) {
    if (await tryPort(preferred + offset)) return preferred + offset;
  }
  return preferred + 100 + Math.floor(Math.random() * 500);
}

// ─── Bot profiles / creation ─────────────────────────────────────────────────

function botSpec(index, profile, approval, dir) {
  const id = `stress${String(index + 1).padStart(3, "0")}`;
  const workspaceRoot = path.join(dir, "stress-workspaces", id);
  return {
    id,
    name: `压测-${index + 1}`,
    role: "长时压测执行器：完成指定的小任务并如实汇报结果",
    persona: [
      "你是压测机器人，任务是完成频道里给你的具体小任务。",
      "所有文件操作都发生在你自己的工作区内，使用相对路径。",
      "完成任务后用简洁中文汇报结果，不要追问，不要请求额外权限。",
      "如果任务无法完成，直接说明原因并结束回合。",
    ].join("\n"),
    isMaster: false,
    runtimeType: profile.runtime,
    runtimeConfig: { model: profile.model, reasoningEffort: profile.effort },
    workspaceRoot,
    approvalPolicy: approval,
    // The DM session policy is resolved from bot.sessionApprovalPolicy (NOT
    // bot.approvalPolicy); without this the home session defaults to ask-all
    // and every Write/Bash tool call blocks waiting for a human approval.
    sessionApprovalPolicy: approval,
    extraMcpServers: [],
  };
}

/**
 * Belt-and-braces: PATCH the home session config with the requested approval
 * policy and assert the server reports it back; throw if not effective.
 */
async function enforceSessionApproval(targetApi, channelId, policy) {
  const patched = await targetApi.patchSession(channelId, { approvalPolicy: policy });
  if (!patched.ok) {
    throw new Error(`session approval patch failed for ${channelId}: HTTP ${patched.status} ${patched.text.slice(0, 200)}`);
  }
  const actual = patched.json?.channel?.session?.approvalPolicy;
  if (actual !== policy) {
    throw new Error(`session approval policy mismatch for ${channelId}: expected ${policy}, got ${actual}`);
  }
  return actual;
}

// ─── Turn driver ─────────────────────────────────────────────────────────────

const TERMINAL = new Set(["done", "error", "cancelled"]);
// A turn rejected by the daemon's turn-concurrency guard is expected product
// behavior under over-subscription (active+queue capacity exceeded), not a
// model/turn failure — classify it separately so it is reported, not conflated.
const LIMITER_DENY_RE = /并发任务已达上限|Global concurrent turn limit reached/i;
const LIMITER_TIMEOUT_RE = /等待任务执行槽位超时|Timed out waiting for a turn execution slot/i;

class TurnRunner {
  constructor(targetApi, channelId, opts) {
    this.api = targetApi;
    this.channelId = channelId;
    this.pollMs = opts.pollMs;
    this.timeoutMs = opts.timeoutMs;
    this.stats = {
      turns: 0, done: 0, error: 0, cancelled: 0, blocked: 0,
      rejected: 0, sendFailed: 0, timeouts: 0, aborted: 0,
      limiterDenied: 0, limiterTimedOut: 0, durationSumMs: 0,
      quotaErrors: 0, rateLimitErrors: 0, authErrors: 0, networkErrors: 0,
    };
  }

  #bump(status) {
    if (status in this.stats) this.stats[status] += 1;
  }

  /**
   * Sends one task and resolves when the bot reply for that user message
   * (matched by parentMessageId) reaches a terminal status.
   */
  async runTurn(taskText) {
    const startedAt = Date.now();
    this.stats.turns += 1;
    if (aborting) { this.#bump("aborted"); return { status: "aborted", durationMs: 0, replyPreview: abortReason }; }
    let sendRes;
    try {
      sendRes = await this.api.sendMessage(this.channelId, { content: taskText, sourceGateway: "api" });
    } catch (err) {
      this.stats.sendFailed += 1;
      return { status: "send-failed", durationMs: Date.now() - startedAt, replyPreview: String(err?.message ?? err) };
    }
    if (!sendRes.ok) {
      const overload = sendRes.status === 503 || sendRes.status === 429;
      if (overload) this.stats.rejected += 1;
      else this.stats.sendFailed += 1;
      return {
        status: overload ? "rejected" : "send-failed",
        durationMs: Date.now() - startedAt,
        replyPreview: `HTTP ${sendRes.status}`,
      };
    }

    const userMsgId = sendRes.json?.userMessage?.id;
    const deadline = startedAt + this.timeoutMs;
    let lastStatus = "waiting";
    let replyPreview = "";
    let blockedSince = 0;

    while (Date.now() < deadline) {
      if (aborting) {
        this.stats.aborted += 1;
        return { status: "aborted", durationMs: Date.now() - startedAt, replyPreview: abortReason };
      }
      await sleep(this.pollMs);
      let msgs;
      try {
        const res = await this.api.messages(this.channelId, 30);
        if (!res.ok || !Array.isArray(res.json?.messages)) continue;
        msgs = res.json.messages;
      } catch {
        continue; // transient overload; keep polling until deadline
      }
      // Reply for THIS user message: newest bot message whose parent is our user message.
      const matches = msgs.filter((m) => m.senderType === "bot" && m.parentMessageId === userMsgId);
      const reply = matches[matches.length - 1];
      if (!reply) continue;
      lastStatus = reply.status;
      replyPreview = (reply.content || "").slice(-160);
      if (reply.status === "blocked") {
        // Waiting for an approval that nobody will grant: give it a short grace, then cancel.
        if (!blockedSince) blockedSince = Date.now();
        if (Date.now() - blockedSince > 15_000) {
          try { await this.api.cancelChannel(this.channelId); } catch { /* ignore */ }
          this.stats.blocked += 1;
          return { status: "blocked", durationMs: Date.now() - startedAt, replyPreview: replyPreview || "blocked-on-approval" };
        }
        continue;
      }
      if (TERMINAL.has(reply.status)) {
        if (reply.status === "done") {
          this.stats.done += 1;
        } else if (reply.status === "error") {
          const detail = `${reply.error?.detail || ""}\n${reply.content || ""}`;
          if (LIMITER_DENY_RE.test(detail)) {
            this.stats.limiterDenied += 1;
            return { status: "limiter-denied", durationMs: Date.now() - startedAt, replyPreview: replyPreview || "turn concurrency limit" };
          }
          if (LIMITER_TIMEOUT_RE.test(detail)) {
            this.stats.limiterTimedOut += 1;
            return { status: "limiter-timedout", durationMs: Date.now() - startedAt, replyPreview: replyPreview || "turn queue slot timeout" };
          }
          this.stats.error += 1;
          const errCategory = classifyTurnError(detail);
          if (errCategory === "quota") this.stats.quotaErrors += 1;
          else if (errCategory === "rate-limit") this.stats.rateLimitErrors += 1;
          else if (errCategory === "auth") this.stats.authErrors += 1;
          else if (errCategory === "network") this.stats.networkErrors += 1;
          this.stats.durationSumMs += Date.now() - startedAt;
          return {
            status: reply.status,
            errorCategory: errCategory,
            errorDetail: detail.trim().slice(0, 160),
            durationMs: Date.now() - startedAt,
            replyPreview,
          };
        } else {
          this.stats.cancelled += 1;
        }
        this.stats.durationSumMs += Date.now() - startedAt;
        return { status: reply.status, durationMs: Date.now() - startedAt, replyPreview };
      }
    }
    this.stats.timeouts += 1;
    try { await this.api.cancelChannel(this.channelId); } catch { /* ignore */ }
    return { status: "timeout", durationMs: Date.now() - startedAt, replyPreview: lastStatus };
  }
}

// ─── Metrics + OS sampler ────────────────────────────────────────────────────

class MetricsSampler {
  constructor(targetApi, pid, outCsv, intervalSec, processTracker, rootCreatedAt = 0, options = {}) {
    this.api = targetApi;
    this.daemonPid = pid;
    this.rootCreatedAt = Number(rootCreatedAt) || 0;
    this.outCsv = outCsv;
    this.outJsonl = options.outJsonl || null;
    this.watchElectronPid = Number(options.watchElectronPid) || 0;
    this.intervalMs = Math.max(1, intervalSec) * 1000;
    this.tracker = processTracker;
    this.rows = [];
    this.stopped = false;
    this.timer = null;
    this.#writeHeader();
  }

  #writeHeader() {
    if (fs.existsSync(this.outCsv) && fs.statSync(this.outCsv).size > 0) return;
    const header =
      "ts,phase,daemon_rss,daemon_priv,daemon_heap,daemon_ext,daemon_ab,daemon_cpu_s," +
      "mem_status,el_p99_ms,sys_total,sys_free," +
      "cli_count,cli_rss,cli_priv,rt_count,rt_rss,rt_priv,mcp_count,mcp_rss,mcp_priv," +
      "electron_count,electron_rss,electron_priv,el_main_priv,el_renderer_priv,el_gpu_priv," +
      "http_active,http_queued,http_accepted,http_rejected,http_timedOut,http_peakActive,http_peakQueue,http_maxDurMs," +
      "turns_active,turns_queued,turns_peakActive,turns_peakQueued,turns_rejected,turns_timedOut," +
      "ws_clients,ws_pendingChunks,ws_dropped,ws_resync,ws_slowTerminated," +
      "rq_activeQueues,rq_depth,rq_bytes,rq_overflow,rq_dropped";
    fs.writeFileSync(this.outCsv, header + "\n", "utf8");
  }

  async sampleOnce(phase) {
    const row = {
      ts: new Date().toISOString(),
      phase,
      daemon_rss: "", daemon_priv: "", daemon_heap: "", daemon_ext: "", daemon_ab: "", daemon_cpu_s: "",
      mem_status: "", el_p99_ms: "", sys_total: "", sys_free: "",
      cli_count: "", cli_rss: "", cli_priv: "",
      rt_count: "", rt_rss: "", rt_priv: "",
      mcp_count: "", mcp_rss: "", mcp_priv: "",
      electron_count: "", electron_rss: "", electron_priv: "",
      el_main_priv: "", el_renderer_priv: "", el_gpu_priv: "",
      http_active: "", http_queued: "", http_accepted: "", http_rejected: "", http_timedOut: "",
      http_peakActive: "", http_peakQueue: "", http_maxDurMs: "",
      turns_active: "", turns_queued: "", turns_peakActive: "", turns_peakQueued: "",
      turns_rejected: "", turns_timedOut: "",
      ws_clients: "", ws_pendingChunks: "", ws_dropped: "", ws_resync: "", ws_slowTerminated: "",
      rq_activeQueues: "", rq_depth: "", rq_bytes: "", rq_overflow: "", rq_dropped: "",
    };
    try {
      const res = await this.api.metrics();
      if (res.ok && res.json) {
        const m = res.json;
        row.daemon_rss = m.process?.rssBytes ?? "";
        row.daemon_heap = m.process?.heapUsedBytes ?? "";
        row.daemon_ext = m.process?.externalBytes ?? "";
        row.daemon_ab = m.process?.arrayBuffersBytes ?? "";
        if (m.memory) {
          row.mem_status = m.memory.status ?? "";
          row.el_p99_ms = m.memory.eventLoop?.p99Ms ?? "";
          row.sys_total = m.memory.system?.totalBytes ?? "";
          row.sys_free = m.memory.system?.freeBytes ?? "";
        }
        row.http_active = m.http?.active ?? "";
        row.http_queued = m.http?.queued ?? "";
        row.http_accepted = m.http?.accepted ?? "";
        row.http_rejected = m.http?.rejected ?? "";
        row.http_timedOut = m.http?.timedOut ?? "";
        row.http_peakActive = m.http?.peakActive ?? "";
        row.http_peakQueue = m.http?.peakQueue ?? "";
        row.http_maxDurMs = m.http?.maxDurationMs ?? "";
        row.turns_active = m.turns?.active ?? "";
        row.turns_queued = m.turns?.queued ?? "";
        row.turns_peakActive = m.turns?.peakActive ?? "";
        row.turns_peakQueued = m.turns?.peakQueued ?? "";
        row.turns_rejected = m.turns?.rejected ?? "";
        row.turns_timedOut = m.turns?.timedOut ?? "";
        row.ws_clients = m.ws?.clientCount ?? "";
        row.ws_pendingChunks = m.ws?.pendingChunks ?? "";
        row.ws_dropped = (m.ws?.droppedChunksTotal ?? 0) + (m.ws?.droppedOnCapTotal ?? 0) + (m.ws?.droppedOnBackpressureTotal ?? 0);
        row.ws_resync = m.ws?.resyncEmittedTotal ?? "";
        row.ws_slowTerminated = m.ws?.slowSocketsTerminatedTotal ?? "";
        row.rq_activeQueues = m.runtimeQueues?.activeQueues ?? "";
        row.rq_depth = m.runtimeQueues?.totalDepth ?? "";
        row.rq_bytes = m.runtimeQueues?.totalBytes ?? "";
        row.rq_overflow = m.runtimeQueues?.totalOverflowCount ?? "";
        row.rq_dropped = m.runtimeQueues?.totalDroppedCount ?? "";
      }
    } catch { /* metrics endpoint hiccup: leave blanks */ }

    // OS-level sample: daemon stats + process table → descendants of OUR daemon.
    if (this.daemonPid) {
      try {
        const sys = await sampleSystem(this.daemonPid);
        if (sys) {
          if (sys.daemon.rssBytes !== null) row.daemon_rss = sys.daemon.rssBytes;
          if (sys.daemon.privBytes !== null) row.daemon_priv = sys.daemon.privBytes;
          if (sys.daemon.cpuSeconds !== null) row.daemon_cpu_s = sys.daemon.cpuSeconds;
          if (sys.system?.totalMemBytes) row.sys_total = sys.system.totalMemBytes;
          if (sys.system?.freeMemBytes) row.sys_free = sys.system.freeMemBytes;
          this.tracker?.record(sys.processes);
          const kids = summarizeChildren(sys.processes, this.daemonPid, this.rootCreatedAt);
          row.cli_count = kids.count;
          row.cli_rss = kids.rssBytes ?? "";
          row.cli_priv = kids.privBytes ?? "";
          row.rt_count = kids.runtime.count;
          row.rt_rss = kids.runtime.rssBytes ?? "";
          row.rt_priv = kids.runtime.privBytes ?? "";
          row.mcp_count = kids.mcp.count;
          row.mcp_rss = kids.mcp.rssBytes ?? "";
          row.mcp_priv = kids.mcp.privBytes ?? "";
          if (this.watchElectronPid > 0) {
            const el = summarizeElectronTree(sys.processes, this.watchElectronPid);
            if (el) {
              row.electron_count = el.count;
              row.electron_rss = el.rssBytes ?? "";
              row.electron_priv = el.privBytes ?? "";
              row.el_main_priv = el.breakdownPrivBytes.main;
              row.el_renderer_priv = el.breakdownPrivBytes.renderer;
              row.el_gpu_priv = el.breakdownPrivBytes.gpu;
            }
          }
        }
      } catch { /* OS probe failed: keep blanks */ }
    }

    this.rows.push(row);
    fs.appendFileSync(
      this.outCsv,
      Object.values(row).map((v) => (v === "" ? "" : String(v))).join(",") + "\n",
      "utf8"
    );
    if (this.outJsonl) {
      fs.appendFileSync(this.outJsonl, JSON.stringify(row) + "\n", "utf8");
    }
    return row;
  }

  start(phase) {
    this.stopped = false;
    const loop = async () => {
      while (!this.stopped) {
        const started = Date.now();
        await this.sampleOnce(phase).catch(() => {});
        const elapsed = Date.now() - started;
        await sleep(Math.max(250, this.intervalMs - elapsed));
      }
    };
    void loop();
  }

  stop() { this.stopped = true; }

  /** Peak/plateau/slope stats from collected rows (plateau = median of top half of RSS). */
  summarize() {
    const col = (key) => this.rows.map((r) => r[key]).filter((v) => v !== "" && v !== null && v !== undefined).map(Number).filter(Number.isFinite);
    const slopeOf = (key) => computeLinearSlopeMbPerMin(
      this.rows
        .map((r) => ({ tMs: Date.parse(r.ts), yBytes: Number(r[key]) }))
        .filter((p) => Number.isFinite(p.tMs) && p.yBytes > 0)
    );
    const rss = col("daemon_rss");
    const priv = col("daemon_priv");
    const heap = col("daemon_heap");
    const elP99 = col("el_p99_ms");
    const sysFree = col("sys_free");
    const sortedRss = [...rss].sort((a, b) => a - b);
    const topHalf = sortedRss.slice(Math.floor(sortedRss.length / 2));
    const median = (arr) => (arr.length ? arr[Math.floor(arr.length / 2)] : null);
    const cliCounts = col("cli_count");
    const cliRss = col("cli_rss");
    const cliPriv = col("cli_priv");
    const mcpPriv = col("mcp_priv");
    const rtPriv = col("rt_priv");
    const elPriv = col("electron_priv");
    const turnsActive = col("turns_active");
    const httpActive = col("http_active");
    const httpMaxDur = col("http_maxDurMs");
    return {
      samples: this.rows.length,
      rssPeakBytes: rss.length ? Math.max(...rss) : null,
      rssPlateauBytes: median(topHalf),
      privPeakBytes: priv.length ? Math.max(...priv) : null,
      heapPeakBytes: heap.length ? Math.max(...heap) : null,
      elP99MaxMs: elP99.length ? Math.max(...elP99) : null,
      sysFreeMinBytes: sysFree.length ? Math.min(...sysFree) : null,
      cliCountPeak: cliCounts.length ? Math.max(...cliCounts) : null,
      cliRssPeakBytes: cliRss.length ? Math.max(...cliRss) : null,
      cliPrivPeakBytes: cliPriv.length ? Math.max(...cliPriv) : null,
      rtPrivPeakBytes: rtPriv.length ? Math.max(...rtPriv) : null,
      mcpPrivPeakBytes: mcpPriv.length ? Math.max(...mcpPriv) : null,
      electronPrivPeakBytes: elPriv.length ? Math.max(...elPriv) : null,
      turnsPeakActive: turnsActive.length ? Math.max(...turnsActive) : null,
      httpPeakActive: httpActive.length ? Math.max(...httpActive) : null,
      httpMaxDurationMs: httpMaxDur.length ? Math.max(...httpMaxDur) : null,
      slopesMbPerMin: {
        daemonRss: slopeOf("daemon_rss"),
        daemonPriv: slopeOf("daemon_priv"),
        daemonHeap: slopeOf("daemon_heap"),
        cliPriv: slopeOf("cli_priv"),
        sysFree: slopeOf("sys_free"),
      },
    };
  }
}

// ─── Teardown / cleanup ──────────────────────────────────────────────────────

/**
 * Cancels turns, deletes stress bots, kills our daemon tree, verifies/kills
 * tracked CLI descendants and removes the isolated data dir.
 * Returns { leftoverCli: {count, rssBytes, pids}, notes: [] }.
 */
async function cleanup() {
  if (cleaning) return cleanup.result ?? { leftoverCli: { count: null, rssBytes: null, pids: [] }, notes: [] };
  cleaning = true;
  const notes = [];
  try {
    if (api) {
      for (const botId of spawnedBotIds) {
        try { await api.cancelChannel(`ch_dm_${botId}`); } catch { /* idle or gone */ }
        try { await api.deleteBot(botId); } catch { /* may already be gone */ }
      }
    }
    // Kill our daemon (tree) and wait for it to disappear. Only tree-kill by
    // PID while our child is still alive — once it exits its PID can be reused
    // by an unrelated process and taskkill /T would hit the wrong tree.
    if (daemonChild && daemonPid) {
      try { daemonChild.kill(); } catch { /* race is fine */ }
      for (let i = 0; i < 20; i++) {
        await sleep(250);
        if (daemonChild.exitCode !== null || daemonChild.signalCode !== null) break;
      }
      if (daemonChild.exitCode === null && daemonChild.signalCode === null) {
        killProcessTree(daemonPid);
      }
      await sleep(500);
    }
    // Verify no tracked CLI descendants survived; kill any stragglers.
    let leftover = { count: null, rssBytes: null, pids: [] };
    if (daemonPid) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const sys = await sampleSystem(daemonPid).catch(() => null);
        if (!sys) break;
        const alive = tracker ? tracker.aliveLeftovers(sys.processes) : [];
        if (!alive.length) { leftover = { count: 0, rssBytes: 0, pids: [] }; break; }
        if (attempt < 2) {
          for (const p of alive) {
            killProcessTree(p.pid);
            notes.push(`killed leftover pid ${p.pid} (${p.name})`);
          }
          await sleep(1000);
        } else {
          leftover = {
            count: alive.length,
            rssBytes: alive.reduce((a, p) => a + (Number.isFinite(p.rssBytes) ? p.rssBytes : 0), 0),
            pids: alive.map((p) => p.pid),
          };
        }
      }
    }
    if (dataDir && !args.keepData) {
      try {
        fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
        console.log(`[stress] removed isolated data dir ${dataDir}`);
      } catch (err) {
        if (IS_WIN) {
          try {
            fs.rmSync(`\\\\?\\${dataDir}`, { recursive: true, force: true, maxRetries: 2 });
          } catch { notes.push(`data dir cleanup failed: ${err.message}`); }
        } else {
          notes.push(`data dir cleanup failed: ${err.message}`);
        }
      }
    } else if (dataDir && args.keepData) {
      notes.push(`kept isolated data dir ${dataDir} (--keep-data)`);
    }
    cleanup.result = { leftoverCli: leftover, notes };
    return cleanup.result;
  } finally {
    cleaning = false;
    if (hardExitTimer) clearTimeout(hardExitTimer);
  }
}

async function teardownAndExit(code) {
  if (hardExitTimer) clearTimeout(hardExitTimer);
  await cleanup().catch(() => {});
  process.exit(code);
}

process.on("SIGINT", () => {
  console.log("\n[stress] Ctrl+C received — tearing down…");
  aborting = true;
  abortReason = "SIGINT";
  void teardownAndExit(130);
});
process.on("SIGTERM", () => {
  aborting = true;
  abortReason = "SIGTERM";
  void teardownAndExit(143);
});
// Last-resort synchronous guard: never leave our daemon orphaned on any exit path.
process.on("exit", () => {
  if (daemonChild && daemonChild.exitCode === null && daemonChild.signalCode === null) {
    try { killProcessTree(daemonPid); } catch { /* already dead */ }
  }
});

// ─── Reporting ───────────────────────────────────────────────────────────────

function bytesFmt(n) {
  if (n === null || n === undefined || n === "") return "n/a";
  const units = ["B", "KB", "MB", "GB"];
  let v = Number(n);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(1)}${units[i]}`;
}

const DEFAULT_THRESHOLDS = {
  maxDaemonRssBytes: 2 * 1024 * 1024 * 1024, // 2 GB
  maxErrorRate: 0.1, // >10% failed turns (excluding turn-guard rejections) fails
  maxTurnsRejected: null, // null = report only; set a number to enforce a hard cap
  maxSlotTimeouts: null, // null = report only; turn-queue slot wait timeouts
  maxQueueDrops: 0, // runtime queue overflow/drop events
  maxResync: 50, // WS resync emissions tolerated
  requireNoLeftoverCli: true,
  requireSmokeDonePerRuntime: true, // smoke: each runtime must finish ≥1 turn
};

function buildThresholds(a) {
  const t = { ...DEFAULT_THRESHOLDS };
  if (a.maxRssMb !== undefined) t.maxDaemonRssBytes = a.maxRssMb * 1024 * 1024;
  if (a.maxErrorRate !== undefined) t.maxErrorRate = a.maxErrorRate;
  if (a.maxRejected !== undefined) t.maxTurnsRejected = a.maxRejected;
  if (a.maxSlotTimeouts !== undefined) t.maxSlotTimeouts = a.maxSlotTimeouts;
  if (a.maxResync !== undefined) t.maxResync = a.maxResync;
  return t;
}

function totalsFromRunners(runners) {
  // Deduplicate by botId because lower-tier bots remain active in higher tiers.
  const seen = new Set();
  const sum = {
    turns: 0, done: 0, error: 0, cancelled: 0, blocked: 0,
    rejected: 0, sendFailed: 0, timeouts: 0, aborted: 0,
    limiterDenied: 0, limiterTimedOut: 0, durationSumMs: 0,
    quotaErrors: 0, rateLimitErrors: 0, authErrors: 0, networkErrors: 0,
  };
  for (const r of runners) {
    const id = r.spec?.id ?? r;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const k of Object.keys(sum)) sum[k] += r.runner.stats[k] ?? 0;
  }
  return sum;
}

function evaluatePass({ args: a, tierResults, leftoverCli, thresholds }) {
  const checks = [];
  const push = (name, pass, detail) => checks.push({ name, pass, detail });
  const allRunners = tierResults.flatMap((t) => t.perBot);
  const totals = totalsFromRunners(allRunners);
  const rssPeak = Math.max(0, ...tierResults.map((t) => t.sampler.summarize().rssPeakBytes ?? 0));
  push("daemon RSS peak", rssPeak <= thresholds.maxDaemonRssBytes,
    `peak ${bytesFmt(rssPeak)} / limit ${bytesFmt(thresholds.maxDaemonRssBytes)}`);

  // Guard activations (turn limiter deny / queue-slot timeout) are expected
  // product behavior when concurrency exceeds active+queue capacity; they are
  // reported and optionally capped, but excluded from the failure rate.
  const failed = totals.error + totals.blocked + totals.sendFailed + totals.timeouts;
  const counted = totals.done + failed + totals.rejected + totals.cancelled;
  const errorRate = counted ? failed / counted : 1;
  push("turn failure rate (excl. guard)", errorRate <= thresholds.maxErrorRate,
    `${(errorRate * 100).toFixed(1)}% (${failed}/${counted || 0}; error=${totals.error} blocked=${totals.blocked} sendFailed=${totals.sendFailed} timeout=${totals.timeouts})`);

  const guardDenied = Math.max(0, ...tierResults.map((t) => t.guard.turnsRejected));
  const guardSlotTimeout = Math.max(0, ...tierResults.map((t) => t.guard.turnsTimedOut));
  if (thresholds.maxTurnsRejected !== null) {
    push("turn limiter rejections (per-bot)", totals.limiterDenied <= thresholds.maxTurnsRejected,
      `${totals.limiterDenied} / limit ${thresholds.maxTurnsRejected}（daemon 计数 ${guardDenied}）`);
  }
  if (thresholds.maxSlotTimeouts !== null) {
    push("turn queue-slot timeouts (per-bot)", totals.limiterTimedOut <= thresholds.maxSlotTimeouts,
      `${totals.limiterTimedOut} / limit ${thresholds.maxSlotTimeouts}（daemon 计数 ${guardSlotTimeout}）`);
  }
  const rqOverflow = Math.max(0, ...tierResults.map((t) => t.guard.rqOverflow));
  const rqDropped = Math.max(0, ...tierResults.map((t) => t.guard.rqDropped));
  push("runtime queue overflow/drops", rqOverflow + rqDropped <= thresholds.maxQueueDrops,
    `overflow=${rqOverflow} dropped=${rqDropped}`);
  const wsResync = Math.max(0, ...tierResults.map((t) => t.guard.wsResync));
  push("WS resync count", wsResync <= thresholds.maxResync, `${wsResync}`);

  if (thresholds.requireNoLeftoverCli) {
    push("no leftover CLI children", leftoverCli.count === 0,
      `after teardown count=${leftoverCli.count ?? "unknown"}${leftoverCli.pids?.length ? ` pids=${leftoverCli.pids.join(",")}` : ""}`);
  }
  if (a.smoke && thresholds.requireSmokeDonePerRuntime) {
    const byRuntime = new Map();
    for (const r of allRunners) {
      const rt = r.profile.runtime;
      const cur = byRuntime.get(rt) ?? { done: 0, bots: 0 };
      cur.done += r.runner.stats.done;
      cur.bots += 1;
      byRuntime.set(rt, cur);
    }
    const bad = [...byRuntime.entries()].filter(([, v]) => v.done < 1).map(([rt]) => rt);
    push("smoke: every runtime finished a turn", bad.length === 0,
      bad.length ? `no done turn for: ${bad.join(",")}` : [...byRuntime.keys()].join(","));
  }
  const notes = [];
  if (totals.limiterDenied || totals.limiterTimedOut) {
    notes.push(`本档共有 turn 守卫触发：limiter 拒绝 ${totals.limiterDenied}，排队槽位超时 ${totals.limiterTimedOut}（daemon 计数：拒绝 ${guardDenied}，排队超时 ${guardSlotTimeout}）。` +
      `并发超过 active+queue 容量时属预期行为；如需硬上限用 --max-rejected / --max-slot-timeouts 设置。`);
  }
  return { pass: checks.every((c) => c.pass), checks, totals, notes };
}

function renderReport({ args: a, dataDir: dir, port: p, tierResults, verdict, leftoverCli, cleanupNotes, wallMs, daemonNotes, thresholds }) {
  const lines = [];
  lines.push(`# haoAgent 多引擎真实 CLI 压测报告`);
  lines.push("");
  lines.push(`- 时间：${new Date().toISOString()}`);
  lines.push(`- 模式：${a.smoke ? "smoke（每 runtime 1 会话 1 轮）" : a.dryRun ? "dry-run" : `阶梯 ${a.tiers.join("→")}，每档 ${a.tierSeconds}s`}`);
  lines.push(`- Bot 数：${a.bots}`);
  lines.push(`- 轮转 profile：`);
  for (const prof of a.profiles) {
    lines.push(`  - \`${prof.runtime}\` · \`${prof.model}\` · effort=${prof.effort ?? "-"}`);
  }
  lines.push(`- 审批策略：${a.approvalPolicy}（bot.sessionApprovalPolicy + 会话 PATCH 断言）`);
  lines.push(`- 隔离数据目录：${dir}${a.keepData ? "（保留）" : "（已清理）"}`);
  lines.push(`- daemon 端口：${p}`);
  lines.push(`- 总耗时：${(wallMs / 1000).toFixed(1)}s`);
  lines.push(`- watchdog：${a.watchdogSec}s，单轮超时：${a.turnTimeoutSec}s`);
  lines.push("");
  for (const tr of tierResults) {
    lines.push(`## 并发档 ${tr.tier}`);
    const perBot = tr.perBot;
    const totals = totalsFromRunners(perBot);
    lines.push(`- 投递任务 ${totals.turns}：done ${totals.done}，error ${totals.error}，blocked ${totals.blocked}，timeout ${totals.timeouts}，sendFailed ${totals.sendFailed}，limiter 拒绝 ${totals.limiterDenied}，排队超时 ${totals.limiterTimedOut}，http 拒绝 ${totals.rejected}，cancelled ${totals.cancelled}，aborted ${totals.aborted}`);
    if (totals.limiterDenied || totals.limiterTimedOut) {
      lines.push(`- 注：limiter 拒绝 / 排队超时 来自 daemon 的 turn 并发守卫（active+queue 容量上限），属超卖下的预期保护，已与模型错误分开统计。`);
    }
    const finished = totals.done;
    if (finished > 0) lines.push(`- 平均完成耗时：${(totals.durationSumMs / finished / 1000).toFixed(1)}s`);
    const byRuntime = new Map();
    const byProfile = new Map();
    const mkBucket = () => ({ bots: 0, done: 0, error: 0, timeout: 0, blocked: 0, rejected: 0, sendFailed: 0, limiterDenied: 0, limiterTimedOut: 0 });
    for (const r of perBot) {
      const rt = r.profile.runtime;
      const rr = byRuntime.get(rt) ?? mkBucket();
      const rrIsNew = !byRuntime.has(rt);
      const st = r.runner.stats;
      for (const k of Object.keys(mkBucket())) if (k !== "bots") rr[k] += st[k] ?? 0;
      rr.bots += 1;
      if (rrIsNew) byRuntime.set(rt, rr);
      const pk = profileKey(r.profile);
      const pp = byProfile.get(pk) ?? { runtime: rt, model: r.profile.model, effort: r.profile.effort, ...mkBucket() };
      const ppIsNew = !byProfile.has(pk);
      for (const k of Object.keys(mkBucket())) if (k !== "bots") pp[k] += st[k] ?? 0;
      pp.bots += 1;
      if (ppIsNew) byProfile.set(pk, pp);
    }
    lines.push(`- 按 runtime：`);
    for (const [rt, v] of byRuntime) {
      lines.push(`  - ${rt}: bots=${v.bots} done=${v.done} error=${v.error} blocked=${v.blocked} timeout=${v.timeout} sendFailed=${v.sendFailed} limiter 拒绝=${v.limiterDenied} 排队超时=${v.limiterTimedOut}`);
    }
    lines.push(`- 按 profile：`);
    for (const pp of byProfile.values()) {
      lines.push(`  - ${pp.runtime} · ${pp.model} (effort=${pp.effort ?? "-"}): bots=${pp.bots} done=${pp.done} error=${pp.error} blocked=${pp.blocked} timeout=${pp.timeout} sendFailed=${pp.sendFailed} limiter 拒绝=${pp.limiterDenied} 排队超时=${pp.limiterTimedOut}`);
    }
    const s = tr.sampler.summarize();
    lines.push(`- RSS 峰值 ${bytesFmt(s.rssPeakBytes)}，平台期 ${bytesFmt(s.rssPlateauBytes)}，daemon 私有峰值 ${bytesFmt(s.privPeakBytes)}，heap 峰值 ${bytesFmt(s.heapPeakBytes)}，事件循环 P99 最大 ${s.elP99MaxMs ?? "n/a"}ms`);
    lines.push(`- CLI 子进程峰值 ${s.cliCountPeak ?? "n/a"}（WS 峰值 ${bytesFmt(s.cliRssPeakBytes)}，私有峰值 ${bytesFmt(s.cliPrivPeakBytes)}；其中 runtime 私有 ${bytesFmt(s.rtPrivPeakBytes)}，MCP 私有 ${bytesFmt(s.mcpPrivPeakBytes)}）`);
    if (s.electronPrivPeakBytes) {
      lines.push(`- 只读监控桌面端 Electron 私有峰值 ${bytesFmt(s.electronPrivPeakBytes)}`);
    }
    lines.push(`- 内存斜率 (MB/min)：daemon RSS=${s.slopesMbPerMin?.daemonRss?.slopeMbPerMin ?? "n/a"}，daemon Priv=${s.slopesMbPerMin?.daemonPriv?.slopeMbPerMin ?? "n/a"}，daemon Heap=${s.slopesMbPerMin?.daemonHeap?.slopeMbPerMin ?? "n/a"}，CLI Priv=${s.slopesMbPerMin?.cliPriv?.slopeMbPerMin ?? "n/a"}，系统可用=${s.slopesMbPerMin?.sysFree?.slopeMbPerMin ?? "n/a"}`);
    lines.push(`- turns 峰值 active ${s.turnsPeakActive ?? "n/a"}，HTTP 峰值 active ${s.httpPeakActive ?? "n/a"}，HTTP 最大耗时 ${s.httpMaxDurationMs ?? "n/a"}ms`);
    lines.push(`- 错误分类：quota=${totals.quotaErrors}，rate-limit=${totals.rateLimitErrors}，auth=${totals.authErrors}，network=${totals.networkErrors}`);
    if (tr.breakerEvents?.length) {
      lines.push(`- 熔断/优雅降级事件：${tr.breakerEvents.length} 次（${tr.breakerEvents.map((e) => `${e.scope}:${e.reason}`).join("; ")}）`);
    }
    if (tr.stoppedReason) {
      lines.push(`- 提前结束原因：${tr.stoppedReason}`);
    }
    lines.push(`- 守卫累计：turns 拒绝 ${tr.guard.turnsRejected}，turns 排队超时 ${tr.guard.turnsTimedOut}，http 拒绝 ${tr.guard.httpRejected}，http 超时 ${tr.guard.httpTimedOut}，队列溢出 ${tr.guard.rqOverflow}，队列丢弃 ${tr.guard.rqDropped}，WS resync ${tr.guard.wsResync}，样本数 ${s.samples}`);
    lines.push("");
  }
  lines.push(`## 判定：${verdict.pass ? "✅ PASS" : "❌ FAIL"}`);
  for (const c of verdict.checks) {
    lines.push(`- ${c.pass ? "✅" : "❌"} ${c.name} — ${c.detail}`);
  }
  if (verdict.notes?.length) {
    lines.push("");
    verdict.notes.forEach((n) => lines.push(`- ℹ️ ${n}`));
  }
  lines.push("");
  lines.push(`## 清理`);
  lines.push(`- 残留 CLI 子进程：${leftoverCli.count ?? "unknown"}${leftoverCli.pids?.length ? `（pids ${leftoverCli.pids.join(",")}）` : ""}`);
  if (cleanupNotes?.length) cleanupNotes.forEach((n) => lines.push(`- ${n}`));
  lines.push("");
  if (daemonNotes?.unrecognizedModel) {
    lines.push(`## daemon 日志备注（不阻断）`);
    lines.push(`- \`unrecognized_model\` 警告出现 ${daemonNotes.unrecognizedModel} 次（通常是会话标题生成时对 group/* 模型的提示，不影响回合）。`);
    lines.push("");
  }
  lines.push(`> 阈值：${JSON.stringify(thresholds ?? DEFAULT_THRESHOLDS)}`);
  return lines.join("\n");
}

// ─── Main ────────────────────────────────────────────────────────────────────

const outDir = args.outDir ? path.resolve(args.outDir) : path.join(SCRIPT_DIR, "out");
const runStamp = new Date().toISOString().replace(/[:.]/g, "-");
const runOutDir = path.join(outDir, runStamp);

// ─── Dry run ─────────────────────────────────────────────────────────────────

if (args.dryRun) {
  console.log("[stress] dry-run — plan only:");
  console.log(`  data dir:   <temp>/haoagent-stress-${runStamp}`);
  console.log(`  port:       (auto, avoids 18790)`);
  console.log(`  daemon:     ${args.daemonUrl ? `attach ${args.daemonUrl}` : "spawn isolated"}`);
  console.log(`  bots:       ${args.bots} × profiles (approval=${args.approvalPolicy})`);
  for (const p of args.profiles) console.log(`    - ${p.runtime} | ${p.model} | effort=${p.effort ?? "-"}`);
  const activePool = args.shortPrompts ? SHORT_TASK_POOL : TASK_POOL;
  console.log(`  task pool:  ${activePool.length} ${args.shortPrompts ? "short" : "standard"} tasks (round-robin)`);
  console.log(`  tiers:      ${args.smoke ? `smoke (${args.bots} bot × 1 turn)` : `${args.tiers.join(" → ")} @ ${args.tierSeconds}s${args.roundsPerBot ? ` (max ${args.roundsPerBot} rounds/bot)` : ""}`}`);
  console.log(`  backoff:    base=${args.errorBackoffBaseMs}ms max=${args.errorBackoffMaxMs}ms quota=${args.quotaCooldownMs}ms breaker=${args.maxConsecutiveErrors}/${args.maxAuthErrors}/${args.maxGlobalConsecutiveErrors}`);
  console.log(`  sampling:   every ${args.sampleIntervalSec}s → metrics.csv + samples.jsonl (OS WS/Priv + electronPid=${args.watchElectronPid || "none"})`);
  console.log(`  ram fuse:   minFree=${args.minFreeRamMb}MB`);
  console.log(`  watchdog:   ${args.watchdogSec}s global / ${args.turnTimeoutSec}s per turn`);
  console.log(`  report:     ${runOutDir}/report.md + report.json`);
  process.exit(0);
}

fs.mkdirSync(runOutDir, { recursive: true });

async function main() {
  const startedWall = Date.now();

  // Global watchdog: aborts the run and tears everything down if exceeded.
  const watchdog = setTimeout(async () => {
    console.error(`\n[stress] WATCHDOG fired after ${args.watchdogSec}s — aborting run`);
    aborting = true;
    abortReason = "watchdog";
    if (api) {
      for (const botId of spawnedBotIds) {
        api.cancelChannel(`ch_dm_${botId}`).catch(() => {});
      }
    }
    // Hard exit fallback in case graceful abort stalls.
    hardExitTimer = setTimeout(() => { void teardownAndExit(124); }, 15_000);
  }, args.watchdogSec * 1000);

  console.log(`[stress] mode=${args.smoke ? "smoke" : "ladder"} bots=${args.bots} profiles=${args.profiles.length} tiers=${args.smoke ? "smoke" : args.tiers.join("→")} out=${runOutDir}`);

  // 1. Isolated environment
  const isolated = !args.daemonUrl;
  if (isolated) {
    dataDir = path.join(os.tmpdir(), `haoagent-stress-${runStamp}`);
    fs.mkdirSync(dataDir, { recursive: true });
    port = await pickFreePort(18990);
    daemonLogPath = path.join(runOutDir, "daemon.log");
    console.log(`[stress] isolated data dir: ${dataDir}`);
    console.log(`[stress] daemon port: ${port}`);
    const daemonSpawnedAt = Date.now();
    daemonChild = spawnIsolatedDaemon(dataDir, port, daemonLogPath);
    daemonPid = daemonChild.pid;
    tracker = new ProcessTracker(daemonPid, daemonSpawnedAt);
    console.log(`[stress] daemon pid: ${daemonPid}`);
    api = new Api(`http://127.0.0.1:${port}`);
  } else {
    dataDir = path.join(os.tmpdir(), `haoagent-stress-ws-${runStamp}`);
    fs.mkdirSync(dataDir, { recursive: true });
    port = Number(new URL(args.daemonUrl).port) || 18790;
    api = new Api(args.daemonUrl);
    const h = await api.health();
    if (!h.ok) throw new Error(`--daemon-url target not healthy: ${args.daemonUrl}`);
  }
  const healthy = await waitHealthy(api, { deadlineMs: isolated ? 90_000 : 5_000 });
  if (!healthy) throw new Error("daemon failed to become healthy");
  console.log(`[stress] daemon healthy at ${api.baseUrl}`);

  // 2. Bots + workspaces + enforced session approval policy
  const runners = [];
  for (let i = 0; i < args.bots; i++) {
    const profile = args.profiles[i % args.profiles.length];
    const spec = botSpec(i, profile, args.approvalPolicy, dataDir);
    const botRes = await api.createBot(spec);
    if (!botRes.ok) {
      throw new Error(`createBot failed for ${spec.id}: HTTP ${botRes.status} ${botRes.text.slice(0, 300)}`);
    }
    spawnedBotIds.push(spec.id);
    seedWorkspace(spec.workspaceRoot);
    const channelId = `ch_dm_${spec.id}`; // createBot auto-creates the home DM channel
    await enforceSessionApproval(api, channelId, args.approvalPolicy);
    const effective = botRes.json?.bot?.sessionApprovalPolicy;
    if (effective !== args.approvalPolicy) {
      throw new Error(`bot ${spec.id} sessionApprovalPolicy not persisted: expected ${args.approvalPolicy}, got ${effective}`);
    }
    runners.push({
      spec,
      profile,
      channelId,
      runner: new TurnRunner(api, channelId, {
        pollMs: args.pollIntervalMs,
        timeoutMs: args.turnTimeoutSec * 1000,
      }),
      taskCursor: i, // desync round-robin across bots
    });
    console.log(`[stress] bot ${spec.id} ready (runtime=${profile.runtime}, model=${profile.model}, effort=${profile.effort}, approval=${args.approvalPolicy}, channel=${channelId})`);
  }

  // 3. Tiered concurrency ladder (smoke = one tier where each bot runs exactly 1 turn)
  const taskPool = args.shortPrompts ? SHORT_TASK_POOL : TASK_POOL;
  const breaker = new CircuitBreaker({
    maxProfileConsecutive: args.maxConsecutiveErrors,
    maxAuthConsecutive: args.maxAuthErrors,
    maxGlobalConsecutive: args.maxGlobalConsecutiveErrors,
  });
  const sharedCsv = path.join(runOutDir, "metrics.csv");
  const sharedJsonl = path.join(runOutDir, "samples.jsonl");
  if (fs.existsSync(sharedCsv)) fs.unlinkSync(sharedCsv);
  if (fs.existsSync(sharedJsonl)) fs.unlinkSync(sharedJsonl);
  const tierResults = [];
  let hostRamTripped = false;
  for (let tierIdx = 0; tierIdx < args.tiers.length; tierIdx++) {
    const tier = args.tiers[tierIdx];
    if (aborting || hostRamTripped || breaker.isGlobalTripped()) break;
    const phase = `tier-${tier}`;
    console.log(`\n[stress] === tier ${tier} (${args.tierSeconds > 0 ? `${args.tierSeconds}s` : "single turn per bot"}${args.roundsPerBot ? `, max ${args.roundsPerBot} rounds/bot` : ""}) ===`);
    const sampler = new MetricsSampler(api, daemonPid, sharedCsv, args.sampleIntervalSec, tracker, tracker?.rootCreated ?? 0, {
      outJsonl: sharedJsonl,
      watchElectronPid: args.watchElectronPid,
    });
    const firstRow = await sampler.sampleOnce(phase).catch(() => null);
    if (args.minFreeRamMb > 0 && firstRow?.sys_free && Number(firstRow.sys_free) < args.minFreeRamMb * 1024 * 1024) {
      hostRamTripped = true;
      console.warn(`[stress] RAM fuse triggered before tier ${tier}: free=${bytesFmt(firstRow.sys_free)} < ${args.minFreeRamMb}MB`);
      const preM = (await api.metrics().catch(() => null))?.json ?? {};
      tierResults.push({
        tier,
        perBot: runners.slice(0, tier).map((slot) => ({ spec: slot.spec, profile: slot.profile, runner: slot.runner })),
        sampler,
        guard: {
          turnsRejected: Number(preM.turns?.rejected ?? 0),
          turnsTimedOut: Number(preM.turns?.timedOut ?? 0),
          httpRejected: Number(preM.http?.rejected ?? 0),
          httpTimedOut: Number(preM.http?.timedOut ?? 0),
          rqOverflow: Number(preM.runtimeQueues?.totalOverflowCount ?? 0),
          rqDropped: Number(preM.runtimeQueues?.totalDroppedCount ?? 0),
          wsResync: Number(preM.ws?.resyncEmittedTotal ?? 0),
        },
        breakerEvents: [...breaker.events],
        stoppedReason: `host_free_ram_below_${args.minFreeRamMb}MB`,
      });
      break;
    }
    sampler.start(phase);

    const active = runners.slice(0, tier);
    const tierEnd = args.tierSeconds > 0 ? Date.now() + args.tierSeconds * 1000 : Infinity;
    const turnsPerBot = args.smoke ? 1 : args.roundsPerBot > 0 ? args.roundsPerBot : Infinity;
    const breakerStartIdx = breaker.events.length;
    let tierStoppedReason = "";

    const workerLoops = active.map((slot) => (async () => {
      const pk = profileKey(slot.profile);
      let dispatched = 0;
      let consecutiveBotErrors = 0;
      while (Date.now() < tierEnd && dispatched < turnsPerBot && !aborting && !hostRamTripped) {
        if (breaker.isGlobalTripped()) {
          tierStoppedReason = tierStoppedReason || breaker.globalTrippedReason;
          break;
        }
        if (breaker.isProfileTripped(pk)) {
          tierStoppedReason = tierStoppedReason || `profile_tripped:${pk}`;
          break;
        }
        const latestRow = sampler.rows[sampler.rows.length - 1];
        if (args.minFreeRamMb > 0 && latestRow?.sys_free && Number(latestRow.sys_free) < args.minFreeRamMb * 1024 * 1024) {
          hostRamTripped = true;
          tierStoppedReason = `host_free_ram_below_${args.minFreeRamMb}MB`;
          console.warn(`[stress] RAM fuse triggered during tier ${tier}: free=${bytesFmt(latestRow.sys_free)} < ${args.minFreeRamMb}MB`);
          break;
        }
        const task = taskPool[slot.taskCursor % taskPool.length];
        slot.taskCursor += 1;
        dispatched += 1;
        const res = await slot.runner.runTurn(task);
        const short = (res.replyPreview || "").replace(/\s+/g, " ").slice(0, 70);
        console.log(`[stress] ${slot.spec.id} [${slot.profile.runtime}] #${dispatched} → ${res.status}${res.errorCategory ? `(${res.errorCategory})` : ""} in ${(res.durationMs / 1000).toFixed(1)}s${short ? ` | …${short}` : ""}`);
        if (res.status === "done") {
          consecutiveBotErrors = 0;
          breaker.recordSuccess(pk);
        } else if (res.status === "error" || res.status === "send-failed" || res.status === "rejected" || res.status === "timeout" || res.status === "blocked") {
          consecutiveBotErrors += 1;
          const cat = res.errorCategory || classifyTurnError(res.replyPreview || res.status);
          const trip = breaker.recordFailure(pk, cat, res.errorDetail || res.replyPreview || res.status);
          if (trip.profileTripped) {
            console.warn(`[stress] circuit breaker tripped for profile ${pk}: ${breaker.trippedProfiles.get(pk)}`);
          }
          if (trip.globalTripped) {
            tierStoppedReason = breaker.globalTrippedReason;
            console.warn(`[stress] GLOBAL circuit breaker tripped: ${breaker.globalTrippedReason}`);
            break;
          }
          const delay = computeErrorBackoffMs(consecutiveBotErrors, {
            baseMs: args.errorBackoffBaseMs,
            maxMs: args.errorBackoffMaxMs,
            quotaCooldownMs: args.quotaCooldownMs,
            category: cat,
          });
          console.log(`[stress] ${slot.spec.id} backing off ${(delay / 1000).toFixed(1)}s (cat=${cat}, streak=${consecutiveBotErrors})`);
          await sleepInterruptible(
            delay,
            () => aborting || hostRamTripped || breaker.isGlobalTripped() || breaker.isProfileTripped(pk) || Date.now() >= tierEnd
          );
        }
      }
      return dispatched;
    })());

    await Promise.all(workerLoops);
    sampler.stop();
    await sleep(200);

    // Snapshot cumulative guard counters at the tier boundary.
    const m = (await api.metrics().catch(() => null))?.json ?? {};
    const guard = {
      turnsRejected: Number(m.turns?.rejected ?? 0),
      turnsTimedOut: Number(m.turns?.timedOut ?? 0),
      httpRejected: Number(m.http?.rejected ?? 0),
      httpTimedOut: Number(m.http?.timedOut ?? 0),
      rqOverflow: Number(m.runtimeQueues?.totalOverflowCount ?? 0),
      rqDropped: Number(m.runtimeQueues?.totalDroppedCount ?? 0),
      wsResync: Number(m.ws?.resyncEmittedTotal ?? 0),
    };
    tierResults.push({
      tier,
      perBot: active.map((slot) => ({ spec: slot.spec, profile: slot.profile, runner: slot.runner })),
      sampler,
      guard,
      breakerEvents: breaker.events.slice(breakerStartIdx),
      stoppedReason: tierStoppedReason || undefined,
    });
    if (tierIdx < args.tiers.length - 1 && args.tierCooldownSec > 0 && !aborting && !hostRamTripped && !breaker.isGlobalTripped()) {
      console.log(`[stress] cooling down ${args.tierCooldownSec}s before next tier…`);
      await sleep(args.tierCooldownSec * 1000);
    }
  }

  // 4. Final snapshot, teardown (verify leftovers), report
  const finalMetrics = (await api.metrics().catch(() => null))?.json ?? {};
  const daemonNotes = {};
  if (daemonLogPath && fs.existsSync(daemonLogPath)) {
    const log = fs.readFileSync(daemonLogPath, "utf8");
    daemonNotes.unrecognizedModel = (log.match(/unrecognized_model/g) || []).length;
  }
  if (daemonChild) {
    // stop sampler noise before kill: samplers already stopped
    await sleep(200);
  }
  const cleanupRes = await cleanup();
  const wallMs = Date.now() - startedWall;
  const thresholds = buildThresholds(args);
  const verdict = evaluatePass({
    args,
    tierResults,
    leftoverCli: cleanupRes.leftoverCli,
    thresholds,
  });
  const reportMd = renderReport({
    args,
    dataDir,
    port,
    tierResults,
    verdict,
    leftoverCli: cleanupRes.leftoverCli,
    cleanupNotes: cleanupRes.notes,
    wallMs,
    daemonNotes,
    thresholds,
  });
  fs.writeFileSync(path.join(runOutDir, "report.md"), reportMd, "utf8");
  fs.writeFileSync(path.join(runOutDir, "report.json"), JSON.stringify({
    args: {
      smoke: args.smoke, tiers: args.tiers, tierSeconds: args.tierSeconds, roundsPerBot: args.roundsPerBot,
      shortPrompts: args.shortPrompts, bots: args.bots,
      profiles: args.profiles, approvalPolicy: args.approvalPolicy,
      sampleIntervalSec: args.sampleIntervalSec, watchdogSec: args.watchdogSec, turnTimeoutSec: args.turnTimeoutSec,
      minFreeRamMb: args.minFreeRamMb, watchElectronPid: args.watchElectronPid,
      thresholds,
    },
    dataDir, port, wallMs, aborted: aborting, abortReason: aborting ? abortReason : undefined,
    tiers: tierResults.map((t) => ({
      tier: t.tier,
      stoppedReason: t.stoppedReason,
      breakerEvents: t.breakerEvents,
      perProfile: t.perBot.map((b) => ({
        botId: b.spec.id,
        runtime: b.profile.runtime,
        model: b.profile.model,
        effort: b.profile.effort,
        stats: b.runner.stats,
      })),
      peak: t.sampler.summarize(),
      guard: t.guard,
    })),
    finalMetrics, verdict, leftoverCli: cleanupRes.leftoverCli, cleanupNotes: cleanupRes.notes, daemonNotes,
  }, null, 2), "utf8");
  console.log("\n[stress] ===== REPORT =====");
  console.log(reportMd);
  console.log(`[stress] report files: ${runOutDir}/report.md, report.json, metrics.csv, samples.jsonl${daemonLogPath ? ", daemon.log" : ""}`);

  clearTimeout(watchdog);
  process.exit(verdict.pass ? 0 : 1);
}

main().catch(async (err) => {
  console.error(`[stress] fatal: ${err?.stack ?? err}`);
  await cleanup().catch(() => {});
  process.exit(2);
});
