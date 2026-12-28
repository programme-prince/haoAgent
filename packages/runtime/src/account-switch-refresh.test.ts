import { afterEach, describe, expect, it, vi } from "vitest";
import { RUNTIME_METADATA, type RuntimeHealthInfo, type RuntimeType } from "@haoagent/shared";
import { RuntimeManager } from "./manager.js";

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function registerStubAdapter(
  manager: RuntimeManager,
  type: RuntimeType,
  checkHealth: () => Promise<RuntimeHealthInfo>
) {
  const base = manager.getAdapter(type);
  manager.register({
    ...base,
    checkHealth,
  });
}

describe("RuntimeManager account-switch targeted refresh", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("prepareForAccountSwitch bumps epoch, swaps models immediately, clears auth, and preserves availability", async () => {
    const manager = new RuntimeManager();
    registerStubAdapter(manager, "codex-app", async () => ({
      type: "codex-app",
      displayName: "OpenAI Codex",
      description: "",
      available: true,
      version: "0.175.0",
      binaryPath: "/usr/bin/codex",
      authStatus: "authenticated",
      authLabel: "已登录（old@openai.com）",
      authDetail: "官方账号已登录（old@openai.com）",
      models: [{ id: "gpt-6.2-sol", label: "GPT 6.2 Sol", isDefault: true }],
      capabilities: RUNTIME_METADATA["codex-app"].capabilities,
    }));

    const initial = await manager.refreshRuntimeHealth("codex-app", undefined, {
      forceRefresh: true,
    });
    expect(initial.stale).toBe(false);
    expect(initial.info.models?.map((m) => m.id)).toEqual(["gpt-6.2-sol"]);

    const beforeEpoch = manager.getRuntimeEpoch("codex-app");
    manager.prepareForAccountSwitch("codex-app", {
      quickModels: [{ id: "deepseek-flash", label: "deepseek-flash", isDefault: true }],
      clearAuth: true,
      authStatus: "configured",
    });

    expect(manager.getRuntimeEpoch("codex-app")).toBeGreaterThan(beforeEpoch);
    const cached = manager.getCachedHealth(["codex-app"])[0];
    expect(cached).toBeDefined();
    expect(cached?.available).toBe(true);
    expect(cached?.version).toBe("0.175.0");
    expect(cached?.binaryPath).toBe("/usr/bin/codex");
    expect(cached?.authStatus).toBe("configured");
    expect(cached?.authLabel).toBeUndefined();
    expect(cached?.authDetail).toBeUndefined();
    expect(cached?.models?.map((m) => m.id)).toEqual(["deepseek-flash"]);
  });

  it("refreshRuntimeHealth probes only the requested runtime, skips update fetches, and single-flights", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ version: "9.9.9" })));
    vi.stubGlobal("fetch", fetchMock);

    const manager = new RuntimeManager();
    const codexDeferred = makeDeferred<RuntimeHealthInfo>();
    const codexSpy = vi.fn(() => codexDeferred.promise);
    const claudeSpy = vi.fn(async () => ({
      type: "claude-sdk" as const,
      displayName: "Claude Code",
      description: "",
      available: true,
      capabilities: RUNTIME_METADATA["claude-sdk"].capabilities,
    }));

    registerStubAdapter(manager, "codex-app", codexSpy);
    registerStubAdapter(manager, "claude-sdk", claudeSpy);

    const p1 = manager.refreshRuntimeHealth("codex-app", undefined, { forceRefresh: true });
    const p2 = manager.refreshRuntimeHealth("codex-app", undefined, { forceRefresh: true });
    expect(codexSpy).toHaveBeenCalledTimes(1);
    expect(claudeSpy).not.toHaveBeenCalled();

    codexDeferred.resolve({
      type: "codex-app",
      displayName: "OpenAI Codex",
      description: "",
      available: true,
      version: "0.175.0",
      models: [{ id: "deepseek-flash", label: "deepseek-flash", isDefault: true }],
      capabilities: RUNTIME_METADATA["codex-app"].capabilities,
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.stale).toBe(false);
    expect(r2.stale).toBe(false);
    expect(r1.info.models?.map((m) => m.id)).toEqual(["deepseek-flash"]);
    expect(claudeSpy).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("discards stale in-flight probe results after a newer account switch", async () => {
    const manager = new RuntimeManager();
    const slowProbeB = makeDeferred<RuntimeHealthInfo>();
    const fastProbeC = makeDeferred<RuntimeHealthInfo>();
    let call = 0;

    registerStubAdapter(manager, "codex-app", async () => {
      call += 1;
      if (call === 1) return slowProbeB.promise;
      return fastProbeC.promise;
    });

    // Switch to B: start slow probe B
    manager.prepareForAccountSwitch("codex-app", {
      quickModels: [{ id: "model-b-quick", label: "model-b-quick", isDefault: true }],
    });
    const probeBPromise = manager.refreshRuntimeHealth("codex-app", undefined, {
      forceRefresh: true,
    });

    // Switch to C before B finishes
    manager.prepareForAccountSwitch("codex-app", {
      quickModels: [{ id: "model-c-quick", label: "model-c-quick", isDefault: true }],
    });
    const probeCPromise = manager.refreshRuntimeHealth("codex-app", undefined, {
      forceRefresh: true,
    });

    fastProbeC.resolve({
      type: "codex-app",
      displayName: "OpenAI Codex",
      description: "",
      available: true,
      version: "0.175.0",
      models: [{ id: "model-c-full", label: "model-c-full", isDefault: true }],
      capabilities: RUNTIME_METADATA["codex-app"].capabilities,
    });
    const resC = await probeCPromise;
    expect(resC.stale).toBe(false);
    expect(manager.getCachedHealth(["codex-app"])[0]?.models?.map((m) => m.id)).toEqual([
      "model-c-full",
    ]);

    // Now B's slower probe resolves late: must be marked stale and must NOT overwrite C's cache
    slowProbeB.resolve({
      type: "codex-app",
      displayName: "OpenAI Codex",
      description: "",
      available: true,
      version: "0.175.0",
      models: [{ id: "model-b-full", label: "model-b-full", isDefault: true }],
      capabilities: RUNTIME_METADATA["codex-app"].capabilities,
    });
    const resB = await probeBPromise;
    expect(resB.stale).toBe(true);
    expect(manager.getCachedHealth(["codex-app"])[0]?.models?.map((m) => m.id)).toEqual([
      "model-c-full",
    ]);
  });

  it("does not overwrite newer cache on checkUpdates:false when latestVersionCache is populated", async () => {
    const manager = new RuntimeManager();
    const staleProbeB = makeDeferred<RuntimeHealthInfo>();
    let call = 0;

    // Seed latestVersionCache for codex-app so checkHealthWithUpdates enters the cachedLatest branch.
    (
      manager as unknown as {
        latestVersionCache: Map<
          string,
          { version: string | null; registry: string; configuredRegistry: string; checkedAt: number }
        >;
      }
    ).latestVersionCache.set("@openai/codex", {
      version: "0.180.0",
      registry: "https://registry.npmjs.org",
      configuredRegistry: "https://registry.npmjs.org",
      checkedAt: Date.now(),
    });

    registerStubAdapter(manager, "codex-app", async () => {
      call += 1;
      if (call === 1) {
        return {
          type: "codex-app",
          displayName: "OpenAI Codex",
          description: "",
          available: true,
          version: "0.175.0",
          models: [{ id: "model-a-init", label: "model-a-init", isDefault: true }],
          capabilities: RUNTIME_METADATA["codex-app"].capabilities,
        };
      }
      return staleProbeB.promise;
    });

    await manager.refreshRuntimeHealth("codex-app", undefined, {
      forceRefresh: true,
      checkUpdates: false,
    });

    // Switch to B and start a forced targeted probe (leaves base.latestVersion undefined).
    manager.prepareForAccountSwitch("codex-app", {
      quickModels: [{ id: "model-b-quick", label: "model-b-quick", isDefault: true }],
    });
    const probeBPromise = manager.refreshRuntimeHealth("codex-app", undefined, {
      forceRefresh: true,
      checkUpdates: false,
    });

    // Switch to C before B completes.
    manager.prepareForAccountSwitch("codex-app", {
      quickModels: [{ id: "model-c-quick", label: "model-c-quick", isDefault: true }],
    });

    // Now B finishes late -> must NOT overwrite C's quickModels via the cachedLatest enrichment path.
    staleProbeB.resolve({
      type: "codex-app",
      displayName: "OpenAI Codex",
      description: "",
      available: true,
      version: "0.175.0",
      models: [{ id: "model-b-stale", label: "model-b-stale", isDefault: true }],
      capabilities: RUNTIME_METADATA["codex-app"].capabilities,
    });

    const resB = await probeBPromise;
    expect(resB.stale).toBe(true);
    expect(manager.getCachedHealth(["codex-app"])[0]?.models?.map((m) => m.id)).toEqual([
      "model-c-quick",
    ]);
  });

  it("returns prepared quickModels immediately when allowPendingQuickCache is true and a switch probe is in flight", async () => {
    const manager = new RuntimeManager();
    const probe = makeDeferred<RuntimeHealthInfo>();
    let call = 0;

    registerStubAdapter(manager, "codex-app", async () => {
      call += 1;
      if (call === 1) {
        return {
          type: "codex-app",
          displayName: "OpenAI Codex",
          description: "",
          available: true,
          version: "0.175.0",
          authStatus: "authenticated",
          authLabel: "old@openai.com",
          models: [{ id: "gpt-6.2-sol", label: "GPT 6.2 Sol", isDefault: true }],
          capabilities: RUNTIME_METADATA["codex-app"].capabilities,
        };
      }
      return probe.promise;
    });
    await manager.refreshRuntimeHealth("codex-app", undefined, { forceRefresh: true });

    manager.prepareForAccountSwitch("codex-app", {
      quickModels: [{ id: "deepseek-flash", label: "deepseek-flash", isDefault: true }],
      clearAuth: true,
      authStatus: "configured",
    });

    const bgProbe = manager.refreshRuntimeHealth("codex-app", undefined, {
      forceRefresh: true,
      checkUpdates: false,
    });

    // Non-forced caller with allowPendingQuickCache must resolve immediately with quickModels.
    const quick = await manager.refreshRuntimeHealth("codex-app", undefined, {
      forceRefresh: false,
      allowPendingQuickCache: true,
    });
    expect(quick.stale).toBe(false);
    expect(quick.info.models?.map((m) => m.id)).toEqual(["deepseek-flash"]);
    expect(quick.info.authLabel).toBeUndefined();

    // Release background probe; subsequent reads get the full catalog.
    probe.resolve({
      type: "codex-app",
      displayName: "OpenAI Codex",
      description: "",
      available: true,
      version: "0.175.0",
      authStatus: "configured",
      models: [
        { id: "deepseek-flash", label: "DeepSeek Flash", isDefault: true },
        { id: "deepseek-chat", label: "DeepSeek Chat" },
      ],
      capabilities: RUNTIME_METADATA["codex-app"].capabilities,
    });
    await bgProbe;

    const full = await manager.refreshRuntimeHealth("codex-app", undefined, {
      forceRefresh: false,
      allowPendingQuickCache: true,
    });
    expect(full.info.models?.map((m) => m.id)).toEqual(["deepseek-flash", "deepseek-chat"]);
  });
});
