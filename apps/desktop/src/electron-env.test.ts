import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  buildElectronRelaunchArgs,
  clearElectronRunAsNodeInPlace,
  detectDesktopRuntimeMode,
  stripElectronRunAsNode,
} from "./electron-env.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("electron-env helpers", () => {
  it("strips ELECTRON_RUN_AS_NODE case-insensitively without mutating input", () => {
    const original: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      ELECTRON_RUN_AS_NODE: "1",
      electron_run_as_node: "true",
      HAOAGENT_PORT: "18790",
    };

    const { env, activeValue } = stripElectronRunAsNode(original);

    expect(activeValue).toBe("1");
    expect(env).toEqual({
      PATH: "/usr/bin",
      HAOAGENT_PORT: "18790",
    });
    expect(original.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(original.electron_run_as_node).toBe("true");
  });

  it("strips falsy ELECTRON_RUN_AS_NODE values without reporting an active warning value", () => {
    expect(stripElectronRunAsNode({ ELECTRON_RUN_AS_NODE: "0", FOO: "bar" })).toEqual({
      env: { FOO: "bar" },
      activeValue: undefined,
    });
    expect(stripElectronRunAsNode({ Electron_Run_As_Node: "", FOO: "bar" })).toEqual({
      env: { FOO: "bar" },
      activeValue: undefined,
    });
  });

  it("clears ELECTRON_RUN_AS_NODE variants in place", () => {
    const env: NodeJS.ProcessEnv = {
      ELECTRON_RUN_AS_NODE: "1",
      electron_run_as_node: "1",
      KEEP: "yes",
    };

    clearElectronRunAsNodeInPlace(env);

    expect(env).toEqual({ KEEP: "yes" });
  });

  it("detects Electron browser mode, ELECTRON_RUN_AS_NODE mode, and plain Node mode", () => {
    expect(detectDesktopRuntimeMode({ type: "browser", versions: { electron: "42.11.18" } })).toBe(
      "electron-main"
    );
    expect(detectDesktopRuntimeMode({ type: undefined, versions: { electron: "42.11.18" } })).toBe(
      "electron-run-as-node"
    );
    expect(detectDesktopRuntimeMode({ type: undefined, versions: {} })).toBe("node");
  });

  it("builds relaunch args with appDir and forwarded CLI arguments", () => {
    expect(
      buildElectronRelaunchArgs("/repo/apps/desktop", [
        "/bin/electron",
        "/repo/apps/desktop/dist/main.js",
        "--remote-debugging-port=9222",
      ])
    ).toEqual(["/repo/apps/desktop", "--remote-debugging-port=9222"]);
  });

  it("keeps main.ts free of static electron imports so ELECTRON_RUN_AS_NODE guard executes first", () => {
    const mainSource = fs.readFileSync(path.join(__dirname, "main.ts"), "utf8");
    expect(mainSource).not.toMatch(/^\s*import\s+[\s\S]*?\s+from\s+["']electron["']/m);
    expect(mainSource).toContain('await import("./desktop-app.js")');
  });
});

describe("launch-electron script", () => {
  it("clears ELECTRON_RUN_AS_NODE, logs a warning, and forwards args and exit code", async () => {
    const scriptUrl = pathToFileURL(path.resolve(__dirname, "../scripts/launch-electron.mjs")).href;
    const { launchElectron } = (await import(scriptUrl)) as {
      launchElectron: (
        args?: string[],
        options?: {
          env?: NodeJS.ProcessEnv;
          cwd?: string;
          warn?: (...args: unknown[]) => void;
          error?: (...args: unknown[]) => void;
          spawnImpl?: (
            command: string,
            args: string[],
            opts: { cwd: string; env: NodeJS.ProcessEnv; stdio: string; windowsHide: boolean }
          ) => EventEmitter & { kill: (signal: string) => void };
          resolveElectronPath?: () => string;
          exit?: (code: number) => void;
          registerSignal?: (signal: string, handler: () => void) => void;
          platform?: NodeJS.Platform;
        }
      ) => unknown;
    };

    const fakeChild = Object.assign(new EventEmitter(), { kill: vi.fn() });
    const spawnImpl = vi.fn(() => fakeChild);
    const warn = vi.fn();
    const error = vi.fn();
    const exit = vi.fn();
    const signalHandlers = new Map<string, () => void>();

    launchElectron([".", "--inspect"], {
      env: { ELECTRON_RUN_AS_NODE: "1", electron_run_as_node: "1", FOO: "bar" },
      cwd: "/repo/apps/desktop",
      warn,
      error,
      spawnImpl,
      resolveElectronPath: () => "/bin/electron",
      exit,
      registerSignal: (signal, handler) => {
        signalHandlers.set(signal, handler);
      },
      platform: "win32",
    });

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Detected ELECTRON_RUN_AS_NODE=1 in environment; clearing it before launching Electron.")
    );
    expect(spawnImpl).toHaveBeenCalledWith("/bin/electron", [".", "--inspect"], {
      cwd: "/repo/apps/desktop",
      env: { FOO: "bar" },
      stdio: "inherit",
      windowsHide: false,
    });

    signalHandlers.get("SIGINT")?.();
    expect(fakeChild.kill).toHaveBeenCalledWith("SIGINT");

    fakeChild.emit("close", 0, null);
    expect(exit).toHaveBeenCalledWith(0);
    expect(error).not.toHaveBeenCalled();
  });
});
