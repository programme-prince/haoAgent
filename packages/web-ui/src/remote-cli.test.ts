import { describe, expect, it, vi } from "vitest";
import type { ChannelRecord, RemoteHostSummary, RuntimeHealthInfo } from "@haoagent/shared";
import {
  createRemotePool, isRemoteCli, remoteChoices, remoteRuntimeIssue, remoteRuntimePatch, sessionInput,
} from "./remote-cli.js";
import { i18n } from "./i18n/index.js";

function result(id: string) {
  return {
    capabilities: { platform: "linux" as const, hasGit: true, hasNode: false, hasTmux: false },
    runtimes: [{ type: "codex-app" as const, available: true, models: [{ id, label: id }] }],
  };
}

describe("remote CLI pool", () => {
  it("coalesces simultaneous probes and checks expiry only on demand", async () => {
    vi.useFakeTimers();
    try {
      const probe = vi.fn(async (id: string) => result(id));
      const pool = createRemotePool(probe);
      await Promise.all([pool.load("a", "1"), pool.load("a", "1", true)]);
      await pool.load("a", "1");
      expect(probe).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(61_000);
      expect(probe).toHaveBeenCalledTimes(1);
      await pool.load("a", "1");
      await pool.load("a", "1", true);
      expect(probe).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps hosts separate and ignores late replies from disconnected hosts", async () => {
    let resolve!: (value: ReturnType<typeof result>) => void;
    const pending = new Promise<ReturnType<typeof result>>(done => { resolve = done; });
    const pool = createRemotePool(vi.fn(async (id: string) => result(id)).mockReturnValueOnce(pending));
    const old = pool.load("a", "1");
    await pool.load("b", "1");
    expect(pool.read("a", "1").runtimes).toEqual([]);
    pool.retain([{ id: "b", updatedAt: "1", state: "connected" } as RemoteHostSummary]);
    await pool.load("a", "1");
    resolve(result("obsolete"));
    await old;
    expect(pool.read("a", "1").runtimes).toEqual(result("a").runtimes);
    expect(pool.read("b", "1").runtimes).toEqual(result("b").runtimes);
    expect(pool.read("a", "2").runtimes).toEqual([]);
    expect(pool.read("", "").runtimes).toEqual([]);
  });

  it("clears stale options on failed refresh and allows explicit retry", async () => {
    const probe = vi.fn(async () => result("new"));
    const pool = createRemotePool(probe);
    await pool.load("a", "1");
    probe.mockRejectedValueOnce(new Error("failed"));
    await pool.load("a", "1", true);
    expect(pool.read("a", "1")).toMatchObject({ runtimes: [], error: expect.stringContaining("探测失败") });
    await pool.load("a", "1", true);
    expect(pool.read("a", "1").runtimes).toEqual(result("new").runtimes);
  });

  it("excludes unsupported, unavailable and explicitly unauthenticated adapters", () => {
    const runtimes: RuntimeHealthInfo[] = [
      { type: "antigravity", available: true },
      { type: "opencode", available: true },
      { type: "acp", available: true },
      { type: "codex-app", available: false },
      { type: "claude-sdk", available: true, authStatus: "unauthenticated" },
      { type: "pi", available: true, models: [] },
    ];
    expect(remoteChoices(runtimes).map(r => r.type)).toEqual(["pi"]);
    expect(remoteRuntimeIssue(runtimes[1])).toContain("不支持");
    expect(remoteRuntimeIssue(runtimes[4])).toContain("登录");
    expect(remoteRuntimeIssue(runtimes[5])).toBe("");
  });

  it("prefers structured authDetailCode and hintCode when formatting remote issues", async () => {
    const prev = i18n.language;
    await i18n.changeLanguage("en-US");
    try {
      expect(remoteRuntimeIssue({
        type: "claude-sdk",
        available: true,
        authStatus: "unauthenticated",
        authDetail: "尚未登录",
        authDetailCode: "runtime.auth.detail.signedOut",
      })).toBe("Not signed in yet");
      expect(remoteRuntimeIssue({
        type: "codex-app",
        available: false,
        hint: "未检测到 Codex CLI",
        hintCode: "runtime.hint.codexNotFound",
        hintParams: { bin: "codex" },
      })).toContain("codex");
      expect(remoteRuntimeIssue({
        type: "codex-app",
        available: false,
        hint: "未检测到 Codex CLI",
        hintCode: "runtime.hint.codexNotFound",
        hintParams: { bin: "codex" },
      })).not.toMatch(/[\u4e00-\u9fff]/);
    } finally {
      await i18n.changeLanguage(prev);
    }
  });
});

describe("remote CLI session configuration", () => {
  it("preserves the parent execution mode without inheriting model overrides", () => {
    const parent = { id: "p", hostId: "host", session: {
      runtimeType: "codex-app", remoteExecutionMode: "remote-cli", model: "local", reasoningEffort: "high",
    } } as ChannelRecord;
    expect(isRemoteCli(parent)).toBe(true);
    expect(sessionInput("pi", undefined, parent)).toEqual({
      parentSessionId: "p", runtimeType: "pi", remoteExecutionMode: "remote-cli", reuseEmpty: false,
    });
    parent.session!.remoteExecutionMode = "local-proxy";
    expect(isRemoteCli(parent)).toBe(false);
    expect(sessionInput("pi", undefined, parent).remoteExecutionMode).toBe("local-proxy");
    expect(sessionInput("pi").reuseEmpty).toBe(true);
  });

  it("keeps an explicit remote model on creation and clears overrides when switching adapters", () => {
    expect(sessionInput("codex-app", { projectId: "p", remoteExecutionMode: "remote-cli", model: "remote" }))
      .toMatchObject({ model: "remote", remoteExecutionMode: "remote-cli", reuseEmpty: false });
    expect(sessionInput("codex-app", {
      projectId: "p", remoteExecutionMode: "remote-cli", model: "remote", reasoningEffort: "high",
    })).toMatchObject({ model: "remote", reasoningEffort: "high", reuseEmpty: false });
    expect(remoteRuntimePatch("claude-sdk")).toEqual({
      runtimeType: "claude-sdk", remoteExecutionMode: "remote-cli", model: null, reasoningEffort: null, orchestrator: null,
    });
  });
});
