import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Terminates a child process (and its process tree on Windows) without throwing.
 */
export function killProcessTree(child: ChildProcess | null | undefined): void {
  if (!child?.pid) return;
  try {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.once("error", () => {}); // A failed spawn emits asynchronously.
      killer.unref();
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    // ignore cleanup errors
  }
}

export interface CliBinaryProbeResult {
  version: string;
  binaryPath: string;
  rawStdout: string;
}

/**
 * Probes a CLI binary's `--version` output and locates its resolved path via `where`/`which`.
 */
export async function probeCliBinary(
  bin: string,
  options?: { versionTimeoutMs?: number; locateTimeoutMs?: number; firstLineOnly?: boolean }
): Promise<CliBinaryProbeResult> {
  const { stdout, stderr } = await execFileAsync(bin, ["--version"], {
    shell: process.platform === "win32",
    timeout: options?.versionTimeoutMs ?? 4000,
    windowsHide: true,
  });
  let resolvedPath = bin;
  try {
    const locateCmd = process.platform === "win32" ? "where" : "which";
    const loc = await execFileAsync(locateCmd, [bin], {
      shell: process.platform === "win32",
      timeout: options?.locateTimeoutMs ?? 3000,
      windowsHide: true,
    });
    const firstLine = loc.stdout.split(/\r?\n/).find((l) => l.trim().length > 0);
    if (firstLine) resolvedPath = firstLine.trim();
  } catch {
    // fallback to bin
  }
  const combined = (stdout || stderr).trim();
  const version =
    options?.firstLineOnly === false
      ? combined || "installed"
      : combined.split(/\r?\n/)[0]?.trim() || "installed";
  return { version, binaryPath: resolvedPath, rawStdout: stdout };
}
