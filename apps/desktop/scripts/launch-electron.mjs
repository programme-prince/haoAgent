import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ELECTRON_RUN_AS_NODE_KEY = "ELECTRON_RUN_AS_NODE";

export function stripElectronRunAsNode(env = process.env) {
  const cleaned = {};
  let activeValue;
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === ELECTRON_RUN_AS_NODE_KEY) {
      if (activeValue === undefined && typeof value === "string" && value !== "" && value !== "0") {
        activeValue = value;
      }
      continue;
    }
    cleaned[key] = value;
  }
  return { env: cleaned, activeValue };
}

export function launchElectron(args = process.argv.slice(2), options = {}) {
  const {
    env = process.env,
    cwd = process.cwd(),
    warn = console.warn,
    error = console.error,
    spawnImpl = spawn,
    resolveElectronPath = () => createRequire(import.meta.url)("electron"),
    exit = (code) => process.exit(code),
    registerSignal = (signal, handler) => process.on(signal, handler),
    platform = process.platform,
  } = options;

  const { env: cleanEnv, activeValue } = stripElectronRunAsNode(env);
  if (activeValue !== undefined) {
    warn(
      `[haoAgent Desktop] Detected ${ELECTRON_RUN_AS_NODE_KEY}=${activeValue} in environment; clearing it before launching Electron.`
    );
  }

  let electronPath;
  try {
    electronPath = resolveElectronPath();
  } catch (err) {
    error("[haoAgent Desktop] Failed to resolve Electron executable:", err);
    exit(1);
    return null;
  }

  const finalArgs = args.length > 0 ? args : ["."];
  const child = spawnImpl(electronPath, finalArgs, {
    cwd,
    env: cleanEnv,
    stdio: "inherit",
    windowsHide: false,
  });

  let childClosed = false;
  child.on("error", (err) => {
    childClosed = true;
    error(`[haoAgent Desktop] Failed to launch Electron (${electronPath}):`, err);
    exit(1);
  });

  child.on("close", (code, signal) => {
    childClosed = true;
    if (code === null) {
      error(`[haoAgent Desktop] Electron exited with signal ${signal}`);
      exit(1);
      return;
    }
    exit(code);
  });

  const signals = platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGUSR2"];
  for (const signal of signals) {
    registerSignal(signal, () => {
      if (!childClosed) {
        child.kill(signal);
      }
    });
  }

  return child;
}

function isDirectExecution() {
  if (typeof process.argv[1] !== "string") return false;
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  const entryPath = path.resolve(process.argv[1]);
  return process.platform === "win32"
    ? selfPath.toLowerCase() === entryPath.toLowerCase()
    : selfPath === entryPath;
}

if (isDirectExecution()) {
  launchElectron();
}
