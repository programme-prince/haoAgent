import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_BROWSER_PROXY } from "@haoagent/shared";
import {
  ProxyCredentialVault,
  applyProxyToSession,
  handleProxyLoginChallenge,
  registerManagedProxySession,
  resetProxyAuthRetries,
  runProxyConnectivityTest,
  setActiveProxyState,
  toElectronProxyConfig,
} from "./proxy-manager.js";

describe("proxy-manager", () => {
  it("converts system, direct, pac, socks5, https, and remote-workspace configs accurately", () => {
    expect(toElectronProxyConfig({ ...DEFAULT_BROWSER_PROXY, mode: "system" })).toEqual({
      ok: true,
      config: { mode: "system" },
    });
    expect(toElectronProxyConfig({ ...DEFAULT_BROWSER_PROXY, mode: "direct" })).toEqual({
      ok: true,
      config: { mode: "direct" },
    });
    expect(
      toElectronProxyConfig({ ...DEFAULT_BROWSER_PROXY, mode: "custom", protocol: "socks5", host: "127.0.0.1", port: 7890 })
    ).toEqual({
      ok: true,
      config: {
        mode: "fixed_servers",
        proxyRules: "socks5://127.0.0.1:7890",
        proxyBypassRules: "<local>,localhost,127.0.0.1,[::1]",
      },
    });
    expect(
      toElectronProxyConfig({ ...DEFAULT_BROWSER_PROXY, mode: "custom", protocol: "https", host: "::1", port: 8443 })
    ).toEqual({
      ok: true,
      config: {
        mode: "fixed_servers",
        proxyRules: "https://[::1]:8443",
        proxyBypassRules: "<local>,localhost,127.0.0.1,[::1]",
      },
    });
    expect(
      toElectronProxyConfig({ ...DEFAULT_BROWSER_PROXY, mode: "remote-workspace" }, 10888)
    ).toEqual({
      ok: true,
      config: {
        mode: "fixed_servers",
        proxyRules: "socks5://127.0.0.1:10888",
        proxyBypassRules: "<local>,localhost,127.0.0.1,[::1]",
      },
    });
    expect(
      toElectronProxyConfig({ ...DEFAULT_BROWSER_PROXY, mode: "custom", host: "", port: 1080 }).ok
    ).toBe(false);
    expect(
      toElectronProxyConfig({ ...DEFAULT_BROWSER_PROXY, mode: "pac", pacUrl: "ftp://bad/proxy.pac" }).ok
    ).toBe(false);
  });

  it("hot-switches proxy and flushes keep-alive connections and DNS cache", async () => {
    const ses = {
      setProxy: vi.fn().mockResolvedValue(undefined),
      closeAllConnections: vi.fn().mockResolvedValue(undefined),
      clearHostResolverCache: vi.fn().mockResolvedValue(undefined),
    };
    const res = await applyProxyToSession(ses, "persist:haoagent-browser-default", {
      ...DEFAULT_BROWSER_PROXY,
      mode: "custom",
      protocol: "socks5",
      host: "127.0.0.1",
      port: 1080,
    });
    expect(res.ok).toBe(true);
    expect(ses.setProxy).toHaveBeenCalledTimes(1);
    expect(ses.closeAllConnections).toHaveBeenCalledTimes(1);
    expect(ses.clearHostResolverCache).toHaveBeenCalledTimes(1);
  });

  it("encrypts and retrieves proxy passwords using safeStorage vault", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-pvault-"));
    const vaultPath = path.join(tmpDir, "browser-proxy-vault.json");
    const mockSafeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => Buffer.from(`enc:${s}`, "utf8"),
      decryptString: (b: Buffer) => b.toString("utf8").replace(/^enc:/, ""),
    };
    try {
      const vault = new ProxyCredentialVault(vaultPath, mockSafeStorage);
      expect(vault.hasSecret("p1")).toBe(false);
      vault.setPassword("p1", "super-secret");
      expect(vault.hasSecret("p1")).toBe(true);
      expect(vault.getPassword("p1")).toBe("super-secret");
      expect(fs.readFileSync(vaultPath, "utf8")).not.toContain("super-secret");
      vault.deletePassword("p1");
      expect(vault.hasSecret("p1")).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces triple-check on login challenges and stops after 2 consecutive retries", () => {
    const ses = {};
    const part = "persist:haoagent-browser-auth-test";
    registerManagedProxySession(ses, part);
    resetProxyAuthRetries(part);
    const cfg = {
      ...DEFAULT_BROWSER_PROXY,
      mode: "custom" as const,
      host: "proxy.example",
      port: 8080,
      authEnabled: true,
      username: "alice",
    };

    // 1. Non-proxy challenge ignored
    const cb1 = vi.fn();
    expect(
      handleProxyLoginChallenge({
        sessionObj: ses,
        authInfo: { isProxy: false, host: "proxy.example", port: 8080 },
        getConfig: () => cfg,
        getPassword: () => "pw",
        callback: cb1,
      }).handled
    ).toBe(false);

    // 2. Spoofed host rejected with empty callback
    const cb2 = vi.fn();
    handleProxyLoginChallenge({
      sessionObj: ses,
      authInfo: { isProxy: true, host: "evil.example", port: 8080 },
      getConfig: () => cfg,
      getPassword: () => "pw",
      callback: cb2,
    });
    expect(cb2).toHaveBeenCalledWith();

    // 3. Valid challenge fills credentials up to 2 times, 3rd stops loop
    const cb3 = vi.fn();
    handleProxyLoginChallenge({
      sessionObj: ses,
      authInfo: { isProxy: true, host: "proxy.example", port: 8080 },
      getConfig: () => cfg,
      getPassword: () => "pw",
      callback: cb3,
    });
    expect(cb3).toHaveBeenCalledWith("alice", "pw");

    const cb4 = vi.fn();
    handleProxyLoginChallenge({
      sessionObj: ses,
      authInfo: { isProxy: true, host: "proxy.example", port: 8080 },
      getConfig: () => cfg,
      getPassword: () => "pw",
      callback: cb4,
    });
    expect(cb4).toHaveBeenCalledWith("alice", "pw");

    const cb5 = vi.fn();
    const res5 = handleProxyLoginChallenge({
      sessionObj: ses,
      authInfo: { isProxy: true, host: "proxy.example", port: 8080 },
      getConfig: () => cfg,
      getPassword: () => "pw",
      callback: cb5,
    });
    expect(res5.authFailed).toBe(true);
    expect(cb5).toHaveBeenCalledWith();
  });

  it("runs connectivity test using temporary session and cleans up", async () => {
    const mockSes = {
      setProxy: vi.fn().mockResolvedValue(undefined),
      resolveProxy: vi.fn().mockResolvedValue("SOCKS5 127.0.0.1:7890"),
      closeAllConnections: vi.fn().mockResolvedValue(undefined),
      clearStorageData: vi.fn().mockResolvedValue(undefined),
    };
    const res = await runProxyConnectivityTest({
      config: { ...DEFAULT_BROWSER_PROXY, mode: "custom", protocol: "socks5", host: "127.0.0.1", port: 7890 },
      createSession: () => mockSes,
      fetchImpl: async () => ({ status: 200, ok: true }),
    });
    expect(res.ok).toBe(true);
    expect(res.resolvedProxy).toBe("SOCKS5 127.0.0.1:7890");
    expect(mockSes.closeAllConnections).toHaveBeenCalledTimes(1);
    expect(mockSes.clearStorageData).toHaveBeenCalledTimes(1);
  });

  it("does not leak default partition proxy password to overridden profile partitions", () => {
    const ses = {};
    const overridePart = "persist:haoagent-browser-isolated";
    const overrideCfg = {
      ...DEFAULT_BROWSER_PROXY,
      mode: "custom" as const,
      host: "other-proxy.example",
      port: 9000,
      authEnabled: true,
      username: "bob",
    };
    setActiveProxyState({
      global: DEFAULT_BROWSER_PROXY,
      overrides: { [overridePart]: overrideCfg },
    });
    registerManagedProxySession(ses, overridePart);
    const cb = vi.fn();
    const res = handleProxyLoginChallenge({
      sessionObj: ses,
      authInfo: { isProxy: true, host: "other-proxy.example", port: 9000 },
      getConfig: () => overrideCfg,
      getPassword: (part) => (part === "persist:haoagent-browser-default" ? "default-secret" : null),
      callback: cb,
    });
    expect(res.authFailed).toBe(true);
    expect(cb).toHaveBeenCalledWith();
    setActiveProxyState({ global: DEFAULT_BROWSER_PROXY, overrides: {} });
  });

  it("registers temporary auth credentials during connectivity test and cleans up", async () => {
    const mockSes = {
      setProxy: vi.fn().mockResolvedValue(undefined),
      resolveProxy: vi.fn().mockResolvedValue("HTTP auth-proxy.example:8080"),
      closeAllConnections: vi.fn().mockResolvedValue(undefined),
      clearStorageData: vi.fn().mockResolvedValue(undefined),
    };
    let duringTestResult: ReturnType<typeof handleProxyLoginChallenge> | undefined;
    const cb = vi.fn();
    const res = await runProxyConnectivityTest({
      config: {
        ...DEFAULT_BROWSER_PROXY,
        mode: "custom",
        protocol: "http",
        host: "auth-proxy.example",
        port: 8080,
        authEnabled: true,
        username: "tester",
      },
      password: "test-password",
      createSession: () => mockSes,
      fetchImpl: async () => {
        duringTestResult = handleProxyLoginChallenge({
          sessionObj: mockSes,
          authInfo: { isProxy: true, host: "auth-proxy.example", port: 8080 },
          callback: cb,
        });
        return { status: 200, ok: true };
      },
    });
    expect(res.ok).toBe(true);
    expect(duringTestResult?.handled).toBe(true);
    expect(cb).toHaveBeenCalledWith("tester", "test-password");

    // After test completes, temp session registration and credentials are cleared
    const cbAfter = vi.fn();
    const afterRes = handleProxyLoginChallenge({
      sessionObj: mockSes,
      authInfo: { isProxy: true, host: "auth-proxy.example", port: 8080 },
      callback: cbAfter,
    });
    expect(afterRes.handled).toBe(false);
    expect(cbAfter).not.toHaveBeenCalled();
  });
});
