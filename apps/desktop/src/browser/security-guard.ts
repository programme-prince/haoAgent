import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_BROWSER_SECURITY_GUARD,
  type BrowserSecurityBlockEvent,
  type BrowserSecurityGuardConfig,
} from "@haoagent/shared";

const MAX_BLOCK_EVENTS = 100;

const BLOCKED_TOP_LEVEL_PROTOCOLS = new Set([
  "javascript:",
  "vbscript:",
  "data:",
  "chrome:",
  "devtools:",
  "chrome-extension:",
  "chrome-devtools:",
  "view-source:",
]);

const CLOUD_METADATA_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.com",
  "instance-data",
]);

const SENSITIVE_UPLOAD_BASENAME_RE =
  /^(?:\.env(?:\..+)?|id_rsa.*|id_dsa.*|id_ecdsa.*|id_ed25519.*|.*\.pem|.*\.key|.*\.p12|.*\.pfx|credentials(?:\.json)?|\.npmrc|\.pypirc|\.netrc|kubeconfig|authorized_keys|known_hosts)$/i;

const SENSITIVE_UPLOAD_PATH_SEGMENTS_RE =
  /(?:^|[/\\])(?:\.git[/\\]config|\.ssh[/\\]|\.aws[/\\]credentials|\.gnupg[/\\])/i;

let activeSecurityConfig: BrowserSecurityGuardConfig = {
  ...DEFAULT_BROWSER_SECURITY_GUARD,
  blockedDomains: [...DEFAULT_BROWSER_SECURITY_GUARD.blockedDomains],
  sensitiveDomains: [...DEFAULT_BROWSER_SECURITY_GUARD.sensitiveDomains],
};

let activeDaemonPort: number | undefined;
let activeRelayPort: number | undefined;
const activeProtectedPorts = new Set<number>();

// Per-partition session-allowed LAN origins (origin string, lowercase)
const sessionAllowedOriginsByPartition = new Map<string, Set<string>>();
// Recent security block events (newest first, capped)
const securityBlockEvents: BrowserSecurityBlockEvent[] = [];
const configuredSecuritySessions = new WeakSet<object>();
let securityBlockListener: ((event: BrowserSecurityBlockEvent) => void) | null = null;

export function setSecurityBlockListener(
  listener: ((event: BrowserSecurityBlockEvent) => void) | null
): void {
  securityBlockListener = listener;
}

export function updateSecurityGuardConfig(input: {
  guard?: Partial<BrowserSecurityGuardConfig>;
  daemonPort?: number;
  relayPort?: number;
  protectedPorts?: number[];
}): void {
  if (input.guard) {
    activeSecurityConfig = {
      networkPolicy:
        input.guard.networkPolicy === "strict" || input.guard.networkPolicy === "permissive"
          ? input.guard.networkPolicy
          : input.guard.networkPolicy === "balanced"
            ? "balanced"
            : activeSecurityConfig.networkPolicy,
      requireApprovalForEval:
        typeof input.guard.requireApprovalForEval === "boolean"
          ? input.guard.requireApprovalForEval
          : activeSecurityConfig.requireApprovalForEval,
      uploadWorkspaceGuard:
        typeof input.guard.uploadWorkspaceGuard === "boolean"
          ? input.guard.uploadWorkspaceGuard
          : activeSecurityConfig.uploadWorkspaceGuard,
      blockedDomains: Array.isArray(input.guard.blockedDomains)
        ? input.guard.blockedDomains.map((d) => d.trim().toLowerCase()).filter(Boolean)
        : activeSecurityConfig.blockedDomains,
      sensitiveDomains: Array.isArray(input.guard.sensitiveDomains)
        ? input.guard.sensitiveDomains.map((d) => d.trim().toLowerCase()).filter(Boolean)
        : activeSecurityConfig.sensitiveDomains,
    };
  }
  if (typeof input.daemonPort === "number" && input.daemonPort > 0 && input.daemonPort <= 65535) {
    activeDaemonPort = Math.round(input.daemonPort);
  }
  if (typeof input.relayPort === "number" && input.relayPort > 0 && input.relayPort <= 65535) {
    activeRelayPort = Math.round(input.relayPort);
  }
  if (Array.isArray(input.protectedPorts)) {
    activeProtectedPorts.clear();
    for (const p of input.protectedPorts) {
      if (typeof p === "number" && Number.isInteger(p) && p > 0 && p <= 65535) {
        activeProtectedPorts.add(p);
      }
    }
  }
}

export function getSecurityGuardConfig(): BrowserSecurityGuardConfig {
  return {
    ...activeSecurityConfig,
    blockedDomains: [...activeSecurityConfig.blockedDomains],
    sensitiveDomains: [...activeSecurityConfig.sensitiveDomains],
  };
}

export function getProtectedInternalPorts(): number[] {
  const ports = new Set<number>(activeProtectedPorts);
  if (activeDaemonPort) ports.add(activeDaemonPort);
  if (activeRelayPort) ports.add(activeRelayPort);
  const envPort = Number(process.env.HAOAGENT_PORT || "");
  if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) {
    ports.add(envPort);
  }
  return Array.from(ports);
}

export function allowSessionOrigin(partition: string, rawOrigin: string): boolean {
  let normalized = "";
  try {
    normalized = new URL(rawOrigin).origin.toLowerCase();
  } catch {
    return false;
  }
  if (!normalized || normalized === "null") return false;
  let set = sessionAllowedOriginsByPartition.get(partition);
  if (!set) {
    set = new Set<string>();
    sessionAllowedOriginsByPartition.set(partition, set);
  }
  set.add(normalized);
  return true;
}

export function isSessionOriginAllowed(partition: string, rawUrlOrOrigin: string): boolean {
  const set = sessionAllowedOriginsByPartition.get(partition);
  if (!set || set.size === 0) return false;
  try {
    const origin = new URL(rawUrlOrOrigin).origin.toLowerCase();
    return set.has(origin);
  } catch {
    return false;
  }
}

export function listSecurityBlockEvents(partition?: string): BrowserSecurityBlockEvent[] {
  if (!partition) return [...securityBlockEvents];
  return securityBlockEvents.filter((e) => e.partition === partition);
}

export function clearSecurityBlockEvents(partition?: string): void {
  if (!partition) {
    securityBlockEvents.length = 0;
    return;
  }
  for (let i = securityBlockEvents.length - 1; i >= 0; i -= 1) {
    if (securityBlockEvents[i]?.partition === partition) {
      securityBlockEvents.splice(i, 1);
    }
  }
}

export function recordSecurityBlockEvent(
  event: Omit<BrowserSecurityBlockEvent, "id" | "at">
): BrowserSecurityBlockEvent {
  const full: BrowserSecurityBlockEvent = {
    ...event,
    id: `sec_${crypto.randomBytes(6).toString("hex")}`,
    at: Date.now(),
  };
  securityBlockEvents.unshift(full);
  if (securityBlockEvents.length > MAX_BLOCK_EVENTS) {
    securityBlockEvents.length = MAX_BLOCK_EVENTS;
  }
  securityBlockListener?.(full);
  return full;
}

// ── IP Normalization (defends against decimal / octal / hex / IPv6-mapped bypasses) ──

function parseIPv4Part(part: string): number | null {
  if (!part) return null;
  if (/^0x[0-9a-f]+$/i.test(part)) {
    const n = Number.parseInt(part, 16);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  if (/^0[0-7]+$/.test(part)) {
    const n = Number.parseInt(part, 8);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  if (/^\d+$/.test(part)) {
    const n = Number.parseInt(part, 10);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

/**
 * Parse standard and obfuscated IPv4 literals (decimal `2852039166`,
 * octal `0177.0.0.1`, hex `0x7f000001`, shortened `127.1`) to a 4-tuple.
 */
export function parseIPv4Tuple(rawHost: string): [number, number, number, number] | null {
  const host = rawHost.trim().replace(/\.$/, "");
  if (!host || host.includes(":")) return null;
  const parts = host.split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    const n = parseIPv4Part(p);
    if (n === null) return null;
    nums.push(n);
  }
  if (nums.length === 1) {
    const v = nums[0];
    if (v > 0xffffffff) return null;
    return [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
  }
  if (nums.length === 2) {
    if (nums[0] > 255 || nums[1] > 0xffffff) return null;
    return [nums[0], (nums[1] >>> 16) & 255, (nums[1] >>> 8) & 255, nums[1] & 255];
  }
  if (nums.length === 3) {
    if (nums[0] > 255 || nums[1] > 255 || nums[2] > 0xffff) return null;
    return [nums[0], nums[1], (nums[2] >>> 8) & 255, nums[2] & 255];
  }
  if (nums.some((n) => n > 255)) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

function expandIPv6Groups(rawHost: string): number[] | null {
  const stripped = rawHost.trim().replace(/^\[/, "").replace(/\]$/, "").split("%")[0].toLowerCase();
  if (!stripped || !stripped.includes(":")) return null;
  const halves = stripped.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok.includes(".") && i === tokens.length - 1) {
        const v4 = parseIPv4Tuple(tok);
        if (!v4) return null;
        out.push(((v4[0] << 8) | v4[1]) & 0xffff);
        out.push(((v4[2] << 8) | v4[3]) & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parseSide(halves[0]);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parseSide(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

export type IpClassification = "metadata" | "loopback" | "private_lan" | "link_local" | "unspecified" | "public";

export function classifyIpOrHostname(rawHost: string): IpClassification {
  const lower = rawHost.trim().replace(/^\[/, "").replace(/\]$/, "").replace(/\.$/, "").toLowerCase();
  if (!lower) return "public";

  if (CLOUD_METADATA_HOSTNAMES.has(lower)) return "metadata";
  if (lower === "localhost" || lower.endsWith(".localhost")) return "loopback";

  const v4 = parseIPv4Tuple(lower);
  if (v4) {
    const [a, b, c, d] = v4;
    if (a === 0 && b === 0 && c === 0 && d === 0) return "unspecified";
    if (a === 127) return "loopback";
    // Cloud metadata: AWS/GCP/Azure 169.254.169.254 + entire 169.254.0.0/16 link-local
    if (a === 169 && b === 254) return "metadata";
    // Alibaba Cloud metadata
    if (a === 100 && b === 100 && c === 100 && d === 200) return "metadata";
    if (a === 10) return "private_lan";
    if (a === 172 && b >= 16 && b <= 31) return "private_lan";
    if (a === 192 && b === 168) return "private_lan";
    if (a === 100 && b >= 64 && b <= 127) return "private_lan"; // CGNAT
    return "public";
  }

  const v6 = expandIPv6Groups(lower);
  if (v6) {
    const allZeroExceptLast = v6.slice(0, 7).every((g) => g === 0);
    if (allZeroExceptLast && v6[7] === 0) return "unspecified";
    if (allZeroExceptLast && v6[7] === 1) return "loopback";
    // IPv4-mapped ::ffff:a.b.c.d
    const isV4Mapped =
      v6.slice(0, 5).every((g) => g === 0) && v6[5] === 0xffff;
    if (isV4Mapped) {
      const a = (v6[6] >>> 8) & 255;
      const b = v6[6] & 255;
      const c = (v6[7] >>> 8) & 255;
      const d = v6[7] & 255;
      return classifyIpOrHostname(`${a}.${b}.${c}.${d}`);
    }
    // AWS IPv6 metadata fd00:ec2::254
    if (
      v6[0] === 0xfd00 &&
      v6[1] === 0x0ec2 &&
      v6[2] === 0 &&
      v6[3] === 0 &&
      v6[4] === 0 &&
      v6[5] === 0 &&
      v6[6] === 0 &&
      v6[7] === 0x0254
    ) {
      return "metadata";
    }
    // Link-local fe80::/10
    if ((v6[0] & 0xffc0) === 0xfe80) return "link_local";
    // Unique local fc00::/7
    if ((v6[0] & 0xfe00) === 0xfc00) return "private_lan";
    return "public";
  }

  return "public";
}

export function isLoopbackOrUnspecified(classification: IpClassification): boolean {
  return classification === "loopback" || classification === "unspecified";
}

export function isNonPublicClassification(classification: IpClassification): boolean {
  return classification !== "public";
}

// ── Domain pattern matching ──

export function matchesDomainPattern(urlOrHost: string, patterns: string[]): string | null {
  if (!patterns || patterns.length === 0) return null;
  let hostname = "";
  let hostAndPath = "";
  try {
    const parsed = new URL(urlOrHost.includes("://") ? urlOrHost : `https://${urlOrHost}`);
    hostname = parsed.hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
    hostAndPath = `${hostname}${parsed.pathname.toLowerCase()}`;
  } catch {
    hostname = urlOrHost.trim().toLowerCase();
    hostAndPath = hostname;
  }
  if (!hostname) return null;

  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim().toLowerCase();
    if (!pattern) continue;
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(2);
      if (suffix && (hostname === suffix || hostname.endsWith(`.${suffix}`))) {
        return rawPattern;
      }
      continue;
    }
    if (pattern.includes("/")) {
      if (hostAndPath === pattern || hostAndPath.startsWith(`${pattern}/`)) {
        return rawPattern;
      }
      continue;
    }
    if (hostname === pattern || hostname.endsWith(`.${pattern}`)) {
      return rawPattern;
    }
  }
  return null;
}

// ── Local file:// containment ──

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isPathStrictlyInsideRoot(candidatePath: string, rootDir: string): boolean {
  try {
    const realCandidate = normalizePathForCompare(fs.realpathSync(candidatePath));
    const realRoot = normalizePathForCompare(fs.realpathSync(rootDir));
    if (realCandidate === realRoot) return true;
    const sep = path.sep;
    const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
    return realCandidate.startsWith(prefix);
  } catch {
    return false;
  }
}

export function isAllowedLocalPreviewFileUrl(rawUrl: string, workspaceRoots: string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "file:") return false;
  if (parsed.hostname && parsed.hostname.toLowerCase() !== "localhost") {
    return false;
  }
  let filePath = "";
  try {
    filePath = fileURLToPath(parsed);
  } catch {
    return false;
  }
  if (!filePath || filePath.includes("\0")) return false;
  return workspaceRoots.some((root) => root && isPathStrictlyInsideRoot(filePath, root));
}

// ── Main URL evaluation decision ──

export interface UrlGuardInput {
  url: string;
  partition: string;
  initiator?: string;
  resourceType?: string;
  isTopLevel?: boolean;
  caller?: "agent" | "user" | "network";
  previewMode?: boolean;
  workspaceRoots?: string[];
  guard?: BrowserSecurityGuardConfig;
  protectedPorts?: number[];
}

export interface UrlGuardDecision {
  allowed: boolean;
  rule?: BrowserSecurityBlockEvent["rule"];
  reason?: string;
  canRequestAllow?: boolean;
  origin?: string;
}

function getEffectivePort(parsed: URL): number {
  if (parsed.port) {
    const n = Number.parseInt(parsed.port, 10);
    if (Number.isInteger(n) && n > 0 && n <= 65535) return n;
  }
  if (parsed.protocol === "https:" || parsed.protocol === "wss:") return 443;
  if (parsed.protocol === "http:" || parsed.protocol === "ws:") return 80;
  return 0;
}

/**
 * Pure security evaluation covering L1 (protocols & file://), L2 (internal
 * daemon/relay ports & cloud metadata), L3 (PNA / LAN guard), and L4
 * (blockedDomains).
 */
export function evaluateUrlSecurity(input: UrlGuardInput): UrlGuardDecision {
  const raw = (input.url || "").trim();
  if (!raw || raw === "about:blank") return { allowed: true };

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { allowed: false, rule: "dangerous_protocol", reason: `Invalid URL: ${raw}` };
  }

  const proto = parsed.protocol.toLowerCase();
  const isTopLevel = input.isTopLevel !== false;
  const guard = input.guard ?? activeSecurityConfig;
  const protectedPorts = input.protectedPorts ?? getProtectedInternalPorts();

  // L1: Dangerous protocols
  if (BLOCKED_TOP_LEVEL_PROTOCOLS.has(proto) && (isTopLevel || input.caller === "agent")) {
    return {
      allowed: false,
      rule: "dangerous_protocol",
      reason: `Blocked disallowed protocol: ${proto}`,
    };
  }

  // L1: file:// guard — completely forbidden for Bot navigation and subresources from http(s)
  if (proto === "file:") {
    if (
      input.previewMode &&
      input.caller === "user" &&
      Array.isArray(input.workspaceRoots) &&
      input.workspaceRoots.length > 0 &&
      isAllowedLocalPreviewFileUrl(raw, input.workspaceRoots)
    ) {
      return { allowed: true };
    }
    return {
      allowed: false,
      rule: "file_protocol",
      reason: "Blocked local file:// access (only allowed in workspace preview mode within project root)",
    };
  }

  if (proto !== "http:" && proto !== "https:" && proto !== "ws:" && proto !== "wss:") {
    return { allowed: true };
  }

  const hostClass = classifyIpOrHostname(parsed.hostname);
  const port = getEffectivePort(parsed);

  // L2: Cloud metadata and link-local addresses (HARD BLOCK, non-bypassable)
  if (hostClass === "metadata" || hostClass === "link_local") {
    return {
      allowed: false,
      rule: "cloud_metadata",
      reason: `Hard-blocked access to cloud metadata / link-local address (${parsed.hostname})`,
    };
  }

  // L2: haoAgent internal control-plane ports (HARD BLOCK, non-bypassable)
  if (isLoopbackOrUnspecified(hostClass) && protectedPorts.includes(port)) {
    return {
      allowed: false,
      rule: "internal_port",
      reason: `Hard-blocked access to haoAgent internal port ${port}`,
    };
  }

  // L4: Blocked domains list
  const matchedBlock = matchesDomainPattern(raw, guard.blockedDomains);
  if (matchedBlock) {
    return {
      allowed: false,
      rule: "blocked_domain",
      reason: `Blocked by domain policy rule: ${matchedBlock}`,
      origin: parsed.origin,
    };
  }

  // L3: PNA / Private Network Access guard
  let initiatorClass: IpClassification = "public";
  let hasInitiator = false;
  if (input.initiator) {
    try {
      const initUrl = new URL(input.initiator);
      if (initUrl.protocol === "http:" || initUrl.protocol === "https:") {
        hasInitiator = true;
        initiatorClass = classifyIpOrHostname(initUrl.hostname);
      }
    } catch {
      // ignore unparseable initiator (e.g. "null")
    }
  }

  const policy = guard.networkPolicy;
  if (policy !== "permissive") {
    // Public page trying to reach loopback or private LAN subresource (PNA / DNS rebinding)
    if (
      !isTopLevel &&
      hasInitiator &&
      initiatorClass === "public" &&
      isNonPublicClassification(hostClass)
    ) {
      if (isSessionOriginAllowed(input.partition, parsed.origin)) {
        return { allowed: true };
      }
      return {
        allowed: false,
        rule: "pna_private_network",
        reason: `Blocked cross-origin public page request to private/loopback host (${parsed.hostname})`,
        canRequestAllow: true,
        origin: parsed.origin,
      };
    }

    // Strict mode blocks non-loopback LAN access unless explicitly approved
    // Balanced mode allows top-level loopback dev servers, requires approval for LAN hosts on agent navigation
    if (isTopLevel && hostClass === "private_lan") {
      if (
        (policy === "strict" || input.caller === "agent") &&
        !isSessionOriginAllowed(input.partition, parsed.origin)
      ) {
        return {
          allowed: false,
          rule: "lan_approval_required",
          reason: `Access to private LAN host (${parsed.origin}) requires user approval`,
          canRequestAllow: true,
          origin: parsed.origin,
        };
      }
    }

    if (isTopLevel && isLoopbackOrUnspecified(hostClass) && policy === "strict" && input.caller === "agent") {
      if (!isSessionOriginAllowed(input.partition, parsed.origin)) {
        return {
          allowed: false,
          rule: "lan_approval_required",
          reason: `Strict policy requires approval for loopback navigation (${parsed.origin})`,
          canRequestAllow: true,
          origin: parsed.origin,
        };
      }
    }
  }

  return { allowed: true };
}

/**
 * Optional async DNS check to defend against DNS rebinding on agent navigation.
 */
export async function checkHostDnsRebinding(
  rawUrl: string,
  protectedPorts: number[] = getProtectedInternalPorts()
): Promise<UrlGuardDecision> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { allowed: true };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { allowed: true };
  const literalClass = classifyIpOrHostname(parsed.hostname);
  if (literalClass !== "public") return { allowed: true };

  const port = getEffectivePort(parsed);
  try {
    const records = await dns.lookup(parsed.hostname, { all: true, verbatim: true });
    for (const rec of records) {
      const resolvedClass = classifyIpOrHostname(rec.address);
      if (resolvedClass === "metadata" || resolvedClass === "link_local") {
        return {
          allowed: false,
          rule: "cloud_metadata",
          reason: `DNS resolved ${parsed.hostname} to blocked metadata/link-local address (${rec.address})`,
        };
      }
      if (isLoopbackOrUnspecified(resolvedClass) && protectedPorts.includes(port)) {
        return {
          allowed: false,
          rule: "internal_port",
          reason: `DNS resolved ${parsed.hostname} to loopback internal port ${port} (${rec.address})`,
        };
      }
    }
  } catch {
    // DNS failure will fail naturally at navigation time.
  }
  return { allowed: true };
}

// ── Upload file path validation (L4) ──

export interface UploadPathCheckResult {
  allowed: string[];
  outsideWorkspace: string[];
  blockedSensitive: string[];
}

export function isSensitiveUploadFilename(filePath: string): boolean {
  const base = path.basename(filePath);
  if (SENSITIVE_UPLOAD_BASENAME_RE.test(base)) return true;
  if (SENSITIVE_UPLOAD_PATH_SEGMENTS_RE.test(filePath)) return true;
  return false;
}

export function validateUploadFilePaths(
  filePaths: string[],
  workspaceRoots: string[],
  allowedExtraRoots: string[] = []
): UploadPathCheckResult {
  const allowed: string[] = [];
  const outsideWorkspace: string[] = [];
  const blockedSensitive: string[] = [];
  const roots = [...workspaceRoots, ...allowedExtraRoots].filter(Boolean);

  for (const raw of filePaths) {
    if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) continue;
    const candidate = path.resolve(raw.trim());
    if (isSensitiveUploadFilename(candidate)) {
      blockedSensitive.push(raw);
      continue;
    }
    if (roots.length === 0) {
      outsideWorkspace.push(raw);
      continue;
    }
    if (roots.some((r) => isPathStrictlyInsideRoot(candidate, r))) {
      allowed.push(candidate);
    } else {
      outsideWorkspace.push(raw);
    }
  }

  return { allowed, outsideWorkspace, blockedSensitive };
}

// ── Electron Session webRequest hook ──

interface MinimalSessionForSecurity {
  webRequest: {
    onBeforeRequest: (
      listener: (
        details: {
          url: string;
          resourceType?: string;
          initiator?: string;
          webContentsId?: number;
        },
        callback: (response: { cancel?: boolean }) => void
      ) => void
    ) => void;
  };
}

export function attachSecurityGuard(
  ses: MinimalSessionForSecurity,
  partition: string,
  options?: {
    isPreviewGuest?: (webContentsId?: number) => boolean;
    isAgentGuest?: (webContentsId?: number) => boolean;
    getWorkspaceRoots?: () => string[];
  }
): void {
  if (configuredSecuritySessions.has(ses as object)) return;
  configuredSecuritySessions.add(ses as object);

  ses.webRequest.onBeforeRequest((details, callback) => {
    const isTopLevel = details.resourceType === "mainFrame";
    const previewMode = Boolean(isTopLevel && options?.isPreviewGuest?.(details.webContentsId));
    const agentMode = Boolean(!previewMode && options?.isAgentGuest?.(details.webContentsId));
    const decision = evaluateUrlSecurity({
      url: details.url,
      partition,
      initiator: details.initiator,
      resourceType: details.resourceType,
      isTopLevel,
      caller: previewMode ? "user" : agentMode ? "agent" : "network",
      previewMode,
      workspaceRoots: options?.getWorkspaceRoots?.(),
    });
    if (!decision.allowed && decision.rule) {
      recordSecurityBlockEvent({
        partition,
        guestId: details.webContentsId,
        url: details.url,
        initiator: details.initiator,
        rule: decision.rule,
        reason: decision.reason || "Blocked by browser security guard",
        resourceType: details.resourceType,
        canRequestAllow: decision.canRequestAllow,
        origin: decision.origin,
      });
      callback({ cancel: true });
      return;
    }
    callback({});
  });
}
