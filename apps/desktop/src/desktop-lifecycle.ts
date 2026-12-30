import net from "node:net";
import path from "node:path";

export interface FocusableWindow {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  isVisible(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
}

export interface SingleInstanceAppLike {
  requestSingleInstanceLock(): boolean;
  on(event: "second-instance", listener: () => void): unknown;
  quit(): void;
}

export interface DaemonProcessLike {
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  killed?: boolean;
}

export interface DaemonPortResolution {
  port: number;
  explicit: boolean;
  reusedHealthy: boolean;
  fallbackFrom?: number;
}

export function focusExistingWindow(win: FocusableWindow | null | undefined): boolean {
  if (!win || win.isDestroyed()) return false;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
  return true;
}

export function acquireSingleInstanceLock(
  appLike: SingleInstanceAppLike,
  getWindow: () => FocusableWindow | null | undefined,
  onBeforeReadyFocus?: () => void,
): boolean {
  if (!appLike.requestSingleInstanceLock()) {
    appLike.quit();
    return false;
  }
  appLike.on("second-instance", () => {
    if (!focusExistingWindow(getWindow())) {
      onBeforeReadyFocus?.();
    }
  });
  return true;
}

export function isOwnedDaemonRunning(proc: DaemonProcessLike | null | undefined): boolean {
  return Boolean(proc && proc.exitCode === null && proc.signalCode === null);
}

export function parseExplicitDaemonPort(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.HAOAGENT_PORT?.trim();
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) return undefined;
  return parsed;
}

export async function isHealthyHaoAgentDaemon(
  host: string,
  port: number,
  options?: { timeoutMs?: number; fetchImpl?: typeof fetch },
): Promise<boolean> {
  const timeoutMs = options?.timeoutMs ?? 350;
  const fetchImpl = options?.fetchImpl ?? fetch;
  try {
    const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    const res = await fetchImpl(`http://${urlHost}:${port}/api/v1/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { ok?: unknown; name?: unknown } | null;
    return body?.ok === true && body?.name === "haoAgent";
  } catch {
    return false;
  }
}

export async function probeAvailablePort(host: string, preferredPort: number): Promise<number> {
  const canBind = await new Promise<boolean>((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen(preferredPort, host, () => {
      server.close(() => resolve(true));
    });
  });
  if (canBind) return preferredPort;

  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, host, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close((err) => {
        if (err || !port) reject(err ?? new Error("Failed to allocate fallback port"));
        else resolve(port);
      });
    });
  });
}

export async function resolveDaemonPort(options: {
  host: string;
  defaultPort: number;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  checkHealthy?: (host: string, port: number) => Promise<boolean>;
  pickPort?: (host: string, preferredPort: number) => Promise<number>;
}): Promise<DaemonPortResolution> {
  const explicit = parseExplicitDaemonPort(options.env);
  if (explicit !== undefined) {
    return { port: explicit, explicit: true, reusedHealthy: false };
  }
  const checkHealthy =
    options.checkHealthy ??
    ((h, p) => isHealthyHaoAgentDaemon(h, p, { timeoutMs: options.timeoutMs }));
  if (await checkHealthy(options.host, options.defaultPort)) {
    return { port: options.defaultPort, explicit: false, reusedHealthy: true };
  }
  const pickPort = options.pickPort ?? probeAvailablePort;
  const port = await pickPort(options.host, options.defaultPort);
  if (port !== options.defaultPort) {
    return { port, explicit: false, reusedHealthy: false, fallbackFrom: options.defaultPort };
  }
  return { port, explicit: false, reusedHealthy: false };
}

export function resolveDesktopRuntimeFallbackEnv(options: {
  env: NodeJS.ProcessEnv;
  isPackaged: boolean;
  resourcesPath: string;
  dataDir: string;
}): { bundledNodeDir?: string; managedNpmPrefix?: string } {
  const explicitBundled = options.env.HAOAGENT_BUNDLED_NODE_DIR?.trim() || undefined;
  const explicitManaged = options.env.HAOAGENT_RUNTIME_NPM_DIR?.trim() || undefined;
  const bundledNodeDir =
    explicitBundled || (options.isPackaged ? path.join(options.resourcesPath, "node-runtime") : undefined);
  const managedNpmPrefix =
    explicitManaged ||
    (options.isPackaged || bundledNodeDir ? path.resolve(options.dataDir, "runtime", "npm") : undefined);
  return { bundledNodeDir, managedNpmPrefix };
}

export function parseDaemonUrlArg(argv: readonly string[]): string | undefined {
  const entry = argv.find((arg) => arg.startsWith("--hao-daemon-url="));
  if (!entry) return undefined;
  const raw = entry.slice("--hao-daemon-url=".length).trim();
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
      return undefined;
    }
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}
