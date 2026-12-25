import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadLoginShellPath, mergePathLists } from "@haoagent/shared/local-executable";
import {
  buildElectronRelaunchArgs,
  clearElectronRunAsNodeInPlace,
  detectDesktopRuntimeMode,
  ELECTRON_RELAUNCH_GUARD_KEY,
  ELECTRON_RUN_AS_NODE_KEY,
  stripElectronRunAsNode,
} from "./electron-env.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function relaunchWithoutRunAsNode(): void {
  if (process.env[ELECTRON_RELAUNCH_GUARD_KEY] === "1") {
    console.error(
      `[haoAgent Desktop] Failed to relaunch Electron out of ${ELECTRON_RUN_AS_NODE_KEY} mode.\n` +
        `Please unset ${ELECTRON_RUN_AS_NODE_KEY} and try again:\n` +
        `  PowerShell: Remove-Item Env:\\${ELECTRON_RUN_AS_NODE_KEY}; pnpm dev:desktop\n` +
        `  Bash/Zsh:   env -u ${ELECTRON_RUN_AS_NODE_KEY} pnpm dev:desktop`
    );
    process.exit(1);
  }

  const { env: cleanEnv, activeValue } = stripElectronRunAsNode(process.env);
  cleanEnv[ELECTRON_RELAUNCH_GUARD_KEY] = "1";

  const detected =
    activeValue !== undefined ? `${ELECTRON_RUN_AS_NODE_KEY}=${activeValue}` : ELECTRON_RUN_AS_NODE_KEY;
  console.warn(
    `[haoAgent Desktop] Detected ${detected} in environment; clearing it and relaunching Electron in desktop mode...`
  );

  const appDir = path.resolve(__dirname, "..");
  const args = buildElectronRelaunchArgs(appDir, process.argv);
  const child = spawn(process.execPath, args, {
    env: cleanEnv,
    stdio: "inherit",
    windowsHide: false,
  });

  let childClosed = false;
  child.on("error", (err) => {
    childClosed = true;
    console.error("[haoAgent Desktop] Failed to relaunch Electron:", err);
    process.exit(1);
  });

  child.on("close", (code, signal) => {
    childClosed = true;
    if (code === null) {
      console.error(`[haoAgent Desktop] Relaunched Electron exited with signal ${signal}`);
      process.exit(1);
    }
    process.exit(code);
  });

  const signals: NodeJS.Signals[] =
    process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGUSR2"];
  for (const signal of signals) {
    process.on(signal, () => {
      if (!childClosed) {
        child.kill(signal);
      }
    });
  }
}

const mode = detectDesktopRuntimeMode();
if (mode === "electron-run-as-node") {
  relaunchWithoutRunAsNode();
} else if (mode === "node") {
  console.error(
    `[haoAgent Desktop] This entry point must be launched with Electron, not plain Node.js. Run "pnpm dev:desktop" instead.`
  );
  process.exit(1);
} else {
  clearElectronRunAsNodeInPlace(process.env);
  delete process.env[ELECTRON_RELAUNCH_GUARD_KEY];
  // macOS/Linux GUI launches (Finder, Dock, .desktop) inherit a minimal PATH;
  // merge the login shell PATH so terminal/agent probes in the main process
  // find CLIs installed via nvm/fnm/Homebrew/custom dirs. Children (daemon,
  // terminal hosts) inherit the merged PATH from here.
  if (process.platform !== "win32") {
    const loginPath = loadLoginShellPath();
    if (loginPath) {
      process.env.PATH = mergePathLists(process.env.PATH ?? "", loginPath, process.platform);
    }
  }
  await import("./desktop-app.js");
}
