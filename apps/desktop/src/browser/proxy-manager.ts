import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_BROWSER_PROXY,
  type BrowserProxyAuthFailedEvent,
  type BrowserProxyRuleConfig,
  type BrowserProxyTestResult,
} from "@haoagent/shared";

const DEFAULT_PROXY_TEST_URL = "https://www.bing.com/favicon.ico";
const MAX_PROXY_AUTH_RETRIES = 2;

export interface ElectronProxyConfigLike {
  mode: "system" | "direct" | "pac_script" | "fixed_servers";
  proxyRules?: string;
  proxyBypassRules?: string;
  pacScript?: string;
}

export function formatProxyHost(rawHost: string): string {
  const host = rawHost.trim().replace(/^\[/, "").replace(/\]$/, "");
  if (!host) return "";
  // Wrap IPv6 literals in brackets
  return host.includes(":") ? `[${host}]` : host;
}

export function isValidProxyHost(rawHost: string): boolean {
  const host = rawHost.trim().replace(/^\[/, "").replace(/\]$/, "");
  if (!host || host.length > 255) return false;
  if (/[\s;,'"/\\<>@]/.test(host)) return false;
  return /^[a-zA-Z0-9._:-]+$/.test(host);
}

export function isValidProxyPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function toElectronProxyConfig(
  cfg: BrowserProxyRuleConfig,
  remoteSocksPort?: number
): { ok: true; config: ElectronProxyConfigLike } | { ok: false; error: string } {
  switch (cfg.mode) {
    case "direct":
      return { ok: true, config: { mode: "direct" } };
    case "pac": {
      const pacUrl = (cfg.pacUrl || "").trim();
      if (!pacUrl) {
        return { ok: false, error: "PAC script URL is required" };
      }
      try {
        const parsed = new URL(pacUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          return { ok: false, error: "PAC script URL must use http:// or https://" };
        }
      } catch {
        return { ok: false, error: "Invalid PAC script URL" };
      }
      return { ok: true, config: { mode: "pac_script", pacScript: pacUrl } };
    }
    case "remote-workspace": {
      if (typeof remoteSocksPort === "number" && isValidProxyPort(remoteSocksPort)) {
        return {
          ok: true,
          config: {
            mode: "fixed_servers",
            proxyRules: `socks5://127.0.0.1:${remoteSocksPort}`,
            proxyBypassRules: cfg.bypassRules || "<local>",
          },
        };
      }
      // Graceful fallback to system proxy if no active SSH dynamic SOCKS tunnel exists yet.
      return { ok: true, config: { mode: "system" } };
    }
    case "custom": {
      if (!isValidProxyHost(cfg.host)) {
        return { ok: false, error: "Invalid proxy host" };
      }
      if (!isValidProxyPort(cfg.port)) {
        return { ok: false, error: "Proxy port must be between 1 and 65535" };
      }
      const formattedHost = formatProxyHost(cfg.host);
      const scheme =
        cfg.protocol === "socks5" ||
        cfg.protocol === "socks4" ||
        cfg.protocol === "https"
          ? cfg.protocol
          : "http";
      // Note: Chromium's socks5:// resolves DNS on the remote proxy side by default (equivalent to socks5h://).
      const proxyRules = `${scheme}://${formattedHost}:${cfg.port}`;
      return {
        ok: true,
        config: {
          mode: "fixed_servers",
          proxyRules,
          proxyBypassRules: (cfg.bypassRules || "").trim() || "<local>",
        },
      };
    }
    case "system":
    default:
      return { ok: true, config: { mode: "system" } };
  }
}

export function resolveEffectiveProxyConfig(
  partition: string,
  globalCfg: BrowserProxyRuleConfig,
  overrides: Record<string, BrowserProxyRuleConfig>
): BrowserProxyRuleConfig {
  const override = overrides[partition];
  return override ? { ...DEFAULT_BROWSER_PROXY, ...override } : { ...DEFAULT_BROWSER_PROXY, ...globalCfg };
}

// ── Encrypted safeStorage proxy credential vault (main process only) ──

export interface SafeStorageLike {
  isEncryptionAvailable: () => boolean;
  encryptString: (plainText: string) => Buffer;
  decryptString: (encrypted: Buffer) => string;
}

export class ProxyCredentialVault {
  private readonly vaultPath: string;
  private readonly safeStorage: SafeStorageLike;
  private cache: Record<string, string> | null = null;

  constructor(vaultPath: string, safeStorage: SafeStorageLike) {
    this.vaultPath = vaultPath;
    this.safeStorage = safeStorage;
  }

  private loadRaw(): Record<string, string> {
    if (this.cache) return this.cache;
    try {
      const content = fs.readFileSync(this.vaultPath, "utf8");
      const parsed = JSON.parse(content) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const clean: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === "string" && v) clean[k] = v;
        }
        this.cache = clean;
        return clean;
      }
    } catch {
      // Missing or unreadable vault starts empty.
    }
    this.cache = {};
    return this.cache;
  }

  private persist(): void {
    const dir = path.dirname(this.vaultPath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.vaultPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.cache ?? {}, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, this.vaultPath);
  }

  hasSecret(partition: string): boolean {
    const raw = this.loadRaw();
    return Boolean(raw[partition]);
  }

  setPassword(partition: string, password: string): boolean {
    if (!this.safeStorage.isEncryptionAvailable()) {
      throw new Error("OS safeStorage encryption is unavailable");
    }
    const encrypted = this.safeStorage.encryptString(password).toString("base64");
    const raw = this.loadRaw();
    raw[partition] = encrypted;
    this.persist();
    return true;
  }

  getPassword(partition: string): string | null {
    const raw = this.loadRaw();
    const b64 = raw[partition];
    if (!b64) return null;
    if (!this.safeStorage.isEncryptionAvailable()) return null;
    try {
      return this.safeStorage.decryptString(Buffer.from(b64, "base64"));
    } catch {
      return null;
    }
  }

  deletePassword(partition: string): void {
    const raw = this.loadRaw();
    if (partition in raw) {
      delete raw[partition];
      this.persist();
    }
  }
}

// ── Runtime Proxy Manager State ──

export interface ManagedProxySessionLike {
  setProxy: (config: ElectronProxyConfigLike) => Promise<void>;
  closeAllConnections?: () => Promise<void>;
  clearHostResolverCache?: () => Promise<void>;
  resolveProxy?: (url: string) => Promise<string>;
}

let activeGlobalProxy: BrowserProxyRuleConfig = { ...DEFAULT_BROWSER_PROXY };
let activeProfileProxyOverrides: Record<string, BrowserProxyRuleConfig> = {};
let activeRemoteSocksPorts: Record<string, number> = {};
const managedSessionMap = new WeakMap<object, string>();
const partitionConfigCache = new Map<string, BrowserProxyRuleConfig>();
const tempProxyPasswordMap = new Map<string, string>();
const authRetryCounts = new Map<string, number>();
let proxyAuthFailedListener: ((event: BrowserProxyAuthFailedEvent) => void) | null = null;
let activeVault: ProxyCredentialVault | null = null;

export function setProxyCredentialVault(vault: ProxyCredentialVault | null): void {
  activeVault = vault;
}

export function setProxyAuthFailedListener(
  listener: ((event: BrowserProxyAuthFailedEvent) => void) | null
): void {
  proxyAuthFailedListener = listener;
}

export function registerManagedProxySession(ses: object, partition: string): void {
  managedSessionMap.set(ses, partition);
}

export function getManagedProxyPartition(ses: object): string | undefined {
  return managedSessionMap.get(ses);
}

export function getActiveProxyConfigForPartition(partition: string): BrowserProxyRuleConfig {
  return resolveEffectiveProxyConfig(partition, activeGlobalProxy, activeProfileProxyOverrides);
}

export function setActiveProxyState(input: {
  global: BrowserProxyRuleConfig;
  overrides: Record<string, BrowserProxyRuleConfig>;
  remoteSocksPorts?: Record<string, number>;
}): void {
  activeGlobalProxy = { ...DEFAULT_BROWSER_PROXY, ...input.global };
  activeProfileProxyOverrides = { ...input.overrides };
  if (input.remoteSocksPorts) {
    activeRemoteSocksPorts = { ...input.remoteSocksPorts };
  }
  partitionConfigCache.clear();
  authRetryCounts.clear();
}

export async function applyProxyToSession(
  ses: ManagedProxySessionLike,
  partition: string,
  cfg?: BrowserProxyRuleConfig
): Promise<{ ok: boolean; error?: string }> {
  const effective = cfg ?? getActiveProxyConfigForPartition(partition);
  const remotePort = activeRemoteSocksPorts[partition] ?? activeRemoteSocksPorts["*"];
  const converted = toElectronProxyConfig(effective, remotePort);
  if (!converted.ok) {
    return { ok: false, error: converted.error };
  }
  registerManagedProxySession(ses as object, partition);
  partitionConfigCache.set(partition, effective);
  await ses.setProxy(converted.config);
  if (typeof ses.closeAllConnections === "function") {
    await ses.closeAllConnections().catch(() => {});
  }
  if (typeof ses.clearHostResolverCache === "function") {
    await ses.clearHostResolverCache().catch(() => {});
  }
  return { ok: true };
}

/**
 * Reset auth retry counters once a proxy challenge succeeds or config changes.
 */
export function resetProxyAuthRetries(partition?: string): void {
  if (!partition) {
    authRetryCounts.clear();
    return;
  }
  for (const key of Array.from(authRetryCounts.keys())) {
    if (key.startsWith(`${partition}|`)) {
      authRetryCounts.delete(key);
    }
  }
}

export interface ProxyLoginAuthInfo {
  isProxy: boolean;
  host: string;
  port: number;
}

/**
 * Strict triple-verified proxy login handler preventing 407 credential phishing
 * and infinite auth retry loops:
 *  1) `authInfo.isProxy === true`
 *  2) WebContents belongs to a managed browser partition session
 *  3) `authInfo.host` and `authInfo.port` strictly equal the configured proxy
 *  4) Stop auto-filling after >= 2 consecutive attempts and emit auth-failed event
 */
export function handleProxyLoginChallenge(params: {
  sessionObj: object;
  authInfo: ProxyLoginAuthInfo;
  getPassword?: (partition: string) => string | null;
  callback: (username?: string, password?: string) => void;
  getConfig?: (partition: string) => BrowserProxyRuleConfig;
}): { handled: boolean; preventedDefault: boolean; authFailed?: boolean } {
  if (!params.authInfo?.isProxy) {
    return { handled: false, preventedDefault: false };
  }
  const partition = getManagedProxyPartition(params.sessionObj);
  if (!partition) {
    return { handled: false, preventedDefault: false };
  }
  const cfg = params.getConfig
    ? params.getConfig(partition)
    : partitionConfigCache.get(partition) ?? getActiveProxyConfigForPartition(partition);
  if (cfg.mode !== "custom" || !cfg.authEnabled || !cfg.username) {
    return { handled: false, preventedDefault: false };
  }

  const configuredHost = cfg.host.trim().replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  const challengeHost = String(params.authInfo.host || "").trim().replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  if (!configuredHost || challengeHost !== configuredHost || Number(params.authInfo.port) !== Number(cfg.port)) {
    // Reject spoofed/mismatched proxy challenges immediately.
    params.callback();
    return { handled: true, preventedDefault: true };
  }

  const retryKey = `${partition}|${configuredHost}:${cfg.port}`;
  const attempts = (authRetryCounts.get(retryKey) ?? 0) + 1;
  if (attempts > MAX_PROXY_AUTH_RETRIES) {
    authRetryCounts.delete(retryKey);
    proxyAuthFailedListener?.({
      partition,
      host: configuredHost,
      port: cfg.port,
      reason: "Proxy authentication failed after multiple attempts",
      at: Date.now(),
    });
    params.callback();
    return { handled: true, preventedDefault: true, authFailed: true };
  }

  const readPwd = params.getPassword ?? ((part: string) => tempProxyPasswordMap.get(part) ?? activeVault?.getPassword(part) ?? null);
  const hasOverride = Object.prototype.hasOwnProperty.call(activeProfileProxyOverrides, partition);
  // Prevent cross-partition credential leakage: only fall back to the default
  // partition secret when this partition inherits the global proxy config.
  const password =
    readPwd(partition) ??
    (!hasOverride && partition !== "persist:haoagent-browser-default"
      ? readPwd("persist:haoagent-browser-default")
      : null);
  if (password === null) {
    authRetryCounts.delete(retryKey);
    proxyAuthFailedListener?.({
      partition,
      host: configuredHost,
      port: cfg.port,
      reason: "No saved proxy password found in secure storage",
      at: Date.now(),
    });
    params.callback();
    return { handled: true, preventedDefault: true, authFailed: true };
  }

  authRetryCounts.set(retryKey, attempts);
  params.callback(cfg.username, password);
  return { handled: true, preventedDefault: true };
}

export async function runProxyConnectivityTest(params: {
  config: BrowserProxyRuleConfig;
  testUrl?: string;
  password?: string;
  remoteSocksPort?: number;
  createSession: (partition: string) => ManagedProxySessionLike & {
    clearStorageData?: () => Promise<void>;
  };
  fetchImpl: (url: string, init: { method: string; session: unknown; signal: AbortSignal }) => Promise<{ status: number; ok: boolean }>;
}): Promise<BrowserProxyTestResult> {
  const start = Date.now();
  const converted = toElectronProxyConfig(params.config, params.remoteSocksPort);
  if (!converted.ok) {
    return {
      ok: false,
      resolvedProxy: "",
      latencyMs: Date.now() - start,
      error: converted.error,
    };
  }

  const targetUrl = (params.testUrl || DEFAULT_PROXY_TEST_URL).trim();
  try {
    const parsed = new URL(targetUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return {
        ok: false,
        resolvedProxy: "",
        latencyMs: Date.now() - start,
        error: "Test URL must use http:// or https://",
      };
    }
  } catch {
    return {
      ok: false,
      resolvedProxy: "",
      latencyMs: Date.now() - start,
      error: "Invalid test URL",
    };
  }

  const tempPartition = `haoagent-browser-proxytest-${crypto.randomBytes(6).toString("hex")}`;
  const ses = params.createSession(tempPartition);
  const shouldRegisterAuth = Boolean(params.config.mode === "custom" && params.config.authEnabled && params.config.username && params.password);
  if (shouldRegisterAuth && params.password !== undefined) {
    registerManagedProxySession(ses as object, tempPartition);
    partitionConfigCache.set(tempPartition, params.config);
    tempProxyPasswordMap.set(tempPartition, params.password);
  }
  try {
    await ses.setProxy(converted.config);
    const resolvedProxy = typeof ses.resolveProxy === "function"
      ? await ses.resolveProxy(targetUrl)
      : converted.config.mode.toUpperCase();
    const res = await params.fetchImpl(targetUrl, {
      method: "HEAD",
      session: ses,
      signal: AbortSignal.timeout(8_000),
    });
    return {
      ok: res.status >= 200 && res.status < 500,
      resolvedProxy,
      latencyMs: Date.now() - start,
      status: res.status,
    };
  } catch (err) {
    return {
      ok: false,
      resolvedProxy: "",
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (shouldRegisterAuth) {
      managedSessionMap.delete(ses as object);
      partitionConfigCache.delete(tempPartition);
      tempProxyPasswordMap.delete(tempPartition);
      resetProxyAuthRetries(tempPartition);
    }
    await ses.closeAllConnections?.().catch(() => {});
    await ses.clearStorageData?.().catch(() => {});
  }
}
