import { afterEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DesktopTerminal, RemoteHostSummary } from "@haoagent/shared";
import TerminalDock, { terminalSelectionTheme } from "./TerminalDock.js";
import type { Group, Pane, TerminalState } from "../use-terminals.js";
import type { TerminalPreferences } from "../terminal-preferences.js";
import { createInitialTerminalActivity } from "../terminal-status.js";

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

const prefs: TerminalPreferences = {
  value: { dark: true, font: "Cascadia Mono", size: 14, shell: "powershell", directory: "", key: "A" },
  home: "C:\\Users\\demo",
  shells: ["powershell", "cmd"],
  save: () => {},
};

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

function makeState(paneOverrides: Partial<Pane> = {}, stateOverrides: Partial<TerminalState> = {}): TerminalState {
  const pane: Pane = {
    id: "11111111-1111-4111-8111-111111111111",
    channelId: "floating",
    cwd: "/home/dev/proj",
    shell: "ssh",
    hostId: hostA.id,
    title: "SSH · Prod · dev@prod.example.com:22",
    status: "running",
    activity: createInitialTerminalActivity(),
    controlOwner: "user",
    recoveryKind: "live",
    ...paneOverrides,
  };
  const group: Group = {
    id: pane.id,
    root: pane.cwd,
    channelId: pane.channelId,
    cwd: pane.cwd,
    layout: pane.id,
    focus: pane.id,
    panes: [pane],
  };
  const tab = {
    ...group,
    title: pane.title,
    status: pane.status,
    pid: pane.pid,
    activity: pane.activity,
  };
  return {
    groups: [group],
    receive: () => {},
    floating: true,
    split: () => {},
    focus: () => {},
    resize: () => {},
    closePane: async () => {},
    restartPane: () => {},
    clearRecoveryHistory: () => {},
    clearPaneHistory: () => {},
    dockHeight: 246,
    setDockHeight: () => {},
    inUse: () => false,
    available: true,
    tabs: [tab],
    local: [tab],
    active: tab,
    expanded: "",
    setExpanded: () => {},
    create: () => {},
    createRemote: () => {},
    createAgent: () => {},
    select: () => {},
    toggle: () => {},
    close: async () => true,
    update: () => {},
    remoteHost: hostA,
    remoteHostId: hostA.id,
    ...stateOverrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function contrastRatio(foreground: string, background: string): number {
  const luminance = (hex: string) => {
    const channels = [0, 2, 4].map(offset => Number.parseInt(hex.slice(offset + 1, offset + 3), 16) / 255);
    const linear = channels.map(channel => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
  };
  const lighter = Math.max(luminance(foreground), luminance(background));
  const darker = Math.min(luminance(foreground), luminance(background));
  return (lighter + 0.05) / (darker + 0.05);
}

describe("TerminalDock floating remote terminal UI", () => {
  it("uses a visible dark terminal selection for focused and inactive selections", () => {
    const colors: Record<string, string> = {
      "accent-ring": "rgba(20, 20, 19, 0.18)",
      "accent-soft": "#f6ded7",
      primary: "#161616",
    };
    const color = (name: string) => colors[name] ?? "";

    expect(terminalSelectionTheme(true, color)).toEqual({
      selectionBackground: "#f6ded7",
      selectionForeground: "#161616",
      selectionInactiveBackground: "#f6ded7",
    });
    expect(terminalSelectionTheme(true, color).selectionBackground).not.toMatch(/rgba\([^)]*,\s*0(?:\.0+)?\s*\)$/);
    expect(contrastRatio("#f6ded7", "#161616")).toBeGreaterThan(3);
    expect(contrastRatio("#161616", "#f6ded7")).toBeGreaterThan(4.5);
    expect(terminalSelectionTheme(false, color)).toEqual({ selectionBackground: "rgba(20, 20, 19, 0.18)" });
  });

  it("labels the floating new-terminal button honestly for remote, missing remote, and local contexts", () => {
    vi.stubGlobal("window", { __HAOAGENT_TERMINAL__: makeBridge(), innerWidth: 1280, innerHeight: 800 });

    const remoteHtml = renderToStaticMarkup(
      React.createElement(TerminalDock, {
        state: makeState(),
        prefs,
        openFile: () => {},
      })
    );
    expect(remoteHtml).toContain("SSH · Prod");

    const unavailableHtml = renderToStaticMarkup(
      React.createElement(TerminalDock, {
        state: makeState({}, { remoteHost: undefined, remoteHostId: hostA.id }),
        prefs,
        openFile: () => {},
      })
    );
    expect(unavailableHtml).toMatch(/远程主机不可用|remote host unavailable/);

    const localHtml = renderToStaticMarkup(
      React.createElement(TerminalDock, {
        state: makeState(
          { shell: "powershell", hostId: undefined, cwd: "C:\\Users\\demo", title: "PowerShell 1" },
          { remoteHost: undefined, remoteHostId: undefined }
        ),
        prefs,
        openFile: () => {},
      })
    );
    expect(localHtml).toMatch(/PowerShell/);
    expect(localHtml).not.toMatch(/远程主机不可用|remote host unavailable/);
  });

  it("shows the restart control bar when a floating remote pane exits with an error, while hiding bot controls", () => {
    vi.stubGlobal("window", { __HAOAGENT_TERMINAL__: makeBridge(), innerWidth: 1280, innerHeight: 800 });

    const exitedHtml = renderToStaticMarkup(
      React.createElement(TerminalDock, {
        state: makeState({ status: "exited", code: -1, error: "SSH connection failed" }),
        channelBots: [{ id: "bot1", name: "Bot 1" }],
        prefs,
        openFile: () => {},
      })
    );
    expect(exitedHtml).toContain("term-control-bar exited");
    expect(exitedHtml).toContain("term-control-recover-btn");
    expect(exitedHtml).toContain("SSH connection failed");
    expect(exitedHtml).not.toContain("term-bar-auth-btn");

    const runningHtml = renderToStaticMarkup(
      React.createElement(TerminalDock, {
        state: makeState({ status: "running", controlOwner: "agent" }),
        channelBots: [{ id: "bot1", name: "Bot 1" }],
        prefs,
        openFile: () => {},
      })
    );
    expect(runningHtml).not.toContain("term-control-bar");
    expect(runningHtml).not.toContain("term-bar-auth-btn");
  });
});
