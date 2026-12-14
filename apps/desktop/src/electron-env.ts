export const ELECTRON_RUN_AS_NODE_KEY = "ELECTRON_RUN_AS_NODE";
export const ELECTRON_RELAUNCH_GUARD_KEY = "HAOAGENT_ELECTRON_RELAUNCHED";

export type DesktopRuntimeMode = "electron-main" | "electron-run-as-node" | "node";

export interface DesktopProcessInfo {
  type?: string;
  versions?: {
    electron?: string;
  };
}

export interface SanitizedElectronEnv {
  env: NodeJS.ProcessEnv;
  activeValue?: string;
}

export function isTruthyRunAsNodeValue(value: string | undefined): value is string {
  return typeof value === "string" && value !== "" && value !== "0";
}

export function stripElectronRunAsNode(env: NodeJS.ProcessEnv = process.env): SanitizedElectronEnv {
  const cleaned: NodeJS.ProcessEnv = {};
  let activeValue: string | undefined;

  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === ELECTRON_RUN_AS_NODE_KEY) {
      if (activeValue === undefined && isTruthyRunAsNodeValue(value)) {
        activeValue = value;
      }
      continue;
    }
    cleaned[key] = value;
  }

  return { env: cleaned, activeValue };
}

export function clearElectronRunAsNodeInPlace(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === ELECTRON_RUN_AS_NODE_KEY) {
      delete env[key];
    }
  }
}

export function detectDesktopRuntimeMode(proc: DesktopProcessInfo = process as DesktopProcessInfo): DesktopRuntimeMode {
  if (proc.type === "browser") return "electron-main";
  if (proc.versions?.electron) return "electron-run-as-node";
  return "node";
}

export function buildElectronRelaunchArgs(appDir: string, argv: readonly string[] = process.argv): string[] {
  return [appDir, ...argv.slice(2)];
}
