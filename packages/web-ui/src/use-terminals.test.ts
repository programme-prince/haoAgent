import { afterEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DesktopTerminal, RemoteHostSummary } from "@haoagent/shared";
import {
  floatingScopeKey,
  pickFloatingToggleTarget,
  pickNextFloatingTabAfterClose,
  resolveRemoteTerminalDir,
  resolveSplitPaneSpec,
  resolveTerminalCreatePlan,
  useTerminals,
  type Group,
  type Pane,
  type TerminalState,
} from "./use-terminals.js";
import { createInitialTerminalActivity } from "./terminal-status.js";

const hostA: RemoteHostSummary = {
  id: "rh_012345abcdef",
  label: "Prod",
  host: "prod.example.com",
  port: 22,
  username: "dev",
  authMethod: "agent",
  persistTerminals: true,
  rememberPassphrase: false,
  kind: "ssh",
  systemSshConnectionReuse: true,
  source: "manual",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  state: "connected",
};

const hostB: RemoteHostSummary = {
  ...hostA,
  id: "rh_fedcba543210",
  label: "Staging",
  host: "staging.example.com",
};

function makePane(overrides: Partial<Pane> = {}): Pane {
  return {
    id: crypto.randomUUID(),
    channelId: "floating",
    cwd: "C:\\Users\\demo",
    shell: "powershell",
    title: "PowerShell 1",
    status: "running",
    activity: createInitialTerminalActivity(),
    controlOwner: "user",
    recoveryKind: "live",
    ...overrides,
  };
}

function makeGroup(pane: Pane, id = pane.id): Group {
  return {
    id,
    root: pane.cwd,
    channelId: pane.channelId,
    cwd: pane.cwd,
    layout: pane.id,
    focus: pane.id,
    panes: [pane],
  };
}

function makeBridge(): DesktopTerminal {
  return {
    windows: true,
    shells: async () => ["powershell", "cmd"],
    getSystemInfo: async () => ({ platform: "win32" }),
    agents: async () => [],
    home: async () => "C:\\Users\\demo",
    start: async () => {},
    send: () => {},
    listen: () => () => {},
    listSessions: async () => ({ persistent: false, sessions: [] }),
    attach: async () => ({ found: false }),
    clearHistory: async () => {},
    stopSession: async () => {},
    stopAllSessions: async () => {},
    restartDaemon: async () => ({ ok: false }),
    relaunchAsAdmin: async () => ({ ok: false }),
    setRuntimeConfig: async () => {},
    filePath: (file) => (file instanceof File ? file.name : ""),
    saveClipboardImage: async () => "",
    shortcutFree: async () => true,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("floating and remote terminal logic", () => {
  it("normalizes remote working directories and rejects local or invalid paths", () => {
    expect(resolveRemoteTerminalDir("/home/dev/project", "/srv")).toBe("/home/dev/project");
    expect(resolveRemoteTerminalDir("C:\\Users\\demo", "/home/dev")).toBe("/home/dev");
    expect(resolveRemoteTerminalDir("C:\\Users\\demo", "D:\\repo")).toBe("/");
    expect(resolveRemoteTerminalDir("/home/../etc", "")).toBe("/");
    expect(resolveRemoteTerminalDir("", "")).toBe("/");
  });

  it("plans remote creation under remote context and never falls back to local shell", () => {
    expect(
      resolveTerminalCreatePlan({
        hasBridge: true,
        channelId: "floating",
        cwd: "/home/dev/repo",
        shell: "powershell",
        directory: "/home/dev/repo",
        remoteContext: { hostId: hostA.id, host: hostA },
      })
    ).toEqual({ kind: "remote", host: hostA, cwd: "/home/dev/repo" });

    expect(
      resolveTerminalCreatePlan({
        hasBridge: true,
        channelId: "floating",
        cwd: "C:\\Users\\demo",
        shell: "powershell",
        directory: "C:\\Users\\demo",
        remoteContext: { hostId: hostA.id, host: hostA },
      })
    ).toEqual({ kind: "remote", host: hostA, cwd: "/" });

    expect(
      resolveTerminalCreatePlan({
        hasBridge: true,
        channelId: "floating",
        cwd: "/home/dev/repo",
        shell: "powershell",
        directory: "/home/dev/repo",
        remoteContext: { hostId: hostA.id, host: undefined },
      })
    ).toEqual({ kind: "host-unavailable" });

    expect(
      resolveTerminalCreatePlan({
        hasBridge: true,
        channelId: "floating",
        cwd: "/home/dev/repo",
        shell: "powershell",
        directory: "/home/dev/repo",
        child: "ch_dm_other",
        remoteContext: { hostId: hostA.id, host: hostA },
      })
    ).toEqual({ kind: "noop" });

    expect(
      resolveTerminalCreatePlan({
        hasBridge: true,
        channelId: "floating",
        cwd: "C:\\Users\\demo",
        shell: "powershell",
        directory: "C:\\Users\\demo",
      })
    ).toEqual({ kind: "local", shell: "powershell", cwd: "C:\\Users\\demo" });

    expect(
      resolveTerminalCreatePlan({
        hasBridge: true,
        channelId: "floating",
        cwd: "C:\\Users\\demo",
        shell: "ssh",
        directory: "C:\\Users\\demo",
      })
    ).toEqual({ kind: "noop" });
  });

  it("matches floating tabs by host context so channel switches never mismatch local/remote", () => {
    const localTab1 = makeGroup(makePane({ title: "PowerShell 1" }), "local-1");
    const localTab2 = makeGroup(makePane({ title: "PowerShell 2" }), "local-2");
    const hostATab1 = makeGroup(
      makePane({ shell: "ssh", hostId: hostA.id, cwd: "/home/dev/a", title: "SSH · Prod" }),
      "ssh-a-1"
    );
    const hostATab2 = makeGroup(
      makePane({ shell: "ssh", hostId: hostA.id, cwd: "/home/dev/b", title: "SSH · Prod" }),
      "ssh-a-2"
    );
    const hostBTab = makeGroup(
      makePane({ shell: "ssh", hostId: hostB.id, cwd: "/srv/b", title: "SSH · Staging" }),
      "ssh-b-1"
    );
    const all = [localTab1, localTab2, hostATab1, hostATab2, hostBTab];

    // Switching from local -> remote hostA must NOT reopen local tabs.
    expect(pickFloatingToggleTarget([localTab1, localTab2], "local-1", hostA.id)).toBeUndefined();
    // Switching from remote hostA -> local must NOT reopen SSH tabs.
    expect(pickFloatingToggleTarget([hostATab1, hostATab2], "ssh-a-1", undefined)).toBeUndefined();
    // Switching from remote hostA -> remote hostB must NOT reopen hostA tabs.
    expect(pickFloatingToggleTarget([hostATab1, hostATab2], "ssh-a-1", hostB.id)).toBeUndefined();
    // Reopening on the same host prefers last visible, then latest for that host.
    expect(pickFloatingToggleTarget(all, "ssh-a-1", hostA.id)?.id).toBe("ssh-a-1");
    expect(pickFloatingToggleTarget(all, undefined, hostA.id, "ssh-a-1")?.id).toBe("ssh-a-1");
    expect(pickFloatingToggleTarget(all, "missing", hostA.id)?.id).toBe("ssh-a-2");
    // Local project keeps reusing local floating tabs across workspace switches (T12).
    expect(pickFloatingToggleTarget(all, "local-1", undefined)?.id).toBe("local-1");
    expect(pickFloatingToggleTarget(all, "ssh-a-1", undefined)?.id).toBe("local-2");
  });

  it("preserves remote host metadata and persist flag when splitting panes", () => {
    const remotePane = makePane({
      shell: "ssh",
      hostId: hostA.id,
      cwd: "/home/dev/app",
      title: "SSH · Prod · dev@prod.example.com:22",
      persist: true,
      leaseId: "pl_old",
    });
    expect(resolveSplitPaneSpec(remotePane, "powershell", "/")).toEqual({
      shell: "ssh",
      cwd: "/home/dev/app",
      hostId: hostA.id,
      title: "SSH · Prod · dev@prod.example.com:22",
      persist: true,
    });

    const localPane = makePane({ shell: "cmd", cwd: "D:\\work" });
    expect(resolveSplitPaneSpec(localPane, "powershell", "C:\\")).toEqual({
      shell: "cmd",
      cwd: "D:\\work",
    });

    const agentPane = makePane({
      shell: "cmd",
      cwd: "D:\\work",
      agent: { agent: "codex", mode: "new", displayName: "Codex CLI" },
    });
    expect(resolveSplitPaneSpec(agentPane, "powershell", "C:\\")).toEqual({
      shell: "powershell",
      cwd: "D:\\work",
    });
  });

  it("keeps floating close fallback and scope keys isolated per host", () => {
    expect(floatingScopeKey("floating")).toBe(JSON.stringify(["floating", ""]));
    expect(floatingScopeKey("floating", hostA.id)).toBe(JSON.stringify(["floating", hostA.id]));

    const localTab1 = makeGroup(makePane({ title: "PowerShell 1" }), "local-1");
    const localTab2 = makeGroup(makePane({ title: "PowerShell 2" }), "local-2");
    const hostATab1 = makeGroup(
      makePane({ shell: "ssh", hostId: hostA.id, cwd: "/home/dev/a", title: "SSH · Prod" }),
      "ssh-a-1"
    );
    const hostATab2 = makeGroup(
      makePane({ shell: "ssh", hostId: hostA.id, cwd: "/home/dev/b", title: "SSH · Prod" }),
      "ssh-a-2"
    );
    const hostBTab = makeGroup(
      makePane({ shell: "ssh", hostId: hostB.id, cwd: "/srv/b", title: "SSH · Staging" }),
      "ssh-b-1"
    );

    // Closing one remote tab selects another tab for the same host.
    expect(pickNextFloatingTabAfterClose([localTab1, hostATab1, hostBTab], hostA.id)?.id).toBe("ssh-a-1");
    // Closing the last tab for a host collapses instead of jumping to local or another host.
    expect(pickNextFloatingTabAfterClose([localTab1, hostBTab], hostA.id)).toBeUndefined();
    // Closing the last local tab collapses instead of jumping to a remote SSH tab.
    expect(pickNextFloatingTabAfterClose([hostATab1, hostBTab], undefined)).toBeUndefined();
    // Closing one local tab selects the previous local tab even when SSH tabs exist.
    expect(pickNextFloatingTabAfterClose([localTab1, hostATab2, hostBTab], undefined)?.id).toBe("local-1");
    expect(pickNextFloatingTabAfterClose([localTab1, localTab2, hostATab1], undefined)?.id).toBe("local-2");
  });

  it("exposes remote availability and reports missing host instead of opening local shell in floating hook", () => {
    vi.stubGlobal("window", {
      __HAOAGENT_TERMINAL__: makeBridge(),
    });
    const onHostUnavailable = vi.fn();
    let captured!: TerminalState;

    function Probe() {
      captured = useTerminals(
        "floating",
        "/home/dev/proj",
        true,
        "powershell",
        true,
        undefined,
        { hostId: hostA.id, host: undefined, onHostUnavailable }
      );
      return null;
    }

    renderToStaticMarkup(React.createElement(Probe));
    expect(captured.floating).toBe(true);
    expect(captured.available).toBe(true);
    expect(captured.remoteHostId).toBe(hostA.id);
    expect(captured.remoteHost).toBeUndefined();
    captured.toggle();
    expect(onHostUnavailable).toHaveBeenCalledTimes(1);
    expect(captured.tabs).toHaveLength(0);
  });

  it("allows floating hook to expose remoteHost when bound to a configured remote host", () => {
    vi.stubGlobal("window", {
      __HAOAGENT_TERMINAL__: makeBridge(),
    });
    let captured!: TerminalState;

    function Probe() {
      captured = useTerminals(
        "floating",
        "/home/dev/proj",
        true,
        "powershell",
        true,
        undefined,
        { hostId: hostA.id, host: hostA }
      );
      return null;
    }

    renderToStaticMarkup(React.createElement(Probe));
    expect(captured.floating).toBe(true);
    expect(captured.available).toBe(true);
    expect(captured.remoteHostId).toBe(hostA.id);
    expect(captured.remoteHost).toBe(hostA);
  });
});
