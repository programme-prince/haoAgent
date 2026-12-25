import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BrowserImportProfile, BrowserImportSourceId } from "@haoagent/shared";

interface BrowserRootSpec {
  id: BrowserImportSourceId;
  name: string;
  win?: string[];
  mac?: string[];
  linux?: string[];
  linuxAlt?: string[][];
  kind: "chromium" | "firefox";
}

const BROWSER_ROOTS: BrowserRootSpec[] = [
  {
    id: "chrome",
    name: "Google Chrome",
    kind: "chromium",
    win: ["Google", "Chrome", "User Data"],
    mac: ["Library", "Application Support", "Google", "Chrome"],
    linux: [".config", "google-chrome"],
    linuxAlt: [[".var", "app", "com.google.Chrome", "config", "google-chrome"]],
  },
  {
    id: "edge",
    name: "Microsoft Edge",
    kind: "chromium",
    win: ["Microsoft", "Edge", "User Data"],
    mac: ["Library", "Application Support", "Microsoft Edge"],
    linux: [".config", "microsoft-edge"],
    linuxAlt: [[".var", "app", "com.microsoft.Edge", "config", "microsoft-edge"]],
  },
  {
    id: "brave",
    name: "Brave",
    kind: "chromium",
    win: ["BraveSoftware", "Brave-Browser", "User Data"],
    mac: ["Library", "Application Support", "BraveSoftware", "Brave-Browser"],
    linux: [".config", "BraveSoftware", "Brave-Browser"],
    linuxAlt: [
      [".var", "app", "com.brave.Browser", "config", "BraveSoftware", "Brave-Browser"],
      ["snap", "brave", "current", ".config", "BraveSoftware", "Brave-Browser"],
    ],
  },
  {
    id: "vivaldi",
    name: "Vivaldi",
    kind: "chromium",
    win: ["Vivaldi", "User Data"],
    mac: ["Library", "Application Support", "Vivaldi"],
    linux: [".config", "vivaldi"],
    linuxAlt: [[".var", "app", "com.vivaldi.Vivaldi", "config", "vivaldi"]],
  },
  {
    id: "chromium",
    name: "Chromium",
    kind: "chromium",
    win: ["Chromium", "User Data"],
    mac: ["Library", "Application Support", "Chromium"],
    linux: [".config", "chromium"],
    linuxAlt: [
      ["snap", "chromium", "common", "chromium"],
      [".var", "app", "org.chromium.Chromium", "config", "chromium"],
    ],
  },
  {
    id: "firefox",
    name: "Mozilla Firefox",
    kind: "firefox",
    win: ["Mozilla", "Firefox"],
    mac: ["Library", "Application Support", "Firefox"],
    linux: [".mozilla", "firefox"],
    linuxAlt: [
      ["snap", "firefox", "common", ".mozilla", "firefox"],
      [".var", "app", "org.mozilla.firefox", ".mozilla", "firefox"],
    ],
  },
];

export function isSafeProfileDirName(name: string): boolean {
  if (!name || name.length > 128) return false;
  if (name === "." || name === "..") return false;
  if (/[\\/]/.test(name) || name.includes("..")) return false;
  return true;
}

export function resolveBrowserUserDataDir(browserId: BrowserImportSourceId): {
  spec: BrowserRootSpec;
  dir: string;
} | null {
  const spec = BROWSER_ROOTS.find((b) => b.id === browserId);
  if (!spec) return null;
  if (process.platform === "win32" && spec.win) {
    const base =
      spec.kind === "firefox"
        ? process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming")
        : process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return { spec, dir: path.join(base, ...spec.win) };
  }
  if (process.platform === "darwin" && spec.mac) {
    return { spec, dir: path.join(os.homedir(), ...spec.mac) };
  }
  if (spec.linux) {
    const home = os.homedir();
    const candidates = [spec.linux, ...(spec.linuxAlt ?? [])].map((parts) => path.join(home, ...parts));
    const existing = candidates.find((dir) => fs.existsSync(dir));
    return { spec, dir: existing ?? candidates[0] };
  }
  return null;
}

export function resolveProfilePath(browserId: BrowserImportSourceId, profileDir: string): {
  browserName: string;
  kind: "chromium" | "firefox";
  userDataDir: string;
  profilePath: string;
} | null {
  if (!isSafeProfileDirName(profileDir)) return null;
  const root = resolveBrowserUserDataDir(browserId);
  if (!root) return null;
  const searchRoots =
    root.spec.kind === "firefox"
      ? [path.resolve(root.dir, "Profiles"), path.resolve(root.dir)]
      : [path.resolve(root.dir)];
  for (const resolvedRoot of searchRoots) {
    const candidate = path.resolve(resolvedRoot, profileDir);
    if (!candidate.startsWith(resolvedRoot + path.sep)) continue;
    if (fs.existsSync(candidate)) {
      return {
        browserName: root.spec.name,
        kind: root.spec.kind,
        userDataDir: root.dir,
        profilePath: candidate,
      };
    }
  }
  return null;
}

export function findCookiesDbPath(profilePath: string, kind: "chromium" | "firefox"): string | null {
  if (kind === "firefox") {
    const p = path.join(profilePath, "cookies.sqlite");
    return fs.existsSync(p) ? p : null;
  }
  const networkCookies = path.join(profilePath, "Network", "Cookies");
  if (fs.existsSync(networkCookies)) return networkCookies;
  const legacyCookies = path.join(profilePath, "Cookies");
  if (fs.existsSync(legacyCookies)) return legacyCookies;
  return null;
}

export function findHistoryDbPath(profilePath: string, kind: "chromium" | "firefox"): string | null {
  const fileName = kind === "firefox" ? "places.sqlite" : "History";
  const p = path.join(profilePath, fileName);
  return fs.existsSync(p) ? p : null;
}

export function findLoginDataPaths(profilePath: string): string[] {
  const out: string[] = [];
  for (const name of ["Login Data", "Login Data For Account"]) {
    const p = path.join(profilePath, name);
    if (fs.existsSync(p)) out.push(p);
  }
  return out;
}

function detectChromiumProfiles(spec: BrowserRootSpec, userDataDir: string): BrowserImportProfile[] {
  const localStatePath = path.join(userDataDir, "Local State");
  if (!fs.existsSync(localStatePath)) return [];
  let state: {
    profile?: {
      last_used?: string;
      info_cache?: Record<string, { name?: string; user_name?: string; active_time?: number }>;
    };
  };
  try {
    state = JSON.parse(fs.readFileSync(localStatePath, "utf8"));
  } catch {
    return [];
  }
  const cache = state.profile?.info_cache;
  if (!cache || typeof cache !== "object") return [];
  const lastUsedDir = state.profile?.last_used;
  const results: BrowserImportProfile[] = [];

  for (const [profileDir, info] of Object.entries(cache)) {
    if (!isSafeProfileDirName(profileDir)) continue;
    const profilePath = path.join(userDataDir, profileDir);
    if (!fs.existsSync(profilePath)) continue;

    const canDecryptChromium = process.platform === "win32";
    const cookies = Boolean(findCookiesDbPath(profilePath, "chromium")) && canDecryptChromium;
    const history = Boolean(findHistoryDbPath(profilePath, "chromium"));
    const passwords = findLoginDataPaths(profilePath).length > 0 && canDecryptChromium;
    const extensions = fs.existsSync(path.join(profilePath, "Extensions"));
    const unsupportedReasons: BrowserImportProfile["unsupportedReasons"] = canDecryptChromium
      ? undefined
      : {
          ...(findCookiesDbPath(profilePath, "chromium") ? { cookies: "platform_unsupported" as const } : {}),
          ...(findLoginDataPaths(profilePath).length > 0 ? { passwords: "platform_unsupported" as const } : {}),
        };

    results.push({
      browserId: spec.id,
      browserName: spec.name,
      profileDir,
      displayName: (info?.name || profileDir).trim(),
      email: info?.user_name ? String(info.user_name).trim() || undefined : undefined,
      lastUsed: profileDir === lastUsedDir ? Number.MAX_SAFE_INTEGER : Number(info?.active_time || 0),
      available: { cookies, passwords, history, extensions },
      ...(unsupportedReasons && Object.keys(unsupportedReasons).length > 0 ? { unsupportedReasons } : {}),
    });
  }

  return results.sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0));
}

function detectFirefoxProfiles(spec: BrowserRootSpec, rootDir: string): BrowserImportProfile[] {
  const iniPath = path.join(rootDir, "profiles.ini");
  if (!fs.existsSync(iniPath)) return [];
  let raw = "";
  try {
    raw = fs.readFileSync(iniPath, "utf8");
  } catch {
    return [];
  }
  const results: BrowserImportProfile[] = [];
  let current: Record<string, string> = {};
  const flush = () => {
    const relPath = current.Path || "";
    if (!relPath) return;
    const isRelative = current.IsRelative !== "0";
    const fullPath = isRelative ? path.join(rootDir, relPath) : relPath;
    if (!fs.existsSync(fullPath)) return;
    const profileDir = path.basename(fullPath);
    if (!isSafeProfileDirName(profileDir)) return;
    const cookies = Boolean(findCookiesDbPath(fullPath, "firefox"));
    const history = Boolean(findHistoryDbPath(fullPath, "firefox"));
    if (!cookies && !history) return;
    results.push({
      browserId: spec.id,
      browserName: spec.name,
      profileDir,
      displayName: (current.Name || profileDir).trim(),
      lastUsed: current.Default === "1" ? 1 : 0,
      available: {
        cookies,
        passwords: false,
        history,
        extensions: false,
      },
    });
  };
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("[")) {
      flush();
      current = {};
      continue;
    }
    const eq = trimmed.indexOf("=");
    if (eq > 0) {
      current[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
  }
  flush();
  return results.sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0));
}

export function getBrowserImportCapabilities() {
  return {
    chromiumDecrypt: process.platform === "win32",
    firefoxCookies: true,
    cookieFile: true,
    passwordCsv: true,
    history: true,
  };
}

export function detectAllBrowserProfiles(): BrowserImportProfile[] {
  const all: BrowserImportProfile[] = [];
  for (const spec of BROWSER_ROOTS) {
    const resolved = resolveBrowserUserDataDir(spec.id);
    if (!resolved || !fs.existsSync(resolved.dir)) continue;
    const found =
      spec.kind === "firefox"
        ? detectFirefoxProfiles(spec, resolved.dir)
        : detectChromiumProfiles(spec, resolved.dir);
    all.push(...found);
  }
  return all;
}
