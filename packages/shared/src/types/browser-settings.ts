import { z } from "zod";

export type BrowserSearchEngine = "google" | "bing" | "duckduckgo" | "baidu";
export type BrowserIdentityMode = "clean" | "native";
export type BrowserLinkOpenMode = "split" | "tab";
export type BrowserLinkClickBehavior = "menu" | "open" | "ctrl-files";
export type BrowserMiddleClickBehavior = "menu" | "open" | "default";
export type BrowserProfileScopeMode = "shared" | "per-repo" | "per-workspace";
export type BrowserSshRoutingMode = "local" | "ssh-host";
export type BrowserBackendMode = "embedded" | "system-chrome";
export type BrowserPermissionDecision = "allow" | "deny";

export type BrowserProxyMode =
  | "system"
  | "direct"
  | "custom"
  | "pac"
  | "remote-workspace";

export type BrowserProxyProtocol = "http" | "https" | "socks5" | "socks4";

/**
 * Proxy configuration stored in BrowserPreferences.
 * Passwords are NEVER persisted here; they live encrypted in the desktop
 * main process safeStorage vault keyed by partition.
 */
export interface BrowserProxyRuleConfig {
  mode: BrowserProxyMode;
  protocol: BrowserProxyProtocol;
  host: string;
  port: number;
  pacUrl: string;
  bypassRules: string;
  proxyDns: boolean;
  authEnabled: boolean;
  username: string;
}

export type BrowserSecurityNetworkPolicy = "strict" | "balanced" | "permissive";

export interface BrowserSecurityGuardConfig {
  networkPolicy: BrowserSecurityNetworkPolicy;
  requireApprovalForEval: boolean;
  uploadWorkspaceGuard: boolean;
  blockedDomains: string[];
  sensitiveDomains: string[];
}

export interface BrowserDownloadPreferences {
  customDir: string;
  saveBotDownloadsInAppData: boolean;
  maxFileSizeMb: number;
  askEachTimeForManual: boolean;
}

export const DEFAULT_BROWSER_PROXY: BrowserProxyRuleConfig = {
  mode: "system",
  protocol: "socks5",
  host: "",
  port: 1080,
  pacUrl: "",
  bypassRules: "<local>,localhost,127.0.0.1,[::1]",
  proxyDns: true,
  authEnabled: false,
  username: "",
};

export const DEFAULT_BROWSER_SECURITY_GUARD: BrowserSecurityGuardConfig = {
  networkPolicy: "balanced",
  requireApprovalForEval: false,
  uploadWorkspaceGuard: true,
  blockedDomains: [],
  sensitiveDomains: [
    "accounts.google.com",
    "github.com/settings",
    "stripe.com",
    "paypal.com",
    "*.aws.amazon.com",
    "console.cloud.google.com",
    "portal.azure.com",
  ],
};

export const DEFAULT_BROWSER_DOWNLOAD_PREFERENCES: BrowserDownloadPreferences = {
  customDir: "",
  saveBotDownloadsInAppData: true,
  maxFileSizeMb: 500,
  askEachTimeForManual: false,
};

export interface BrowserSitePermissionEntry {
  partition: string;
  origin: string;
  permission: string;
  decision: BrowserPermissionDecision;
  updatedAt: number;
}

export interface BrowserCustomProfile {
  id: string;
  name: string;
  partition: string;
  /** Optional environment badge color token/hex (e.g. `#3b82f6`). */
  color?: string;
  createdAt: number;
}

export interface BrowserExtensionEntry {
  id: string;
  name: string;
  path: string;
  enabled: boolean;
  version?: string;
}

export interface BrowserPreferences {
  homepage: string;
  searchEngine: BrowserSearchEngine;
  defaultZoom: number;
  memorySaver: {
    enabled: boolean;
    idleHours: number;
  };
  identityMode: BrowserIdentityMode;
  sitePermissions: BrowserSitePermissionEntry[];
  linkRouting: {
    enabled: boolean;
    /** When routing is enabled, holding Shift opens the link in the system browser instead of the embedded one. */
    shiftOpensExternal: boolean;
    openInBackground: boolean;
    openMode: BrowserLinkOpenMode;
  };
  linkClick: {
    primary: BrowserLinkClickBehavior;
    middle: BrowserMiddleClickBehavior;
  };
  localhostWorktreeBadge: boolean;
  /** Show a compact floating picture-in-picture preview when agents open URLs while the inspector is closed. */
  pipEnabled: boolean;
  profileScope: BrowserProfileScopeMode;
  defaultProfileId: string;
  customProfiles: BrowserCustomProfile[];
  suggestImportOnLogin: boolean;
  passwords: {
    promptToSave: boolean;
    requireBiometric: boolean;
  };
  sshTrafficRouting: BrowserSshRoutingMode;
  browserBackend: BrowserBackendMode;
  chromeRelayEnabled: boolean;
  chromeRelayToken?: string;
  extensions: {
    enabled: boolean;
    items: BrowserExtensionEntry[];
  };
  proxy: BrowserProxyRuleConfig;
  profileProxyOverrides: Record<string, BrowserProxyRuleConfig>;
  securityGuard: BrowserSecurityGuardConfig;
  downloads: BrowserDownloadPreferences;
}

export const DEFAULT_BROWSER_PREFERENCES: BrowserPreferences = {
  homepage: "",
  searchEngine: "bing",
  defaultZoom: 1,
  memorySaver: {
    enabled: false,
    idleHours: 4,
  },
  identityMode: "clean",
  sitePermissions: [],
  linkRouting: {
    enabled: true,
    shiftOpensExternal: true,
    openInBackground: false,
    openMode: "split",
  },
  linkClick: {
    primary: "open",
    middle: "default",
  },
  localhostWorktreeBadge: true,
  pipEnabled: true,
  profileScope: "shared",
  defaultProfileId: "default",
  customProfiles: [],
  suggestImportOnLogin: true,
  passwords: {
    promptToSave: true,
    requireBiometric: false,
  },
  sshTrafficRouting: "local",
  browserBackend: "embedded",
  chromeRelayEnabled: false,
  extensions: {
    enabled: false,
    items: [],
  },
  proxy: { ...DEFAULT_BROWSER_PROXY },
  profileProxyOverrides: {},
  securityGuard: {
    ...DEFAULT_BROWSER_SECURITY_GUARD,
    blockedDomains: [...DEFAULT_BROWSER_SECURITY_GUARD.blockedDomains],
    sensitiveDomains: [...DEFAULT_BROWSER_SECURITY_GUARD.sensitiveDomains],
  },
  downloads: { ...DEFAULT_BROWSER_DOWNLOAD_PREFERENCES },
};

export function cloneDefaultBrowserPreferences(): BrowserPreferences {
  return {
    ...DEFAULT_BROWSER_PREFERENCES,
    memorySaver: { ...DEFAULT_BROWSER_PREFERENCES.memorySaver },
    sitePermissions: [],
    linkRouting: { ...DEFAULT_BROWSER_PREFERENCES.linkRouting },
    linkClick: { ...DEFAULT_BROWSER_PREFERENCES.linkClick },
    customProfiles: [],
    passwords: { ...DEFAULT_BROWSER_PREFERENCES.passwords },
    extensions: { ...DEFAULT_BROWSER_PREFERENCES.extensions, items: [] },
    proxy: { ...DEFAULT_BROWSER_PROXY },
    profileProxyOverrides: {},
    securityGuard: {
      ...DEFAULT_BROWSER_SECURITY_GUARD,
      blockedDomains: [...DEFAULT_BROWSER_SECURITY_GUARD.blockedDomains],
      sensitiveDomains: [...DEFAULT_BROWSER_SECURITY_GUARD.sensitiveDomains],
    },
    downloads: { ...DEFAULT_BROWSER_DOWNLOAD_PREFERENCES },
  };
}

const BrowserSitePermissionSchema = z.object({
  partition: z.string().min(1).max(120),
  origin: z.string().min(1).max(240),
  permission: z.string().min(1).max(80),
  decision: z.enum(["allow", "deny"]),
  updatedAt: z.number(),
});

const BrowserCustomProfileSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(80),
  partition: z.string().min(1).max(120),
  color: z.string().max(32).optional(),
  createdAt: z.number(),
});

const BrowserExtensionEntrySchema = z.object({
  id: z.string().min(1).max(120),
  name: z.string().min(1).max(120),
  path: z.string().min(1).max(500),
  enabled: z.boolean(),
  version: z.string().max(40).optional(),
});

const BrowserProxyRuleSchema = z
  .object({
    mode: z.enum(["system", "direct", "custom", "pac", "remote-workspace"]).optional(),
    protocol: z.enum(["http", "https", "socks5", "socks4"]).optional(),
    host: z.string().max(255).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    pacUrl: z.string().max(1000).optional(),
    bypassRules: z.string().max(1000).optional(),
    proxyDns: z.boolean().optional(),
    authEnabled: z.boolean().optional(),
    username: z.string().max(255).optional(),
  })
  .strict();

const BrowserSecurityGuardPatchSchema = z
  .object({
    networkPolicy: z.enum(["strict", "balanced", "permissive"]).optional(),
    requireApprovalForEval: z.boolean().optional(),
    uploadWorkspaceGuard: z.boolean().optional(),
    blockedDomains: z.array(z.string().max(255)).max(200).optional(),
    sensitiveDomains: z.array(z.string().max(255)).max(200).optional(),
  })
  .strict();

const BrowserDownloadPrefsPatchSchema = z
  .object({
    customDir: z.string().max(500).optional(),
    saveBotDownloadsInAppData: z.boolean().optional(),
    maxFileSizeMb: z.number().min(1).max(10240).optional(),
    askEachTimeForManual: z.boolean().optional(),
  })
  .strict();

export const BrowserPreferencesPatchSchema = z.object({
  homepage: z.string().max(500).optional(),
  searchEngine: z.enum(["google", "bing", "duckduckgo", "baidu"]).optional(),
  defaultZoom: z.number().min(0.5).max(2).optional(),
  memorySaver: z
    .object({
      enabled: z.boolean().optional(),
      idleHours: z.number().min(0.5).max(72).optional(),
    })
    .optional(),
  identityMode: z.enum(["clean", "native"]).optional(),
  sitePermissions: z.array(BrowserSitePermissionSchema).max(500).optional(),
  linkRouting: z
    .object({
      enabled: z.boolean().optional(),
      shiftOpensExternal: z.boolean().optional(),
      openInBackground: z.boolean().optional(),
      openMode: z.enum(["split", "tab"]).optional(),
    })
    .optional(),
  linkClick: z
    .object({
      primary: z.enum(["menu", "open", "ctrl-files"]).optional(),
      middle: z.enum(["menu", "open", "default"]).optional(),
    })
    .optional(),
  localhostWorktreeBadge: z.boolean().optional(),
  pipEnabled: z.boolean().optional(),
  profileScope: z.enum(["shared", "per-repo", "per-workspace"]).optional(),
  defaultProfileId: z.string().min(1).max(64).optional(),
  customProfiles: z.array(BrowserCustomProfileSchema).max(50).optional(),
  suggestImportOnLogin: z.boolean().optional(),
  passwords: z
    .object({
      promptToSave: z.boolean().optional(),
      requireBiometric: z.boolean().optional(),
    })
    .optional(),
  sshTrafficRouting: z.enum(["local", "ssh-host"]).optional(),
  browserBackend: z.enum(["embedded", "system-chrome"]).optional(),
  chromeRelayEnabled: z.boolean().optional(),
  extensions: z
    .object({
      enabled: z.boolean().optional(),
      items: z.array(BrowserExtensionEntrySchema).max(100).optional(),
    })
    .optional(),
  proxy: BrowserProxyRuleSchema.optional(),
  profileProxyOverrides: z.record(z.string().min(1).max(120), BrowserProxyRuleSchema).optional(),
  securityGuard: BrowserSecurityGuardPatchSchema.optional(),
  downloads: BrowserDownloadPrefsPatchSchema.optional(),
});
export type BrowserPreferencesPatch = z.infer<typeof BrowserPreferencesPatchSchema>;

function clampZoom(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0.5, Math.min(2, Math.round(n * 100) / 100));
}

function normalizeProxyRule(raw: unknown): BrowserProxyRuleConfig {
  const d = DEFAULT_BROWSER_PROXY;
  if (!raw || typeof raw !== "object") return { ...d };
  const p = raw as Record<string, unknown>;
  const mode =
    p.mode === "direct" ||
    p.mode === "custom" ||
    p.mode === "pac" ||
    p.mode === "remote-workspace"
      ? p.mode
      : "system";
  const protocol =
    p.protocol === "http" ||
    p.protocol === "https" ||
    p.protocol === "socks4" ||
    p.protocol === "socks5"
      ? p.protocol
      : d.protocol;
  const rawPort = typeof p.port === "number" ? Math.round(p.port) : Number(p.port);
  const port = Number.isFinite(rawPort) && rawPort >= 1 && rawPort <= 65535 ? Math.round(rawPort) : d.port;
  return {
    mode,
    protocol,
    host: typeof p.host === "string" ? p.host.trim() : d.host,
    port,
    pacUrl: typeof p.pacUrl === "string" ? p.pacUrl.trim() : d.pacUrl,
    bypassRules: typeof p.bypassRules === "string" ? p.bypassRules.trim() : d.bypassRules,
    proxyDns: typeof p.proxyDns === "boolean" ? p.proxyDns : d.proxyDns,
    authEnabled: typeof p.authEnabled === "boolean" ? p.authEnabled : d.authEnabled,
    username: typeof p.username === "string" ? p.username.trim() : d.username,
  };
}

function normalizeDomainList(raw: unknown, fallback: string[]): string[] {
  if (!Array.isArray(raw)) return [...fallback];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = item.trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 200) break;
  }
  return out;
}

export function normalizeBrowserPreferences(raw: unknown): BrowserPreferences {
  const d = cloneDefaultBrowserPreferences();
  if (!raw || typeof raw !== "object") return d;
  const o = raw as Record<string, unknown>;
  const ms = (o.memorySaver && typeof o.memorySaver === "object" ? o.memorySaver : {}) as Record<string, unknown>;
  const lr = (o.linkRouting && typeof o.linkRouting === "object" ? o.linkRouting : {}) as Record<string, unknown>;
  const lc = (o.linkClick && typeof o.linkClick === "object" ? o.linkClick : {}) as Record<string, unknown>;
  const pw = (o.passwords && typeof o.passwords === "object" ? o.passwords : {}) as Record<string, unknown>;
  const ex = (o.extensions && typeof o.extensions === "object" ? o.extensions : {}) as Record<string, unknown>;
  const sg = (o.securityGuard && typeof o.securityGuard === "object" ? o.securityGuard : {}) as Record<string, unknown>;
  const dl = (o.downloads && typeof o.downloads === "object" ? o.downloads : {}) as Record<string, unknown>;
  const rawOverrides =
    o.profileProxyOverrides && typeof o.profileProxyOverrides === "object"
      ? (o.profileProxyOverrides as Record<string, unknown>)
      : {};
  const profileProxyOverrides: Record<string, BrowserProxyRuleConfig> = {};
  for (const [k, v] of Object.entries(rawOverrides)) {
    if (!k.trim() || !v || typeof v !== "object") continue;
    profileProxyOverrides[k.trim()] = normalizeProxyRule(v);
  }
  const rawMaxMb = typeof dl.maxFileSizeMb === "number" ? dl.maxFileSizeMb : Number(dl.maxFileSizeMb);

  return {
    homepage: typeof o.homepage === "string" ? o.homepage.trim() : d.homepage,
    searchEngine:
      o.searchEngine === "google" ||
      o.searchEngine === "bing" ||
      o.searchEngine === "duckduckgo" ||
      o.searchEngine === "baidu"
        ? o.searchEngine
        : d.searchEngine,
    defaultZoom: clampZoom(o.defaultZoom, d.defaultZoom),
    memorySaver: {
      enabled: typeof ms.enabled === "boolean" ? ms.enabled : d.memorySaver.enabled,
      idleHours:
        typeof ms.idleHours === "number" && Number.isFinite(ms.idleHours)
          ? Math.max(0.5, Math.min(72, ms.idleHours))
          : d.memorySaver.idleHours,
    },
    identityMode: o.identityMode === "native" ? "native" : "clean",
    sitePermissions: Array.isArray(o.sitePermissions)
      ? o.sitePermissions.filter((x): x is BrowserSitePermissionEntry =>
          Boolean(x && typeof x === "object" && typeof (x as BrowserSitePermissionEntry).origin === "string")
        )
      : [],
    linkRouting: {
      enabled: typeof lr.enabled === "boolean" ? lr.enabled : d.linkRouting.enabled,
      // Legacy `shiftOpenInApp` (inverted meaning) is intentionally ignored so upgraded
      // profiles adopt the new default: Shift opens externally.
      shiftOpensExternal:
        typeof lr.shiftOpensExternal === "boolean"
          ? lr.shiftOpensExternal
          : d.linkRouting.shiftOpensExternal,
      openInBackground:
        typeof lr.openInBackground === "boolean"
          ? lr.openInBackground
          : d.linkRouting.openInBackground,
      openMode: lr.openMode === "tab" ? "tab" : "split",
    },
    linkClick: {
      primary:
        lc.primary === "menu" || lc.primary === "ctrl-files" ? lc.primary : "open",
      middle:
        lc.middle === "menu" || lc.middle === "open" ? lc.middle : "default",
    },
    localhostWorktreeBadge:
      typeof o.localhostWorktreeBadge === "boolean"
        ? o.localhostWorktreeBadge
        : d.localhostWorktreeBadge,
    pipEnabled: typeof o.pipEnabled === "boolean" ? o.pipEnabled : d.pipEnabled,
    profileScope:
      o.profileScope === "per-repo" || o.profileScope === "per-workspace"
        ? o.profileScope
        : "shared",
    defaultProfileId:
      typeof o.defaultProfileId === "string" && o.defaultProfileId.trim()
        ? o.defaultProfileId.trim()
        : d.defaultProfileId,
    customProfiles: Array.isArray(o.customProfiles)
      ? o.customProfiles.filter((x): x is BrowserCustomProfile =>
          Boolean(x && typeof x === "object" && typeof (x as BrowserCustomProfile).partition === "string")
        )
      : [],
    suggestImportOnLogin:
      typeof o.suggestImportOnLogin === "boolean"
        ? o.suggestImportOnLogin
        : d.suggestImportOnLogin,
    passwords: {
      promptToSave: typeof pw.promptToSave === "boolean" ? pw.promptToSave : d.passwords.promptToSave,
      requireBiometric:
        typeof pw.requireBiometric === "boolean"
          ? pw.requireBiometric
          : d.passwords.requireBiometric,
    },
    sshTrafficRouting: o.sshTrafficRouting === "ssh-host" ? "ssh-host" : "local",
    browserBackend: o.browserBackend === "system-chrome" ? "system-chrome" : "embedded",
    chromeRelayEnabled: typeof o.chromeRelayEnabled === "boolean" ? o.chromeRelayEnabled : d.chromeRelayEnabled,
    ...(typeof o.chromeRelayToken === "string" && o.chromeRelayToken.trim()
      ? { chromeRelayToken: o.chromeRelayToken.trim() }
      : {}),
    extensions: {
      enabled: typeof ex.enabled === "boolean" ? ex.enabled : d.extensions.enabled,
      items: Array.isArray(ex.items)
        ? ex.items.filter((x): x is BrowserExtensionEntry =>
            Boolean(x && typeof x === "object" && typeof (x as BrowserExtensionEntry).path === "string")
          )
        : [],
    },
    proxy: normalizeProxyRule(o.proxy),
    profileProxyOverrides,
    securityGuard: {
      networkPolicy:
        sg.networkPolicy === "strict" || sg.networkPolicy === "permissive"
          ? sg.networkPolicy
          : "balanced",
      requireApprovalForEval:
        typeof sg.requireApprovalForEval === "boolean"
          ? sg.requireApprovalForEval
          : d.securityGuard.requireApprovalForEval,
      uploadWorkspaceGuard:
        typeof sg.uploadWorkspaceGuard === "boolean"
          ? sg.uploadWorkspaceGuard
          : d.securityGuard.uploadWorkspaceGuard,
      blockedDomains: normalizeDomainList(sg.blockedDomains, d.securityGuard.blockedDomains),
      sensitiveDomains: normalizeDomainList(sg.sensitiveDomains, d.securityGuard.sensitiveDomains),
    },
    downloads: {
      customDir: typeof dl.customDir === "string" ? dl.customDir.trim() : d.downloads.customDir,
      saveBotDownloadsInAppData:
        typeof dl.saveBotDownloadsInAppData === "boolean"
          ? dl.saveBotDownloadsInAppData
          : d.downloads.saveBotDownloadsInAppData,
      maxFileSizeMb:
        Number.isFinite(rawMaxMb) && rawMaxMb >= 1 && rawMaxMb <= 10240
          ? Math.round(rawMaxMb)
          : d.downloads.maxFileSizeMb,
      askEachTimeForManual:
        typeof dl.askEachTimeForManual === "boolean"
          ? dl.askEachTimeForManual
          : d.downloads.askEachTimeForManual,
    },
  };
}

export function mergeBrowserPreferences(
  base: BrowserPreferences,
  patch: BrowserPreferencesPatch
): BrowserPreferences {
  const mergedOverrides: Record<string, BrowserProxyRuleConfig> = {
    ...(base.profileProxyOverrides ?? {}),
  };
  if (patch.profileProxyOverrides) {
    // Allow full replacement map when sent from settings UI
    for (const key of Object.keys(mergedOverrides)) {
      if (!Object.prototype.hasOwnProperty.call(patch.profileProxyOverrides, key)) {
        delete mergedOverrides[key];
      }
    }
    for (const [key, val] of Object.entries(patch.profileProxyOverrides)) {
      mergedOverrides[key] = normalizeProxyRule({
        ...(base.profileProxyOverrides?.[key] ?? DEFAULT_BROWSER_PROXY),
        ...val,
      });
    }
  }
  return normalizeBrowserPreferences({
    ...base,
    ...patch,
    memorySaver: { ...base.memorySaver, ...(patch.memorySaver ?? {}) },
    linkRouting: { ...base.linkRouting, ...(patch.linkRouting ?? {}) },
    linkClick: { ...base.linkClick, ...(patch.linkClick ?? {}) },
    passwords: { ...base.passwords, ...(patch.passwords ?? {}) },
    extensions: {
      ...base.extensions,
      ...(patch.extensions ?? {}),
      items: patch.extensions?.items ?? base.extensions.items,
    },
    proxy: { ...base.proxy, ...(patch.proxy ?? {}) },
    profileProxyOverrides: mergedOverrides,
    securityGuard: {
      ...base.securityGuard,
      ...(patch.securityGuard ?? {}),
      blockedDomains: patch.securityGuard?.blockedDomains ?? base.securityGuard.blockedDomains,
      sensitiveDomains: patch.securityGuard?.sensitiveDomains ?? base.securityGuard.sensitiveDomains,
    },
    downloads: { ...base.downloads, ...(patch.downloads ?? {}) },
    sitePermissions: patch.sitePermissions ?? base.sitePermissions,
    customProfiles: patch.customProfiles ?? base.customProfiles,
  });
}
