import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AiAccountQuotaSnapshot, AiQuotaBucket } from "@haoagent/shared";
import { StdioJsonRpcClient } from "@haoagent/runtime";

const execFileAsync = promisify(execFile);

const AGY_USAGE_TIMEOUT_MS = 25_000;
const HTTP_QUOTA_TIMEOUT_MS = 10_000;
const CODEX_RPC_TIMEOUT_MS = 7_000;

function readJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function getString(obj: Record<string, unknown> | null | undefined, key: string): string | null {
  const val = obj?.[key];
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed || null;
}

function getObj(obj: Record<string, unknown> | null | undefined, key: string): Record<string, unknown> | null {
  const val = obj?.[key];
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function normalizeResetIso(raw: unknown): string | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof raw === "string" && raw.trim()) {
    const num = Number(raw.trim());
    if (Number.isFinite(num)) {
      const ms = num > 1e12 ? num : num * 1000;
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }
    const ms = Date.parse(raw.trim());
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  return null;
}

export function resolveAgyExecutable(binaryOverride?: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = binaryOverride?.trim();
  if (override) return override;
  if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const candidates = [
      path.join(localAppData, "agy", "bin", "agy.exe"),
      path.join(os.homedir(), ".local", "bin", "agy.exe"),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
  } else {
    const candidates = [
      path.join(os.homedir(), ".local", "bin", "agy"),
      "/usr/local/bin/agy",
      "/opt/homebrew/bin/agy",
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return "agy";
}

function shortenAntigravityGroupName(name: string): string {
  const lower = name.toLowerCase();
  if (lower.includes("gemini")) return "Gemini";
  if (lower.includes("claude") && lower.includes("gpt")) return "Claude / GPT";
  if (lower.includes("claude")) return "Claude";
  return name.trim();
}

function windowOrder(w: AiQuotaBucket["window"]): number {
  if (w === "5h") return 0;
  if (w === "weekly") return 1;
  if (w === "monthly") return 2;
  return 3;
}

/**
 * Parse JSON output from official `agy usage --output-format json`.
 */
export function parseAntigravityUsageJson(
  stdout: string,
  nowIso = new Date().toISOString()
): AiAccountQuotaSnapshot | null {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let parsed: Record<string, unknown>;
    try {
      const obj = JSON.parse(line) as unknown;
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
      parsed = obj as Record<string, unknown>;
    } catch {
      continue;
    }

    if (parsed.status !== "SUCCESS") continue;
    const command = getObj(parsed, "command");
    if (!command || command.name !== "usage") continue;
    const data = getObj(command, "data");
    const groups = Array.isArray(data?.groups) ? data.groups : [];

    const buckets: AiQuotaBucket[] = [];
    for (const rawGroup of groups) {
      if (!rawGroup || typeof rawGroup !== "object" || Array.isArray(rawGroup)) continue;
      const g = rawGroup as Record<string, unknown>;
      const groupName = getString(g, "name") ?? "Antigravity";
      const shortGroup = shortenAntigravityGroupName(groupName);
      const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
      const groupItems: AiQuotaBucket[] = [];
      for (const rawBucket of rawBuckets) {
        if (!rawBucket || typeof rawBucket !== "object" || Array.isArray(rawBucket)) continue;
        const b = rawBucket as Record<string, unknown>;
        if (b.disabled === true) continue;
        const id = getString(b, "id");
        const remainingFrac = typeof b.remaining_fraction === "number" && Number.isFinite(b.remaining_fraction)
          ? b.remaining_fraction
          : null;
        if (!id || remainingFrac === null) continue;
        const rawWindow = getString(b, "window");
        const window: AiQuotaBucket["window"] =
          rawWindow === "5h" ? "5h" : rawWindow === "weekly" ? "weekly" : "other";
        const windowTag = window === "5h" ? "5h" : window === "weekly" ? "周" : getString(b, "name") ?? "限额";
        const remainingPercent = Number(clampPercent(remainingFrac * 100).toFixed(1));
        const usedPercent = Math.round(clampPercent((1 - remainingFrac) * 100));
        groupItems.push({
          id,
          label: `${shortGroup} ${windowTag}`,
          group: shortGroup,
          window,
          usedPercent,
          remainingPercent,
          resetsAt: normalizeResetIso(b.reset_time),
          description: getString(b, "description"),
        });
      }
      groupItems.sort((a, b) => windowOrder(a.window) - windowOrder(b.window));
      buckets.push(...groupItems);
    }

    return {
      status: buckets.length > 0 ? "ok" : "unavailable",
      source: "cli",
      buckets,
      error: buckets.length > 0 ? null : "未返回可用的额度数据",
      updatedAt: nowIso,
    };
  }
  return null;
}

export async function fetchAntigravityQuota(
  binaryOverride?: string,
  nowIso = new Date().toISOString()
): Promise<AiAccountQuotaSnapshot> {
  const bin = resolveAgyExecutable(binaryOverride);
  try {
    const { stdout, stderr } = await execFileAsync(bin, ["usage", "--output-format", "json"], {
      timeout: AGY_USAGE_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 512 * 1024,
      env: {
        ...process.env,
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      },
    });
    const parsed = parseAntigravityUsageJson(stdout, nowIso);
    if (parsed) return parsed;
    const errText = (stderr || stdout || "").trim().slice(0, 220);
    return {
      status: "unavailable",
      source: "cli",
      buckets: [],
      error: errText || "agy CLI 未返回可解析的额度 JSON",
      updatedAt: nowIso,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/ENOENT|not recognized|cannot find/i.test(msg)) {
      return {
        status: "unavailable",
        source: "cli",
        buckets: [],
        error: "未检测到 agy CLI，安装后即可查看 Antigravity 5h / 周额度",
        updatedAt: nowIso,
      };
    }
    return {
      status: "error",
      source: "cli",
      buckets: [],
      error: `查询 Antigravity 额度失败：${msg.slice(0, 180)}`,
      updatedAt: nowIso,
    };
  }
}

function buildWindowBucket(
  id: string,
  label: string,
  window: AiQuotaBucket["window"],
  usedPercentRaw: unknown,
  resetsAtRaw: unknown
): AiQuotaBucket | null {
  if (typeof usedPercentRaw !== "number" || !Number.isFinite(usedPercentRaw)) return null;
  const usedPercent = Math.round(clampPercent(usedPercentRaw));
  const remainingPercent = Number(clampPercent(100 - usedPercentRaw).toFixed(1));
  return {
    id,
    label,
    window,
    usedPercent,
    remainingPercent,
    resetsAt: normalizeResetIso(resetsAtRaw),
  };
}

/**
 * Parse Claude OAuth usage API response (`GET https://api.anthropic.com/api/oauth/usage`).
 */
export function parseClaudeUsageJson(
  payload: Record<string, unknown>,
  nowIso = new Date().toISOString()
): AiAccountQuotaSnapshot {
  const buckets: AiQuotaBucket[] = [];
  const fiveHour = getObj(payload, "five_hour");
  const sevenDay = getObj(payload, "seven_day");

  const b5h = buildWindowBucket(
    "claude-5h",
    "5h 限额",
    "5h",
    fiveHour?.utilization ?? fiveHour?.used_percentage,
    fiveHour?.resets_at
  );
  if (b5h) buckets.push(b5h);

  const b7d = buildWindowBucket(
    "claude-weekly",
    "周限额",
    "weekly",
    sevenDay?.utilization ?? sevenDay?.used_percentage,
    sevenDay?.resets_at
  );
  if (b7d) buckets.push(b7d);

  return {
    status: buckets.length > 0 ? "ok" : "unavailable",
    source: "api",
    buckets,
    error: buckets.length > 0 ? null : "未返回 Claude 周期额度字段",
    updatedAt: nowIso,
  };
}

export async function fetchClaudeQuota(
  claudeConfigDir: string,
  nowIso = new Date().toISOString()
): Promise<AiAccountQuotaSnapshot> {
  const creds = readJsonObject(path.join(claudeConfigDir, ".credentials.json"));
  const oauth = getObj(creds, "claudeAiOauth");
  const accessToken = getString(oauth, "accessToken");
  if (!accessToken) {
    return {
      status: "unavailable",
      source: "api",
      buckets: [],
      error: "未检测到本地 Claude OAuth 凭证（仅官方订阅账号支持额度查询）",
      updatedAt: nowIso,
    };
  }

  try {
    const res = await fetch("https://api.anthropic.com/api/oauth/usage", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "anthropic-beta": "oauth-2025-04-20",
        "User-Agent": "claude-code/2.1.0",
      },
      signal: AbortSignal.timeout(HTTP_QUOTA_TIMEOUT_MS),
    });
    if (!res.ok) {
      const hint =
        res.status === 401 || res.status === 403
          ? "登录凭证已过期或权限不足，请重新登录"
          : res.status === 429
            ? "额度查询触发限流，请稍后再试"
            : `HTTP ${res.status}`;
      return {
        status: "error",
        source: "api",
        buckets: [],
        error: `Claude 额度查询失败：${hint}`,
        updatedAt: nowIso,
      };
    }
    const json = (await res.json()) as Record<string, unknown>;
    return parseClaudeUsageJson(json, nowIso);
  } catch (err) {
    return {
      status: "error",
      source: "api",
      buckets: [],
      error: `Claude 额度查询失败：${err instanceof Error ? err.message : String(err)}`,
      updatedAt: nowIso,
    };
  }
}

/**
 * Parse Codex usage payload from either `codex app-server` (`account/rateLimits/read`)
 * or `GET https://chatgpt.com/backend-api/wham/usage`.
 */
export function parseCodexUsageJson(
  payload: Record<string, unknown>,
  source: "cli" | "api",
  nowIso = new Date().toISOString()
): AiAccountQuotaSnapshot {
  const buckets: AiQuotaBucket[] = [];
  const rateLimits = getObj(payload, "rateLimits") ?? getObj(payload, "rate_limit") ?? payload;
  const primary = getObj(rateLimits, "primary") ?? getObj(rateLimits, "primary_window");
  const secondary = getObj(rateLimits, "secondary") ?? getObj(rateLimits, "secondary_window");
  const planType =
    getString(rateLimits, "planType") ??
    getString(payload, "plan_type") ??
    getString(payload, "planType");

  const classifyWindow = (
    win: Record<string, unknown> | null,
    fallback: "5h" | "weekly"
  ): { id: string; label: string; window: AiQuotaBucket["window"] } => {
    const mins =
      typeof win?.windowDurationMins === "number"
        ? win.windowDurationMins
        : typeof win?.limit_window_seconds === "number"
          ? Math.round(win.limit_window_seconds / 60)
          : null;
    if (mins !== null && mins >= 24 * 60) {
      return { id: "codex-weekly", label: "周限额", window: "weekly" };
    }
    if (mins !== null && mins > 0) {
      const hrs = Math.round(mins / 60);
      return { id: "codex-5h", label: `${hrs}h 限额`, window: "5h" };
    }
    return fallback === "5h"
      ? { id: "codex-5h", label: "5h 限额", window: "5h" }
      : { id: "codex-weekly", label: "周限额", window: "weekly" };
  };

  if (primary) {
    const meta = classifyWindow(primary, "5h");
    const bucket = buildWindowBucket(
      meta.id,
      meta.label,
      meta.window,
      primary.usedPercent ?? primary.used_percent,
      primary.resetsAt ?? primary.reset_at
    );
    if (bucket) buckets.push(bucket);
  }
  if (secondary) {
    const meta = classifyWindow(secondary, "weekly");
    const bucket = buildWindowBucket(
      meta.id,
      meta.label,
      meta.window,
      secondary.usedPercent ?? secondary.used_percent,
      secondary.resetsAt ?? secondary.reset_at
    );
    if (bucket && !buckets.some((b) => b.id === bucket.id)) buckets.push(bucket);
  }

  buckets.sort((a, b) => windowOrder(a.window) - windowOrder(b.window));

  return {
    status: buckets.length > 0 ? "ok" : "unavailable",
    source,
    buckets,
    planType,
    error: buckets.length > 0 ? null : "未返回 Codex 周期额度数据",
    updatedAt: nowIso,
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    timer.unref?.();
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function fetchCodexQuotaViaCli(
  codexHomeDir: string,
  binaryOverride?: string,
  nowIso = new Date().toISOString()
): Promise<AiAccountQuotaSnapshot | null> {
  const bin = binaryOverride?.trim() || "codex";
  const rpc = new StdioJsonRpcClient(bin, ["app-server"], {
    cwd: process.cwd(),
    env: { CODEX_HOME: codexHomeDir },
  });
  try {
    rpc.start();
    await withTimeout(
      rpc.request("initialize", { clientInfo: { name: "haoAgent-quota", version: "0.1.0" } }),
      4000
    );
    rpc.notify("initialized", {});
    const res = await withTimeout(
      rpc.request<Record<string, unknown>>("account/rateLimits/read", {}),
      CODEX_RPC_TIMEOUT_MS
    );
    if (!res || typeof res !== "object") return null;
    const parsed = parseCodexUsageJson(res, "cli", nowIso);
    return parsed.status === "ok" ? parsed : null;
  } catch {
    return null;
  } finally {
    rpc.close();
  }
}

export async function fetchCodexQuota(
  codexHomeDir: string,
  binaryOverride?: string,
  nowIso = new Date().toISOString()
): Promise<AiAccountQuotaSnapshot> {
  const auth = readJsonObject(path.join(codexHomeDir, "auth.json"));
  const tokens = getObj(auth, "tokens");
  if (!tokens) {
    return {
      status: "unavailable",
      source: "cli",
      buckets: [],
      error: "仅 ChatGPT 官方登录账号支持额度查询（API Key 模式无周期限额）",
      updatedAt: nowIso,
    };
  }

  // Primary: official `codex app-server` JSON-RPC `account/rateLimits/read`
  const viaCli = await fetchCodexQuotaViaCli(codexHomeDir, binaryOverride, nowIso);
  if (viaCli) return viaCli;

  // Fallback: read-only ChatGPT usage endpoint
  const accessToken = getString(tokens, "access_token") ?? getString(tokens, "accessToken");
  const accountId = getString(tokens, "account_id") ?? getString(tokens, "accountId");
  if (!accessToken) {
    return {
      status: "unavailable",
      source: "api",
      buckets: [],
      error: "缺少 Codex OAuth access_token，请重新登录",
      updatedAt: nowIso,
    };
  }

  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    };
    if (accountId) headers["ChatGPT-Account-Id"] = accountId;
    const res = await fetch("https://chatgpt.com/backend-api/wham/usage", {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(HTTP_QUOTA_TIMEOUT_MS),
    });
    if (!res.ok) {
      const hint =
        res.status === 401 || res.status === 403
          ? "登录凭证已过期，请重新登录"
          : res.status === 429
            ? "额度查询触发限流，请稍后再试"
            : `HTTP ${res.status}`;
      return {
        status: "error",
        source: "api",
        buckets: [],
        error: `Codex 额度查询失败：${hint}`,
        updatedAt: nowIso,
      };
    }
    const json = (await res.json()) as Record<string, unknown>;
    return parseCodexUsageJson(json, "api", nowIso);
  } catch (err) {
    return {
      status: "error",
      source: "api",
      buckets: [],
      error: `Codex 额度查询失败：${err instanceof Error ? err.message : String(err)}`,
      updatedAt: nowIso,
    };
  }
}
