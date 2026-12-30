import net from "node:net";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  acquireSingleInstanceLock,
  isHealthyHaoAgentDaemon,
  isOwnedDaemonRunning,
  parseDaemonUrlArg,
  parseExplicitDaemonPort,
  probeAvailablePort,
  resolveDaemonPort,
  resolveDesktopRuntimeFallbackEnv,
  type FocusableWindow,
} from "./desktop-lifecycle.js";

function fakeWindow(overrides: Partial<FocusableWindow> = {}): FocusableWindow {
  return {
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    ...overrides,
  };
}

describe("desktop lifecycle helpers", () => {
  it("quits immediately when single-instance lock is not acquired", () => {
    const quit = vi.fn();
    const on = vi.fn();
    const gotLock = acquireSingleInstanceLock({ requestSingleInstanceLock: () => false, on, quit }, () => null);
    expect(gotLock).toBe(false);
    expect(quit).toHaveBeenCalledTimes(1);
    expect(on).not.toHaveBeenCalled();
  });

  it("restores, shows, and focuses existing window on second-instance", () => {
    let secondInstanceHandler: (() => void) | undefined;
    const win = fakeWindow({ isMinimized: () => true, isVisible: () => false });
    const onBeforeReadyFocus = vi.fn();
    const gotLock = acquireSingleInstanceLock(
      {
        requestSingleInstanceLock: () => true,
        on: (event, cb) => {
          if (event === "second-instance") secondInstanceHandler = cb;
        },
        quit: vi.fn(),
      },
      () => win,
      onBeforeReadyFocus,
    );
    expect(gotLock).toBe(true);
    secondInstanceHandler?.();
    expect(win.restore).toHaveBeenCalledTimes(1);
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.focus).toHaveBeenCalledTimes(1);
    expect(onBeforeReadyFocus).not.toHaveBeenCalled();
  });

  it("defers focus callback when second-instance fires before window creation", () => {
    let secondInstanceHandler: (() => void) | undefined;
    const onBeforeReadyFocus = vi.fn();
    acquireSingleInstanceLock(
      {
        requestSingleInstanceLock: () => true,
        on: (_event, cb) => {
          secondInstanceHandler = cb;
        },
        quit: vi.fn(),
      },
      () => null,
      onBeforeReadyFocus,
    );
    secondInstanceHandler?.();
    expect(onBeforeReadyFocus).toHaveBeenCalledTimes(1);
  });

  it("identifies only live owned child daemon processes for shutdown", () => {
    expect(isOwnedDaemonRunning(null)).toBe(false);
    expect(isOwnedDaemonRunning(undefined)).toBe(false);
    expect(isOwnedDaemonRunning({ exitCode: 0, signalCode: null })).toBe(false);
    expect(isOwnedDaemonRunning({ exitCode: null, signalCode: "SIGTERM" })).toBe(false);
    expect(isOwnedDaemonRunning({ exitCode: null, signalCode: null })).toBe(true);
  });

  it("parses explicit daemon ports and skips fallback when explicitly configured", async () => {
    expect(parseExplicitDaemonPort({})).toBeUndefined();
    expect(parseExplicitDaemonPort({ HAOAGENT_PORT: "" })).toBeUndefined();
    expect(parseExplicitDaemonPort({ HAOAGENT_PORT: "0" })).toBeUndefined();
    expect(parseExplicitDaemonPort({ HAOAGENT_PORT: "abc" })).toBeUndefined();
    expect(parseExplicitDaemonPort({ HAOAGENT_PORT: "19999" })).toBe(19999);

    const checkHealthy = vi.fn(async () => false);
    const pickPort = vi.fn(async () => 20001);
    const res = await resolveDaemonPort({
      host: "127.0.0.1",
      defaultPort: 18790,
      env: { HAOAGENT_PORT: "19999" },
      checkHealthy,
      pickPort,
    });
    expect(res).toEqual({ port: 19999, explicit: true, reusedHealthy: false });
    expect(checkHealthy).not.toHaveBeenCalled();
    expect(pickPort).not.toHaveBeenCalled();
  });

  it("reuses healthy haoAgent daemon and falls back when default port is occupied", async () => {
    const reused = await resolveDaemonPort({
      host: "127.0.0.1",
      defaultPort: 18790,
      env: {},
      checkHealthy: async () => true,
      pickPort: vi.fn(async () => 20002),
    });
    expect(reused).toEqual({ port: 18790, explicit: false, reusedHealthy: true });

    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    try {
      const blockedPort = (blocker.address() as net.AddressInfo).port;
      const fallback = await probeAvailablePort("127.0.0.1", blockedPort);
      expect(fallback).not.toBe(blockedPort);
      expect(fallback).toBeGreaterThan(0);

      const resolved = await resolveDaemonPort({
        host: "127.0.0.1",
        defaultPort: blockedPort,
        env: {},
        checkHealthy: async () => false,
      });
      expect(resolved).toMatchObject({
        explicit: false,
        reusedHealthy: false,
        fallbackFrom: blockedPort,
      });
      expect(resolved.port).not.toBe(blockedPort);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("verifies daemon identity during health check", async () => {
    const ok = await isHealthyHaoAgentDaemon("127.0.0.1", 18790, {
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, name: "haoAgent" }), { status: 200 }),
    });
    const other = await isHealthyHaoAgentDaemon("127.0.0.1", 18790, {
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, name: "other-app" }), { status: 200 }),
    });
    let seenIpv6Url = "";
    const ipv6Ok = await isHealthyHaoAgentDaemon("::1", 18790, {
      fetchImpl: async (url) => {
        seenIpv6Url = String(url);
        return new Response(JSON.stringify({ ok: true, name: "haoAgent" }), { status: 200 });
      },
    });
    expect(ok).toBe(true);
    expect(other).toBe(false);
    expect(ipv6Ok).toBe(true);
    expect(seenIpv6Url).toBe("http://[::1]:18790/api/v1/health");
  });

  it("derives desktop runtime fallback env and validates daemon URL argv safely", () => {
    const packaged = resolveDesktopRuntimeFallbackEnv({
      env: {},
      isPackaged: true,
      resourcesPath: path.resolve("/app/resources"),
      dataDir: path.resolve("/data"),
    });
    expect(packaged.bundledNodeDir).toBe(path.join(path.resolve("/app/resources"), "node-runtime"));
    expect(packaged.managedNpmPrefix).toBe(path.resolve("/data", "runtime", "npm"));

    const devUnset = resolveDesktopRuntimeFallbackEnv({
      env: {},
      isPackaged: false,
      resourcesPath: path.resolve("/app/resources"),
      dataDir: path.resolve("/data"),
    });
    expect(devUnset).toEqual({ bundledNodeDir: undefined, managedNpmPrefix: undefined });

    expect(parseDaemonUrlArg(["--foo", "--hao-daemon-url=http://127.0.0.1:45678"])).toBe("http://127.0.0.1:45678");
    expect(parseDaemonUrlArg(["--hao-daemon-url=http://user:pass@127.0.0.1:45678"])).toBeUndefined();
    expect(parseDaemonUrlArg(["--hao-daemon-url=javascript:alert(1)"])).toBeUndefined();
    expect(parseDaemonUrlArg(["--hao-daemon-url=http://127.0.0.1:45678/evil"])).toBeUndefined();
  });
});
