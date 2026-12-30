import { execFile, spawn, type SpawnOptions } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  executableEnvValue,
  locateLocalExecutables,
  mergePathLists,
  resolveBundledNodeBinDir,
} from "@haoagent/shared/local-executable";
import { windowsCommandInterpreter, withoutElectronRunAsNode } from "./shared/process.js";

const execFileAsync = promisify(execFile);

export function bundledNodeLayout(root: string, platform: NodeJS.Platform) {
  const windows = platform === "win32";
  const paths = windows ? path.win32 : path.posix;
  const binDir = windows ? root : paths.join(root, "bin");
  return {
    binDir,
    node: paths.join(binDir, windows ? "node.exe" : "node"),
    npmCli: paths.join(root, ...(windows ? [] : ["lib"]), "node_modules", "npm", "bin", "npm-cli.js"),
  };
}

function bundledNode(env: NodeJS.ProcessEnv) {
  const root = env.HAOAGENT_BUNDLED_NODE_DIR;
  if (!root || !path.isAbsolute(root)) return undefined;
  const layout = bundledNodeLayout(root, process.platform);
  try {
    if (!statSync(layout.node).isFile() || !statSync(layout.npmCli).isFile()) return undefined;
    accessSync(layout.node, constants.X_OK);
    return layout;
  } catch {
    return undefined;
  }
}

function resolvePathEnvKey(env: NodeJS.ProcessEnv | undefined, windows: boolean): string {
  if (!windows || !env) return "PATH";
  return Object.keys(env).sort().find((entry) => entry.toUpperCase() === "PATH") ?? "PATH";
}

export function withNpmAgentPath(
  env: Record<string, string> | undefined,
  prefix: string,
  inherited: NodeJS.ProcessEnv = process.env,
): Record<string, string> | undefined {
  const node = bundledNode(inherited);
  const windows = process.platform === "win32";
  const managedBin = windows ? prefix : path.join(prefix, "bin");
  if (!node && !existsSync(managedBin)) return env;
  const pathKey = resolvePathEnvKey(env && executableEnvValue(env, "PATH", windows) !== undefined ? env : inherited, windows);
  const current = (env && executableEnvValue(env, "PATH", windows)) ?? executableEnvValue(inherited, "PATH", windows) ?? "";
  return {
    ...env,
    [pathKey]: mergePathLists(mergePathLists(current, managedBin), node?.binDir ?? ""),
  };
}

/**
 * Append the bundled Node.js bin directory strictly at the tail of PATH for
 * non-npm runtimes without adding the managed npm CLI directory.
 */
export function withBundledNodeFallbackPath(
  env: Record<string, string> | undefined,
  inherited: NodeJS.ProcessEnv = process.env,
): Record<string, string> | undefined {
  const nodeBin = resolveBundledNodeBinDir(inherited, process.platform);
  if (!nodeBin || !existsSync(nodeBin)) return env;
  const windows = process.platform === "win32";
  const pathKey = resolvePathEnvKey(env && executableEnvValue(env, "PATH", windows) !== undefined ? env : inherited, windows);
  const current = (env && executableEnvValue(env, "PATH", windows)) ?? executableEnvValue(inherited, "PATH", windows) ?? "";
  return {
    ...env,
    [pathKey]: mergePathLists(current, nodeBin),
  };
}

export interface NpmCommand {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  bundled: boolean;
}

function windowsNpmShim(npm: NpmCommand, args: string[]) {
  if (process.platform !== "win32" || !/\.(cmd|bat)$/i.test(npm.file)) return;
  if (!path.isAbsolute(npm.file)) throw new Error("Invalid npm command path");

  // Invoke the exact shim that passed preflight. Expand each argument once inside
  // quotes with delayed expansion off. Only generated variable names enter the command string.
  const argPrefix = "HAOAGENT_NPM_ARG_";
  const env = { ...npm.env };
  // Windows treats differently cased names as duplicates when building the child environment.
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith(argPrefix)) delete env[key];
  }
  const values = [npm.file, ...npm.args, ...args];
  for (const [index, value] of values.entries()) {
    if (/[\0"\r\n]/.test(value)) throw new Error("Invalid npm command argument");
    // The native program called by the shim decodes a quoted argv using Windows' backslash rules.
    let end = value.length;
    while (end > 0 && value[end - 1] === "\\") end--;
    env[`${argPrefix}${index}`] = value + value.slice(end);
  }
  const refs = Array.from({ length: values.length }, (_, index) => `"%${argPrefix}${index}%"`);
  return {
    executable: windowsCommandInterpreter(),
    commandArgs: ["/d", "/v:off", "/s", "/c", `"${refs.join(" ")}"`],
    env,
  };
}

export function execNpm(npm: NpmCommand, args: string[]) {
  const shim = windowsNpmShim(npm, args);
  const options = {
    timeout: 4000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    shell: false,
  } as const;
  return shim
    ? execFileAsync(shim.executable, shim.commandArgs, { ...options, env: shim.env, windowsVerbatimArguments: true })
    : execFileAsync(npm.file, [...npm.args, ...args], { ...options, env: npm.env });
}

export function spawnNpm(npm: NpmCommand, args: string[], options: SpawnOptions) {
  const shim = windowsNpmShim(npm, args);
  return shim
    ? spawn(shim.executable, shim.commandArgs, { ...options, env: shim.env, shell: false, windowsVerbatimArguments: true })
    : spawn(npm.file, [...npm.args, ...args], { ...options, env: npm.env, shell: false, windowsVerbatimArguments: false });
}

async function isWorkingNpm(npm: NpmCommand): Promise<boolean> {
  try {
    const { stdout } = await execNpm(npm, ["--version"]);
    return /^\d+\.\d+\.\d+\b/m.test(stdout.trim());
  } catch {
    return false;
  }
}

export async function resolveNpmCommand(env: NodeJS.ProcessEnv = process.env): Promise<NpmCommand | undefined> {
  const cleanEnv = withoutElectronRunAsNode(env);
  const node = bundledNode(env);
  if (node) {
    const windows = process.platform === "win32";
    const pathKey = resolvePathEnvKey(cleanEnv, windows);
    const currentPath = executableEnvValue(cleanEnv, "PATH", windows) ?? "";
    const bundled = {
      file: node.node,
      args: [node.npmCli],
      env: { ...cleanEnv, [pathKey]: mergePathLists(node.binDir, currentPath) },
      bundled: true,
    };
    if (await isWorkingNpm(bundled)) return bundled;
  }

  const file = locateLocalExecutables("npm", { env: cleanEnv })[0];
  if (file) {
    const system = { file, args: [], env: cleanEnv, bundled: false };
    if (await isWorkingNpm(system)) return system;
  }
}
