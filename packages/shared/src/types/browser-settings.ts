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
    shiftOpenInApp: boolean;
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
    shiftOpenInApp: true,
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
      shiftOpenInApp: z.boolean().optional(),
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
});
export type BrowserPreferencesPatch = z.infer<typeof BrowserPreferencesPatchSchema>;

function clampZoom(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0.5, Math.min(2, Math.round(n * 100) / 100));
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
      shiftOpenInApp:
        typeof lr.shiftOpenInApp === "boolean" ? lr.shiftOpenInApp : d.linkRouting.shiftOpenInApp,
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
  };
}

export function mergeBrowserPreferences(
  base: BrowserPreferences,
  patch: BrowserPreferencesPatch
): BrowserPreferences {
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
    sitePermissions: patch.sitePermissions ?? base.sitePermissions,
    customProfiles: patch.customProfiles ?? base.customProfiles,
  });
}
