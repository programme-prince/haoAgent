import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { executableEnvValue, locateLocalExecutables, mergePathLists } from "@haoagent/shared/local-executable";
import { withoutElectronRunAsNode } from "./shared/process.js";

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

export function withNpmAgentPath(
  env: Record<string, string> | undefined,
  prefix: string,
  inherited: NodeJS.ProcessEnv = process.env,
): Record<string, string> | undefined {
  const node = bundledNode(inherited);
  const windows = process.platform === "win32";
  const managedBin = windows ? prefix : path.join(prefix, "bin");
  if (!node && !existsSync(managedBin)) return env;
  const current = (env && executableEnvValue(env, "PATH", windows)) ?? executableEnvValue(inherited, "PATH", windows) ?? "";
  return {
    ...env,
    PATH: mergePathLists(mergePathLists(node?.binDir ?? "", current), managedBin),
  };
}

export interface NpmCommand {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  bundled: boolean;
}

export function npmInvocation(npm: NpmCommand, args: string[]) {
  if (process.platform !== "win32" || !/\.(cmd|bat)$/i.test(npm.file)) {
    return { file: npm.file, args: [...npm.args, ...args], env: npm.env };
  }
  // Invoke the exact shim that passed preflight. Expand each argument once inside
  // quotes so custom npm prefixes can contain spaces, ampersands or percent signs.
  const env = { ...npm.env };
  const refs = [npm.file, ...npm.args, ...args].map((value, index) => {
    if (/[\0"\r\n]/.test(value)) throw new Error("Invalid npm command argument");
    const key = `HAOAGENT_NPM_ARG_${index}`;
    env[key] = value.replace(/\\+$/, "$&$&");
    return `"%${key}%"`;
  });
  const systemRoot = executableEnvValue(env, "SystemRoot", true);
  const cmd = systemRoot && path.isAbsolute(systemRoot) ? path.join(systemRoot, "System32", "cmd.exe") : "cmd.exe";
  return { file: cmd, args: ["/d", "/v:off", "/s", "/c", `"${refs.join(" ")}"`], env, windowsVerbatimArguments: true };
}

export function execNpm(npm: NpmCommand, args: string[]) {
  const invocation = npmInvocation(npm, args);
  return execFileAsync(invocation.file, invocation.args, {
    env: invocation.env,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    timeout: 4000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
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
    const currentPath = executableEnvValue(cleanEnv, "PATH", process.platform === "win32") ?? "";
    const bundled = {
      file: node.node,
      args: [node.npmCli],
      env: { ...cleanEnv, PATH: mergePathLists(node.binDir, currentPath) },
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
