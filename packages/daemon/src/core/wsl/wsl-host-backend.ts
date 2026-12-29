import type { ProcessTransport } from "@haoagent/runtime";
import type { WslDiscoveryResult, WslDistroInfo } from "@haoagent/shared";
import type { RemoteRuntimesProbeResult, RemoteShellExecResult, SshReverseHttpTunnel } from "../ssh/ssh-exec-transport.js";
import type { RemoteShellEnv } from "../ssh/remote-shell-env.js";
import type { WorkspaceFs } from "../workspace-fs.js";
import { detectWslAutomountRoot, detectWslDistros, resolveWslExecutable } from "./wsl-detector.js";
import {
  createWslProcessTransport,
  execWslGit,
  execWslGitClone,
  execWslShellCommand,
  probeWslRuntimes,
  resolveWslShellEnv,
  searchWslWorkspace,
} from "./wsl-exec-transport.js";
import { openWslHubBridge } from "./wsl-hub-bridge.js";
import { WslWorkspaceFsManager } from "./wsl-workspace-fs.js";

/**
 * Coordinates all WSL-native host operations for a HostGateway instance:
 * - Distro discovery (cached briefly to avoid hammering wsl.exe)
 * - Long-lived stdio JSON-Lines WorkspaceFs workers (with POSIX fallback)
 * - Windows-PATH-isolated ProcessTransport, git, shell exec, and runtime probing
 * - Zero-firewall stdio loopback bridge for haoagent-hub MCP
 */
export class WslHostBackend {
  private readonly fsManager = new WslWorkspaceFsManager();
  private discoveryCache?: { expiresAt: number; result: WslDiscoveryResult };
  private readonly runtimeProbes = new Map<string, { expiresAt: number; result: Promise<RemoteRuntimesProbeResult> }>();
  private readonly shellEnvs = new Map<string, { promise: Promise<RemoteShellEnv>; value?: RemoteShellEnv }>();
  private readonly mountRoots = new Map<string, string>();

  async discover(force = false): Promise<WslDiscoveryResult> {
    if (!force && this.discoveryCache && this.discoveryCache.expiresAt > Date.now()) {
      return this.discoveryCache.result;
    }
    const result = await detectWslDistros();
    this.discoveryCache = {
      expiresAt: Date.now() + 10_000,
      result,
    };
    return result;
  }

  /**
   * Synchronous best-effort connection state check for a registered WSL host.
   * Uses the cached discovery result when warm, otherwise reports "connected"
   * if `wsl.exe` is present on Windows.
   */
  getHostStateSync(distro: string): { state: "connected" | "disconnected"; error?: string } {
    if (!resolveWslExecutable()) {
      return { state: "disconnected", error: "WSL is not supported on this platform" };
    }
    if (this.discoveryCache) {
      const hit = this.findDistroInCache(distro);
      if (!hit) {
        return { state: "disconnected", error: `WSL distribution not found: ${distro}` };
      }
      return { state: "connected" };
    }
    return { state: "connected" };
  }

  private findDistroInCache(distro: string): WslDistroInfo | undefined {
    const key = distro.toLowerCase();
    return this.discoveryCache?.result.distros.find((d) => d.name.toLowerCase() === key);
  }

  async getMountRoot(distro: string): Promise<string> {
    const key = distro.toLowerCase();
    const cached = this.mountRoots.get(key);
    if (cached) return cached;
    const root = await detectWslAutomountRoot(distro);
    this.mountRoots.set(key, root);
    return root;
  }

  getWorkspaceFs(distro: string): WorkspaceFs {
    return this.fsManager.getWorkspaceFs(distro);
  }

  async withWorkspaceFs<T>(distro: string, fn: (fs: WorkspaceFs) => Promise<T>): Promise<T> {
    return fn(this.fsManager.getWorkspaceFs(distro));
  }

  execGit(
    distro: string,
    cwd: string,
    args: readonly string[],
    options?: { maxBuffer?: number; timeoutMs?: number }
  ): Promise<string> {
    return execWslGit(distro, cwd, args, options);
  }

  gitClone(distro: string, parentDir: string, url: string, name?: string): Promise<{ path: string; name: string }> {
    return execWslGitClone(distro, parentDir, url, name);
  }

  async execCommand(
    distro: string,
    cwd: string,
    command: string,
    options?: { timeoutMs?: number; maxBuffer?: number }
  ): Promise<RemoteShellExecResult> {
    const mountRoot = await this.getMountRoot(distro);
    return execWslShellCommand(distro, cwd, command, { ...options, mountRoot });
  }

  async searchFiles(
    distro: string,
    rootDir: string,
    query: string,
    subPath?: string,
    maxResults?: number
  ): Promise<{ matches: string[]; truncated: boolean }> {
    const mountRoot = await this.getMountRoot(distro);
    return searchWslWorkspace(distro, rootDir, query, subPath, maxResults, { mountRoot });
  }

  async createProcessTransport(distro: string, hostId: string): Promise<ProcessTransport> {
    const key = distro.toLowerCase();
    const mountRoot = await this.getMountRoot(distro);
    return createWslProcessTransport(distro, hostId, {
      mountRoot,
      getShellEnv: () => this.shellEnvs.get(key)?.value,
    });
  }

  private resolveShellEnv(distro: string, mountRoot: string): Promise<RemoteShellEnv> {
    const key = distro.toLowerCase();
    const prev = this.shellEnvs.get(key);
    const entry: { promise: Promise<RemoteShellEnv>; value?: RemoteShellEnv } = {
      value: prev?.value,
      promise: resolveWslShellEnv(distro, { mountRoot }),
    };
    this.shellEnvs.set(key, entry);
    entry.promise.then((val) => { entry.value = val; }).catch(() => {});
    return entry.promise;
  }

  async probeRuntimes(distro: string, refresh = false, includeVersions = true): Promise<RemoteRuntimesProbeResult> {
    const key = `${distro.toLowerCase()}:${includeVersions ? "full" : "fast"}`;
    const cached = this.runtimeProbes.get(key);
    if (!refresh && cached && cached.expiresAt > Date.now()) {
      return cached.result;
    }
    const result = (async () => {
      const mountRoot = await this.getMountRoot(distro);
      const shellEnv = await this.resolveShellEnv(distro, mountRoot);
      return probeWslRuntimes(distro, { shellEnv, includeVersions, mountRoot });
    })();
    this.runtimeProbes.set(key, { expiresAt: Date.now() + 30_000, result });
    result.catch(() => {
      if (this.runtimeProbes.get(key)?.result === result) this.runtimeProbes.delete(key);
    });
    return result;
  }

  openHubBridge(distro: string, localPort: number): Promise<SshReverseHttpTunnel> {
    return openWslHubBridge(distro, localPort);
  }

  dispose(): void {
    this.fsManager.dispose();
    this.runtimeProbes.clear();
    this.shellEnvs.clear();
    this.mountRoots.clear();
  }
}
