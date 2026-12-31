import { execFile, spawn, type ChildProcess } from "node:child_process";
import type {
  GitHostAccount,
  GitHostLoginEvent,
  GitHostLoginMode,
  GitHostState,
  GitHostStatus,
} from "@haoagent/shared";
import { CodedError } from "@haoagent/shared";
import { killProcessTreeBestEffort } from "./git-exec.js";
import { readFailure } from "./github-read.js";

export const GITHUB_HOST = "github.com";
export const GITHUB_DEVICE_URL = "https://github.com/login/device";
export const GITHUB_REQUIRED_SCOPES = ["repo"] as const;
export const GITHUB_RECOMMENDED_SCOPES = ["workflow", "read:org"] as const;
export const GITHUB_REFRESH_SCOPES = "repo,workflow,read:org";
export const GIT_HOST_CACHE_TTL_MS = 5 * 60 * 1000;
export const GIT_HOST_LOGIN_TIMEOUT_MS = 10 * 60 * 1000;

const GH_EXEC_TIMEOUT_MS = 15_000;
const GH_EXEC_MAX_BUFFER = 1024 * 1024;
const MAX_MESSAGE_LENGTH = 500;
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const GH_TOKEN_RE = /\b(?:gh[opusr]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+)\b/g;
const GH_VERSION_RE = /gh version\s+([^\s]+)/i;
const DEVICE_CODE_RE = /one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})/i;
const DEVICE_URL_RE = /https:\/\/github\.com\/login\/device\b/i;
const REAUTH_PROMPT_RE = /already logged in|re-authenticate/i;
const ENV_OR_FINE_GRAINED_RE = /GH_TOKEN|GITHUB_TOKEN|fine[-_ ]?grained|github_pat/i;

export interface GhExecOutput {
  stdout: string;
  stderr: string;
  code: number | null;
  errorCode?: string;
  killed?: boolean;
  message?: string;
}

export type GhExecFn = (
  args: string[],
  options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv; windowsHide: boolean }
) => Promise<GhExecOutput>;

export type GhSpawnFn = (
  command: string,
  args: string[],
  options: {
    windowsHide: boolean;
    detached: boolean;
    stdio: ["pipe", "pipe", "pipe"];
    env: NodeJS.ProcessEnv;
  }
) => ChildProcess;

export interface GitHostServiceOptions {
  exec?: GhExecFn;
  spawn?: GhSpawnFn;
  now?: () => number;
  cacheTtlMs?: number;
  loginTimeoutMs?: number;
  platform?: NodeJS.Platform;
  baseEnv?: NodeJS.ProcessEnv;
  killProcessTree?: (child: ChildProcess) => void;
}

export interface GitHostService {
  detectGitHubStatus(options?: { refresh?: boolean }): Promise<GitHostStatus>;
  clearCache(): void;
  isLoginInProgress(): boolean;
  startGitHubLogin(
    mode: GitHostLoginMode,
    onEvent: (event: GitHostLoginEvent) => void
  ): Promise<void>;
  cancelLogin(): boolean;
  dispose(): void;
}

export function buildGhStatusEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
  };
}

/**
 * Returns a cross-platform no-op command for `BROWSER` so `gh auth login --web`
 * never launches a second browser window alongside the PromptCard button.
 */
export function getNoOpBrowserCommand(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "cmd /c rem" : "true";
}

export function buildGhLoginEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  const noOpBrowser = getNoOpBrowserCommand(platform);
  return {
    ...baseEnv,
    GH_NO_UPDATE_NOTIFIER: "1",
    // Set both GH_BROWSER (highest precedence in gh) and BROWSER so gh config
    // browser or an existing GH_BROWSER env var cannot launch a duplicate window.
    GH_BROWSER: noOpBrowser,
    BROWSER: noOpBrowser,
  };
}

export function buildGhLoginArgs(mode: GitHostLoginMode): string[] {
  if (mode === "refresh-scopes") {
    return ["auth", "refresh", "--hostname", GITHUB_HOST, "-s", GITHUB_REFRESH_SCOPES];
  }
  return ["auth", "login", "--hostname", GITHUB_HOST, "--web", "--git-protocol", "https"];
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

export function redactGitHubTokens(raw: string): string {
  const cleaned = stripAnsi(raw)
    .replace(GH_TOKEN_RE, "[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= MAX_MESSAGE_LENGTH) return cleaned;
  return `${cleaned.slice(0, MAX_MESSAGE_LENGTH - 1)}…`;
}

function defaultGhExec(
  args: string[],
  options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv; windowsHide: boolean }
): Promise<GhExecOutput> {
  return new Promise((resolve) => {
    execFile(
      "gh",
      args,
      {
        windowsHide: options.windowsHide,
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        env: options.env,
      },
      (err, stdout, stderr) => {
        const out = typeof stdout === "string" ? stdout : String(stdout ?? "");
        const errOut = typeof stderr === "string" ? stderr : String(stderr ?? "");
        if (!err) {
          resolve({ stdout: out, stderr: errOut, code: 0 });
          return;
        }
        const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
        const numericCode = typeof e.code === "number" ? e.code : null;
        const stringCode = typeof e.code === "string" ? e.code : undefined;
        resolve({
          stdout: out,
          stderr: errOut,
          code: numericCode,
          errorCode: stringCode,
          killed: Boolean(e.killed),
          message: e.message,
        });
      }
    );
  });
}

function defaultGhSpawn(
  command: string,
  args: string[],
  options: {
    windowsHide: boolean;
    detached: boolean;
    stdio: ["pipe", "pipe", "pipe"];
    env: NodeJS.ProcessEnv;
  }
): ChildProcess {
  return spawn(command, args, options);
}

const WHITESPACE_RE = /\s/;

function trimScopeEdges(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end) {
    const c = value[start]!;
    if (c !== "'" && c !== '"' && !WHITESPACE_RE.test(c)) break;
    start += 1;
  }
  while (end > start) {
    const c = value[end - 1]!;
    if (c !== "'" && c !== '"' && !WHITESPACE_RE.test(c)) break;
    end -= 1;
  }
  return value.slice(start, end);
}

export function parseScopes(raw: unknown): string[] {
  const items: string[] = Array.isArray(raw)
    ? raw.map((v) => String(v))
    : typeof raw === "string"
      ? raw.split(",")
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    // Linear-time edge trim: `/^['"\s]+|['"\s]+$/g` suffers polynomial
    // backtracking on long quote/whitespace runs.
    const cleaned = trimScopeEdges(item).trim();
    if (!cleaned || cleaned.toLowerCase() === "none") continue;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

function parseGhVersion(stdout: string, stderr: string): string | undefined {
  const match = GH_VERSION_RE.exec(stripAnsi(`${stdout}\n${stderr}`));
  return match?.[1];
}

function isFineGrainedOrEnvTokenSource(tokenSource?: string, rawHint?: string): boolean {
  if (tokenSource && ENV_OR_FINE_GRAINED_RE.test(tokenSource)) return true;
  if (rawHint && /GH_TOKEN|GITHUB_TOKEN|github_pat_|fine[-_ ]?grained/i.test(rawHint)) return true;
  return false;
}

function mapFailureToState(reason: string): GitHostState {
  const code = readFailure(reason).code;
  if (code === "login") return "logged_out";
  if (code === "offline") return "offline";
  if (code === "rate") return "rate";
  if (/not logged|no github hosts|auth login|to get started|token\b.*\b(?:invalid|expired)|failed to log in/i.test(reason)) {
    return "logged_out";
  }
  return "unknown";
}

interface RawJsonHostEntry {
  state?: unknown;
  active?: unknown;
  host?: unknown;
  login?: unknown;
  tokenSource?: unknown;
  scopes?: unknown;
  error?: unknown;
}

export interface ParsedAuthStatus {
  accounts: GitHostAccount[];
  errorHint?: string;
}

export function parseGhAuthStatusJson(
  stdout: string,
  host: string = GITHUB_HOST
): ParsedAuthStatus | null {
  const trimmed = stripAnsi(stdout).trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || !("hosts" in parsed)) return null;
  const hosts = (parsed as { hosts?: unknown }).hosts;
  if (!hosts || typeof hosts !== "object" || Array.isArray(hosts)) return null;

  const entriesRaw = (hosts as Record<string, unknown>)[host];
  if (entriesRaw === undefined) {
    return { accounts: [] };
  }
  if (!Array.isArray(entriesRaw)) return null;

  const accounts: GitHostAccount[] = [];
  const errors: string[] = [];
  for (const item of entriesRaw) {
    if (!item || typeof item !== "object") continue;
    const entry = item as RawJsonHostEntry;
    const entryState = typeof entry.state === "string" ? entry.state.toLowerCase() : undefined;
    if (entryState && entryState !== "success") {
      if (typeof entry.error === "string" && entry.error.trim()) {
        errors.push(entry.error.trim());
      } else {
        errors.push(entryState);
      }
      continue;
    }
    const login = typeof entry.login === "string" ? entry.login.trim() : "";
    if (!login) continue;
    const entryHost = typeof entry.host === "string" && entry.host.trim() ? entry.host.trim() : host;
    const tokenSource = typeof entry.tokenSource === "string" && entry.tokenSource.trim()
      ? entry.tokenSource.trim()
      : undefined;
    accounts.push({
      host: entryHost,
      login,
      active: Boolean(entry.active),
      scopes: parseScopes(entry.scopes),
      ...(tokenSource ? { tokenSource } : {}),
    });
  }

  if (accounts.length === 1 && !accounts[0]!.active) {
    accounts[0]!.active = true;
  }

  return {
    accounts,
    ...(errors.length > 0 ? { errorHint: errors.join("; ") } : {}),
  };
}

export function parseGhAuthStatusText(
  combinedOutput: string,
  host: string = GITHUB_HOST
): GitHostAccount[] {
  const escapedHost = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const headerRe = new RegExp(
    `Logged in to\\s+${escapedHost}\\s+(?:account|as)\\s+([^\\s(,]+)(?:\\s*\\(([^)]+)\\))?`,
    "i"
  );
  const lines = stripAnsi(combinedOutput).split(/\r?\n/);
  const accounts: Array<GitHostAccount & { hasExplicitActive: boolean }> = [];
  let current: (GitHostAccount & { hasExplicitActive: boolean }) | null = null;

  for (const line of lines) {
    const headerMatch = headerRe.exec(line);
    if (headerMatch) {
      const login = headerMatch[1]!.replace(/[,:;]+$/, "");
      const parenSource = headerMatch[2]?.trim();
      const tokenSource = parenSource && !/hosts\.yml$/i.test(parenSource) ? parenSource : undefined;
      current = {
        host,
        login,
        active: false,
        scopes: [],
        ...(tokenSource ? { tokenSource } : {}),
        hasExplicitActive: false,
      };
      accounts.push(current);
      continue;
    }

    if (!current) continue;

    const activeMatch = /Active account:\s*(true|false)/i.exec(line);
    if (activeMatch) {
      current.active = activeMatch[1]!.toLowerCase() === "true";
      current.hasExplicitActive = true;
      continue;
    }

    const scopesMatch = /Token scopes:\s*(.+)$/i.exec(line);
    if (scopesMatch) {
      current.scopes = parseScopes(scopesMatch[1]!);
      continue;
    }

    const tokenMatch = /Token:\s*(.+)$/i.exec(line);
    if (tokenMatch) {
      const rawToken = tokenMatch[1]!.trim();
      if (/github_pat_/i.test(rawToken)) current.tokenSource = "fine-grained";
      else if (/GH_TOKEN/i.test(rawToken)) current.tokenSource = "GH_TOKEN";
      else if (/GITHUB_TOKEN/i.test(rawToken)) current.tokenSource = "GITHUB_TOKEN";
    }
  }

  if (accounts.length > 0 && !accounts.some((a) => a.hasExplicitActive)) {
    accounts[0]!.active = true;
  } else if (accounts.length === 1 && !accounts[0]!.active) {
    accounts[0]!.active = true;
  }

  return accounts.map(({ hasExplicitActive: _drop, ...account }) => account);
}

function buildStatusFromAccounts(
  accounts: GitHostAccount[],
  cliVersion: string | undefined,
  checkedAt: string,
  rawCombined: string,
  errorHint?: string
): GitHostStatus {
  const activeAccount = accounts.find((a) => a.active) ?? accounts[0];
  if (!activeAccount) {
    const reason = [errorHint, rawCombined].filter(Boolean).join(" ");
    const state = mapFailureToState(reason);
    const message = reason ? redactGitHubTokens(reason) : undefined;
    return {
      provider: "github",
      state,
      ...(cliVersion ? { cliVersion } : {}),
      accounts: [],
      missingScopes: [],
      checkedAt,
      ...(message ? { message } : {}),
    };
  }

  const missingScopes =
    activeAccount.scopes.length === 0 && isFineGrainedOrEnvTokenSource(activeAccount.tokenSource)
      ? []
      : GITHUB_REQUIRED_SCOPES.filter((scope) => !activeAccount.scopes.includes(scope));

  return {
    provider: "github",
    state: missingScopes.length > 0 ? "missing_scopes" : "connected",
    ...(cliVersion ? { cliVersion } : {}),
    accounts,
    missingScopes,
    checkedAt,
  };
}

function isUnknownFlagOutput(output: string): boolean {
  return /unknown flag|unknown shorthand flag|accepts .*arg/i.test(output);
}

export function createGitHostService(options: GitHostServiceOptions = {}): GitHostService {
  const exec = options.exec ?? defaultGhExec;
  const spawnFn = options.spawn ?? defaultGhSpawn;
  const now = options.now ?? (() => Date.now());
  const cacheTtlMs = options.cacheTtlMs ?? GIT_HOST_CACHE_TTL_MS;
  const loginTimeoutMs = options.loginTimeoutMs ?? GIT_HOST_LOGIN_TIMEOUT_MS;
  const platform = options.platform ?? process.platform;
  const baseEnv = options.baseEnv ?? process.env;
  const killTree = options.killProcessTree ?? killProcessTreeBestEffort;

  let cachedStatus: GitHostStatus | null = null;
  let cachedAtMs = 0;
  let inFlight: Promise<GitHostStatus> | null = null;
  let activeLogin: {
    child: ChildProcess;
    cancel: () => void;
  } | null = null;

  async function runDetection(): Promise<GitHostStatus> {
    const checkedAt = new Date(now()).toISOString();
    const env = buildGhStatusEnv(baseEnv);

    const versionRes = await exec(["--version"], {
      timeout: GH_EXEC_TIMEOUT_MS,
      maxBuffer: GH_EXEC_MAX_BUFFER,
      env,
      windowsHide: true,
    });

    if (
      versionRes.errorCode === "ENOENT" ||
      (versionRes.code !== 0 && /\bENOENT\b/i.test([versionRes.message, versionRes.stderr].filter(Boolean).join(" ")))
    ) {
      return {
        provider: "github",
        state: "not_installed",
        accounts: [],
        missingScopes: [],
        checkedAt,
      };
    }

    if (versionRes.code !== 0) {
      const reason = versionRes.killed
        ? "timeout"
        : [versionRes.errorCode, versionRes.stderr, versionRes.stdout, versionRes.message].filter(Boolean).join(" ");
      return {
        provider: "github",
        state: mapFailureToState(reason),
        accounts: [],
        missingScopes: [],
        checkedAt,
        ...(reason ? { message: redactGitHubTokens(reason) } : {}),
      };
    }

    const cliVersion = parseGhVersion(versionRes.stdout, versionRes.stderr);

    const jsonRes = await exec(["auth", "status", "--hostname", GITHUB_HOST, "--json", "hosts"], {
      timeout: GH_EXEC_TIMEOUT_MS,
      maxBuffer: GH_EXEC_MAX_BUFFER,
      env,
      windowsHide: true,
    });
    const jsonCombined = [jsonRes.stdout, jsonRes.stderr, jsonRes.message].filter(Boolean).join("\n");

    if (!isUnknownFlagOutput(jsonCombined)) {
      const parsedJson = parseGhAuthStatusJson(jsonRes.stdout, GITHUB_HOST);
      if (parsedJson) {
        return buildStatusFromAccounts(
          parsedJson.accounts,
          cliVersion,
          checkedAt,
          jsonCombined,
          parsedJson.errorHint
        );
      }
      if (jsonRes.killed) {
        return {
          provider: "github",
          state: "offline",
          ...(cliVersion ? { cliVersion } : {}),
          accounts: [],
          missingScopes: [],
          checkedAt,
          message: "timeout",
        };
      }
    }

    const textRes = await exec(["auth", "status", "--hostname", GITHUB_HOST], {
      timeout: GH_EXEC_TIMEOUT_MS,
      maxBuffer: GH_EXEC_MAX_BUFFER,
      env,
      windowsHide: true,
    });
    const textCombined = [textRes.stdout, textRes.stderr].filter(Boolean).join("\n");
    const fallbackReason = textRes.killed
      ? "timeout"
      : [textCombined, textRes.errorCode, textRes.message].filter(Boolean).join(" ");

    const textAccounts = parseGhAuthStatusText(textCombined, GITHUB_HOST);
    return buildStatusFromAccounts(textAccounts, cliVersion, checkedAt, fallbackReason);
  }

  function detectGitHubStatus(opts?: { refresh?: boolean }): Promise<GitHostStatus> {
    const refresh = Boolean(opts?.refresh);
    if (!refresh && cachedStatus && now() - cachedAtMs < cacheTtlMs) {
      return Promise.resolve(cachedStatus);
    }
    if (inFlight) {
      return inFlight;
    }
    inFlight = runDetection()
      .then((status) => {
        cachedStatus = status;
        cachedAtMs = now();
        return status;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }

  function clearCache(): void {
    cachedStatus = null;
    cachedAtMs = 0;
  }

  function isLoginInProgress(): boolean {
    return activeLogin !== null;
  }

  function cancelLogin(): boolean {
    if (!activeLogin) return false;
    activeLogin.cancel();
    return true;
  }

  function startGitHubLogin(
    mode: GitHostLoginMode,
    onEvent: (event: GitHostLoginEvent) => void
  ): Promise<void> {
    if (activeLogin) {
      throw new CodedError("server.gitHostLoginInProgress", undefined, 409);
    }

    const args = buildGhLoginArgs(mode);
    const env = buildGhLoginEnv(baseEnv, platform);

    return new Promise<void>((resolve) => {
      let settled = false;
      let cancelled = false;
      let timedOut = false;
      let sentCode = false;
      let sentEnterForCode = false;
      let sentReauthConfirm = false;
      let detectedUrl = GITHUB_DEVICE_URL;
      let outputBuffer = "";
      let child: ChildProcess;

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (activeLogin?.child === child) {
          activeLogin = null;
        }
        try {
          if (child.stdin && !child.stdin.destroyed) {
            child.stdin.destroy();
          }
        } catch {
          // ignore cleanup errors
        }
        resolve();
      };

      try {
        child = spawnFn("gh", args, {
          windowsHide: true,
          detached: platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"],
          env,
        });
      } catch (err) {
        const message = err instanceof Error ? redactGitHubTokens(err.message) : "Failed to launch GitHub CLI";
        onEvent({ type: "error", message });
        resolve();
        return;
      }

      // Guard against async EPIPE / ERR_STREAM_DESTROYED if gh exits during stdin writes.
      child.stdin?.on("error", () => {});

      const timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killTree(child);
        onEvent({ type: "error", message: "GitHub sign-in timed out" });
        finish();
      }, loginTimeoutMs);
      timer.unref?.();

      activeLogin = {
        child,
        cancel: () => {
          if (settled || cancelled) return;
          cancelled = true;
          clearTimeout(timer);
          killTree(child);
          finish();
        },
      };

      const writeInput = (text: string) => {
        try {
          if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
            child.stdin.write(text);
          }
        } catch {
          // ignore closed stdin pipe
        }
      };

      const handleChunk = (chunk: Buffer | string) => {
        if (settled || cancelled) return;
        const text = stripAnsi(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
        outputBuffer = (outputBuffer + text).slice(-8192);

        if (!sentReauthConfirm && REAUTH_PROMPT_RE.test(outputBuffer)) {
          sentReauthConfirm = true;
          writeInput("Y\n");
        }

        const urlMatch = DEVICE_URL_RE.exec(outputBuffer);
        if (urlMatch) {
          detectedUrl = urlMatch[0];
        }

        if (!sentCode) {
          const codeMatch = DEVICE_CODE_RE.exec(outputBuffer);
          if (codeMatch) {
            sentCode = true;
            onEvent({
              type: "code",
              code: codeMatch[1]!.toUpperCase(),
              url: detectedUrl,
            });
            if (!sentEnterForCode) {
              sentEnterForCode = true;
              writeInput("\n");
            }
          }
        }
      };

      child.stdout?.on("data", handleChunk);
      child.stderr?.on("data", handleChunk);

      child.once("error", (err) => {
        if (settled || cancelled || timedOut) return;
        onEvent({ type: "error", message: redactGitHubTokens(err.message) });
        finish();
      });

      child.once("close", (code) => {
        if (settled || cancelled || timedOut) return;
        clearTimeout(timer);
        if (code === 0) {
          clearCache();
          detectGitHubStatus({ refresh: true })
            .then((status) => {
              if (!settled && !cancelled) {
                onEvent({ type: "done", status });
              }
            })
            .catch((err) => {
              if (!settled && !cancelled) {
                onEvent({
                  type: "error",
                  message: err instanceof Error ? redactGitHubTokens(err.message) : "Failed to verify GitHub status",
                });
              }
            })
            .finally(() => finish());
          return;
        }
        const summary = redactGitHubTokens(outputBuffer);
        onEvent({
          type: "error",
          message: summary || `GitHub CLI exited with code ${code ?? "unknown"}`,
        });
        finish();
      });
    });
  }

  function dispose(): void {
    cancelLogin();
  }

  return {
    detectGitHubStatus,
    clearCache,
    isLoginInProgress,
    startGitHubLogin,
    cancelLogin,
    dispose,
  };
}
