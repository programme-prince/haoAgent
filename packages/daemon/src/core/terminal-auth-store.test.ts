import { describe, expect, it } from "vitest";
import { DaemonEventBus } from "./event-bus.js";
import { TerminalAuthStore } from "./terminal-auth-store.js";

describe("TerminalAuthStore (T21)", () => {
  it("binds remote grants to host and POSIX cwd on every OS and rejects re-registration", async () => {
    const store = new TerminalAuthStore(new DaemonEventBus());
    const hostId = "rh_aaaaaaaaaaaa";
    const other = "rh_bbbbbbbbbbbb";
    const ssh = { id: "remote-a", hostId, channelId: "demo", cwd: "/srv/Foo/", title: "Demo",
      shell: "ssh" as const, alive: true, isAgentCli: false };
    const request = { terminalId: ssh.id, hostId, botId: "bot", channelId: "demo", permission: "read" as const };
    const denied = { allowed: false, needsApproval: false };
    store.registerTerminal(ssh);
    store.registerTerminal({ ...ssh, hostId: other, id: "remote-b" });
    expect(store.checkAccess(request)).toMatchObject(denied);
    const grant = store.setGrant({ ...request, permissions: { read: true, write: false, execute: false }, grantedBy: "user" });
    expect(grant?.hostId).toBe(hostId);
    expect(store.checkAccess({ ...request, workspaceRoot: "/srv/Foo" }).allowed).toBe(true);
    expect(store.checkAccess({ ...request, workspaceRoot: "/srv/foo" })).toMatchObject(denied);
    expect(store.checkAccess({ ...request, hostId: undefined })).toMatchObject(denied);
    expect(store.checkAccess({ ...request, hostId: other })).toMatchObject(denied);
    expect(store.checkAccess({ ...request, terminalId: "remote-b" })).toMatchObject(denied);
    expect(store.checkAccess({ ...request, terminalId: "remote-b", hostId: other })).toMatchObject(denied);
    expect(store.checkAccess({ ...request, permission: "write" })).toMatchObject({ needsApproval: true });
    expect(store.listAuthorizedTerminals("bot", "demo").map(x => x.terminal.id)).toEqual([ssh.id]);
    expect(() => store.registerTerminal({ ...ssh, hostId: other })).toThrow();
    expect(() => store.registerTerminal({ ...ssh, cwd: "/srv/foo" })).toThrow();
    expect(() => store.registerTerminal({ ...ssh, shell: "cmd" })).toThrow();
    expect(() => store.registerTerminal({ ...ssh, cwd: "/tmp/../../etc" })).toThrow();
    expect(() => store.registerTerminal({ ...ssh, isAgentCli: true })).toThrow();
    expect((await store.dispatchOperation({ ...request, traceId: "t", hostId: other })).ok).toBe(false);
    store.unregisterTerminal(ssh.id);
    expect(store.listGrants(ssh.id)).toEqual([]);
  });
  it("denies Bot access to manual terminals by default and separates read/write/execute permissions", () => {
    const bus = new DaemonEventBus();
    const store = new TerminalAuthStore(bus);

    store.registerTerminal({
      id: "term-1",
      channelId: "ch_dm_alpha",
      cwd: "D:\\proj\\alpha",
      title: "PowerShell 1",
      shell: "powershell",
      isAgentCli: false,
      pid: 1001,
      alive: true,
    });

    // Default deny
    expect(store.listAuthorizedTerminals("alpha", "ch_dm_alpha")).toEqual([]);
    const check0 = store.checkAccess({
      terminalId: "term-1",
      botId: "alpha",
      channelId: "ch_dm_alpha",
      permission: "read",
    });
    expect(check0.allowed).toBe(false);
    if (!check0.allowed) {
      expect(check0.code).toBe("unauthorized");
      expect(check0.needsApproval).toBe(true);
    }

    // Grant read only -> read allowed, write & execute still denied
    store.setGrant({
      terminalId: "term-1",
      botId: "alpha",
      permissions: { read: true, write: false, execute: false },
      grantedBy: "user",
    });
    expect(store.listAuthorizedTerminals("alpha", "ch_dm_alpha")).toHaveLength(1);
    expect(
      store.checkAccess({ terminalId: "term-1", botId: "alpha", channelId: "ch_dm_alpha", permission: "read" }).allowed
    ).toBe(true);
    expect(
      store.checkAccess({ terminalId: "term-1", botId: "alpha", channelId: "ch_dm_alpha", permission: "write" }).allowed
    ).toBe(false);
    expect(
      store.checkAccess({ terminalId: "term-1", botId: "alpha", channelId: "ch_dm_alpha", permission: "execute" }).allowed
    ).toBe(false);

    // Revoking immediately blocks read
    expect(store.revokeGrant("term-1", "alpha")).toBe(true);
    expect(
      store.checkAccess({ terminalId: "term-1", botId: "alpha", channelId: "ch_dm_alpha", permission: "read" }).allowed
    ).toBe(false);
  });

  it("hard-blocks cross-channel and cross-bot access and records audit entries", () => {
    const bus = new DaemonEventBus();
    const store = new TerminalAuthStore(bus);

    store.registerTerminal({
      id: "term-alpha",
      channelId: "ch_dm_alpha",
      cwd: "D:\\proj\\alpha",
      title: "CMD 1",
      shell: "cmd",
      isAgentCli: false,
      pid: 2001,
      alive: true,
    });
    store.setGrant({
      terminalId: "term-alpha",
      botId: "alpha",
      permissions: { read: true, write: true, execute: true },
      grantedBy: "user",
    });

    // Different Bot in same channel has no grant
    const otherBot = store.checkAccess({
      terminalId: "term-alpha",
      botId: "beta",
      channelId: "ch_dm_alpha",
      permission: "read",
    });
    expect(otherBot.allowed).toBe(false);

    // Cross-channel request is hard-blocked (needsApproval = false)
    const crossChannel = store.checkAccess({
      terminalId: "term-alpha",
      botId: "alpha",
      channelId: "ch_dm_beta",
      permission: "execute",
    });
    expect(crossChannel.allowed).toBe(false);
    if (!crossChannel.allowed) {
      expect(crossChannel.code).toBe("cross_scope");
      expect(crossChannel.needsApproval).toBe(false);
    }

    const audits = store.listAudit("term-alpha");
    expect(audits.some((a) => a.decision === "blocked_cross_scope")).toBe(true);
  });

  it("blocks Bot write/execute during human takeover and purges grants on terminal close", async () => {
    const bus = new DaemonEventBus();
    const store = new TerminalAuthStore(bus);

    store.registerTerminal({
      id: "term-cli",
      channelId: "ch_dm_alpha",
      cwd: "D:\\proj\\alpha",
      title: "Codex CLI 1",
      shell: "cmd",
      isAgentCli: true,
      agentId: "codex",
      pid: 3001,
      alive: true,
    });
    store.setGrant({
      terminalId: "term-cli",
      botId: "alpha",
      permissions: { read: true, write: true, execute: true },
      grantedBy: "user",
    });

    store.setControlOwner("term-cli", "human_takeover", "user");
    // Read still allowed during takeover, write/execute hard-blocked
    expect(
      store.checkAccess({ terminalId: "term-cli", botId: "alpha", channelId: "ch_dm_alpha", permission: "read" }).allowed
    ).toBe(true);
    const writeBlocked = store.checkAccess({
      terminalId: "term-cli",
      botId: "alpha",
      channelId: "ch_dm_alpha",
      permission: "write",
    });
    expect(writeBlocked.allowed).toBe(false);
    if (!writeBlocked.allowed) {
      expect(writeBlocked.code).toBe("human_takeover");
      expect(writeBlocked.needsApproval).toBe(false);
    }

    // Dispatch operation and close terminal -> pending op resolves cleanly with error and grants purged
    const pendingPromise = store.dispatchOperation({
      terminalId: "term-cli",
      botId: "alpha",
      channelId: "ch_dm_alpha",
      traceId: "tr-1",
      permission: "read",
      maxLines: 20,
    });
    store.unregisterTerminal("term-cli");
    const result = await pendingPromise;
    expect(result.ok).toBe(false);
    expect(store.listGrants("term-cli")).toEqual([]);
  });
});
