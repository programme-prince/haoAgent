import type {
  BrowserPreferences,
  BrowserProfileId,
} from "@haoagent/shared";

export type LinkKind = "http" | "file";
export type LinkClickButton = "primary" | "middle";

export type LinkClickAction =
  | "menu"
  | "open-embedded"
  | "open-external"
  | "open-file"
  | "ignore"
  | "native";

export interface ResolveLinkClickInput {
  kind: LinkKind;
  button: LinkClickButton;
  shiftKey: boolean;
  ctrlOrMetaKey: boolean;
  linkRouting: BrowserPreferences["linkRouting"];
  linkClick: BrowserPreferences["linkClick"];
}

export function isHttpUrl(raw: string | null | undefined): boolean {
  if (!raw || typeof raw !== "string") return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function sanitizeBrowserHomepage(raw: string | null | undefined): string {
  if (!raw || typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
    return "";
  } catch {
    return "";
  }
}

export function isLocalhostUrl(raw: string | null | undefined): boolean {
  if (!raw || typeof raw !== "string") return false;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "0.0.0.0";
  } catch {
    return false;
  }
}

export function resolveHttpDestination(
  shiftKey: boolean,
  linkRouting: BrowserPreferences["linkRouting"]
): "open-embedded" | "open-external" {
  if (!linkRouting.enabled) {
    // Routing disabled: every http(s) click goes to the system browser.
    return "open-external";
  }
  if (shiftKey && linkRouting.shiftOpensExternal) {
    return "open-external";
  }
  return "open-embedded";
}

export function resolveLinkClickAction(input: ResolveLinkClickInput): LinkClickAction {
  const { kind, button, shiftKey, ctrlOrMetaKey, linkRouting, linkClick } = input;

  if (button === "middle") {
    if (linkClick.middle === "default") return "native";
    if (linkClick.middle === "menu") return "menu";
    return kind === "file" ? "open-file" : resolveHttpDestination(shiftKey, linkRouting);
  }

  // Primary click
  if (linkClick.primary === "menu") {
    return "menu";
  }
  if (kind === "file") {
    if (linkClick.primary === "ctrl-files" && !ctrlOrMetaKey) {
      return "ignore";
    }
    return "open-file";
  }
  return resolveHttpDestination(shiftKey, linkRouting);
}

/** Stable short hash (FNV-1a 32-bit hex) for browser session partition names. */
function shortPartitionHash(raw: string): string {
  const normalized = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  let h = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i += 1) {
    h ^= normalized.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

const BUILTIN_PARTITIONS: Record<BrowserProfileId, string> = {
  default: "persist:haoagent-browser-default",
  work: "persist:haoagent-browser-work",
  isolated: "haoagent-browser-isolated",
};

export function resolveBrowserTabPartition(
  prefs: Pick<BrowserPreferences, "profileScope" | "defaultProfileId" | "customProfiles"> | undefined,
  context: {
    profileId?: BrowserProfileId;
    repoRoot?: string;
    workspaceRoot?: string;
  }
): { profileId: BrowserProfileId; partition: string } {
  const requestedId = context.profileId;
  // Explicit non-default profile (e.g. work or isolated) always wins.
  if (requestedId && requestedId !== "default") {
    return {
      profileId: requestedId,
      partition: BUILTIN_PARTITIONS[requestedId] ?? BUILTIN_PARTITIONS.default,
    };
  }

  if (prefs?.profileScope === "per-repo" && context.repoRoot?.trim()) {
    return {
      profileId: "default",
      partition: `persist:haoagent-browser-repo-${shortPartitionHash(context.repoRoot)}`,
    };
  }

  if (prefs?.profileScope === "per-workspace" && context.workspaceRoot?.trim()) {
    return {
      profileId: "default",
      partition: `persist:haoagent-browser-ws-${shortPartitionHash(context.workspaceRoot)}`,
    };
  }

  const defaultId = prefs?.defaultProfileId;
  if (defaultId === "work" || defaultId === "isolated") {
    return {
      profileId: defaultId,
      partition: BUILTIN_PARTITIONS[defaultId],
    };
  }
  if (defaultId && defaultId !== "default") {
    const custom = prefs?.customProfiles?.find((p) => p.id === defaultId);
    if (custom?.partition) {
      return { profileId: "default", partition: custom.partition };
    }
  }

  return { profileId: "default", partition: BUILTIN_PARTITIONS.default };
}
