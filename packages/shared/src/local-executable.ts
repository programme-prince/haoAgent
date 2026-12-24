import { accessSync, constants, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const windowsExtensions = [".exe", ".com", ".cmd", ".bat"];

export function executableEnvValue(env: NodeJS.ProcessEnv, key: string, windows: boolean): string | undefined {
  if (!windows) return env[key];
  // Match Node's convention when an environment contains both Path and PATH.
  const actualKey = Object.keys(env).sort().find((entry) => entry.toUpperCase() === key.toUpperCase());
  return actualKey === undefined ? undefined : env[actualKey];
}

function globalBinDirectories(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): string[] {
  const windows = platform === "win32";
  const get = (key: string) => executableEnvValue(env, key, windows);
  const under = (base: string | undefined, ...parts: string[]) => base && path.join(base, ...parts);
  const npmPrefix = get("NPM_CONFIG_PREFIX") || get("npm_config_prefix");
  const localData = get("LOCALAPPDATA") || path.join(home, "AppData", "Local");
  const appData = get("APPDATA") || path.join(home, "AppData", "Roaming");
  const xdgData = get("XDG_DATA_HOME") || path.join(home, ".local", "share");
  const dirs = [
    windows ? npmPrefix : under(npmPrefix, "bin"),
    get("PNPM_HOME"),
    under(get("VOLTA_HOME") || path.join(home, ".volta"), "bin"),
    get("FNM_MULTISHELL_PATH"),
    get("NVM_BIN"),
    windows ? get("NVM_SYMLINK") : under(get("NVM_DIR"), "current", "bin"),
    under(get("BUN_INSTALL") || path.join(home, ".bun"), "bin"),
    ...(windows ? [
      under(appData, "npm"),
      under(localData, "pnpm"),
      under(localData, "Yarn", "bin"),
      under(get("SCOOP") || path.join(home, "scoop"), "shims"),
      under(get("SCOOP_GLOBAL"), "shims"),
      under(get("ProgramFiles"), "nodejs"),
      under(get("ProgramFiles(x86)"), "nodejs"),
    ] : [
      under(get("FNM_DIR") || path.join(xdgData, "fnm"), "aliases", "default", "bin"),
      path.join(xdgData, "pnpm"),
      path.join(xdgData, "mise", "shims"),
      path.join(home, ".npm-global", "bin"),
      path.join(home, ".yarn", "bin"),
      path.join(home, ".asdf", "shims"),
      ...(platform === "darwin" ? ["/opt/homebrew/bin", path.join(home, "Library", "pnpm")] : []),
      "/usr/local/bin", "/usr/bin", "/bin",
    ]),
    path.join(home, ".local", "bin"),
  ];
  return dirs.filter((entry): entry is string => Boolean(entry));
}

export function locateLocalExecutables(
  binary: string,
  options: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    home?: string;
    cwd?: string;
    extraWindowsExtensions?: readonly string[];
  } = {},
): string[] {
  const { env = process.env, platform = process.platform, home = os.homedir(), cwd = process.cwd() } = options;
  const command = binary.trim();
  if (!command || /[\0\r\n"]/.test(command)) return [];

  const windows = platform === "win32";
  const explicitPath = path.isAbsolute(command) || command.includes("/") || (windows && /[\\:]/.test(command));
  const supportedExtensions = [...windowsExtensions, ...(options.extraWindowsExtensions ?? [])];
  const extensions = (executableEnvValue(env, "PATHEXT", windows) ?? windowsExtensions.join(";"))
    .split(";").map((extension) => extension.trim().toLowerCase());
  const names = windows && !path.extname(command)
    ? [...new Set([...extensions, ...(options.extraWindowsExtensions ?? [])])]
        .filter((extension) => supportedExtensions.includes(extension))
        .map((extension) => command + extension)
    : [command];

  const searchPath = executableEnvValue(env, "PATH", windows) ?? "";
  const directories = explicitPath ? [cwd] : [
    ...searchPath.split(windows ? ";" : ":").map((dir) => dir.trim().replace(/^"(.*)"$/, "$1")),
    ...globalBinDirectories(env, platform, home),
  ].filter((dir) => path.isAbsolute(dir));

  const seen = new Set<string>();
  const results: string[] = [];
  for (const dir of directories) {
    for (const name of names) {
      const candidate = path.resolve(dir, name);
      const key = windows ? candidate.toLowerCase() : candidate;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        if (!statSync(candidate).isFile()) continue;
        if (!windows) accessSync(candidate, constants.X_OK);
        results.push(candidate);
      } catch {
        // Missing, unreadable or non-executable candidate.
      }
    }
  }
  return results;
}
