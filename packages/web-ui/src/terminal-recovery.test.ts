import { describe, expect, it, vi } from "vitest";
import type { TerminalDaemonSessionInfo } from "@haoagent/shared";
import {
  boundTerminalSnapshot,
  loadPersistedTerminalState,
  reconcilePaneRecovery,
  redactTerminalSnapshot,
  type PersistedPaneRecord,
} from "./terminal-recovery.js";

describe("terminal recovery helpers (T23)", () => {
  it("redacts sensitive credentials and enforces bounded tail size", () => {
    const raw = "prefix\nAPI_KEY=super_secret_12345\nAuthorization: Bearer abcdefghijklmnopqrstuvwxyz\n" + "X".repeat(120);
    const clean = redactTerminalSnapshot(raw);
    expect(clean).not.toContain("super_secret_12345");
    expect(clean).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(clean).toContain("[REDACTED]");
    expect(clean).toContain("[REDACTED_TOKEN]");

    const bounded = boundTerminalSnapshot("0123456789".repeat(10), 30);
    expect(bounded.truncated).toBe(true);
    expect(bounded.text.length).toBe(30);
  });

  it("restores each fresh pane ID only once and removes duplicate layout leaves", () => {
    const pane = { id: "a", savedAt: 100 };
    const saved = { version: 1, savedAt: 100, groups: [
      { layout: "a", panes: [{ ...pane, savedAt: 0 }] },
      { layout: { first: "a", second: "a" }, panes: [pane, pane] },
      { layout: { first: "a", second: "b" }, panes: [pane, { ...pane, id: "b" }] },
    ] };
    vi.stubGlobal("localStorage", { getItem: () => JSON.stringify(saved) });
    try {
      const restored = loadPersistedTerminalState(false, 100, 50);
      expect(restored?.groups.map(g => g.layout)).toEqual(["a", "b"]);
      expect(restored?.groups.flatMap(g => g.panes.map(p => p.id))).toEqual(["a", "b"]);
    } finally { vi.unstubAllGlobals(); }
  });

  it("distinguishes reattachable live sessions from exited read-only history honestly", () => {
    const basePane: PersistedPaneRecord = {
      id: "11111111-1111-4111-8111-111111111111",
      channelId: "ch_dm_alpha",
      cwd: "D:\\proj",
      shell: "cmd",
      title: "CMD 1",
      historySnapshot: "echo hello\nhello",
      savedAt: Date.now(),
    };

    const liveSession: TerminalDaemonSessionInfo = {
      id: basePane.id,
      cwd: basePane.cwd,
      shell: "cmd",
      cols: 80,
      rows: 24,
      pid: 7777,
      status: "running",
      bufferTruncated: false,
      updatedAt: Date.now(),
    };

    const liveResult = reconcilePaneRecovery(basePane, new Map([[basePane.id, liveSession]]));
    expect(liveResult.recoveryKind).toBe("reattached");
    expect(liveResult.daemonSession?.pid).toBe(7777);

    const exitedResult = reconcilePaneRecovery(
      basePane,
      new Map([[basePane.id, { ...liveSession, status: "exited", pid: undefined, exitCode: 0 }]])
    );
    expect(exitedResult.recoveryKind).toBe("readonly_history");
    expect(exitedResult.pane.code).toBe(0);

    const missingResult = reconcilePaneRecovery(basePane, new Map());
    expect(missingResult.recoveryKind).toBe("readonly_history");
    expect(missingResult.pane.error).toContain("只读历史快照");
  });
});
