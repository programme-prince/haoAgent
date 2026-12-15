import { describe, expect, it } from "vitest";
import type { RuntimeEvent } from "@haoagent/shared";
import {
  PtyFallbackAdapter,
  PtyFallbackSession,
  type PtyTransportHandle,
} from "./pty.js";

function createFakeTransport() {
  const written: string[] = [];
  const dataListeners = new Set<(chunk: string) => void>();
  const exitListeners = new Set<(info: { code: number; error?: string }) => void>();
  let killed = false;

  const handle: PtyTransportHandle = {
    pid: 9999,
    write(data: string) {
      written.push(data);
    },
    kill() {
      killed = true;
    },
    onData(cb) {
      dataListeners.add(cb);
      return () => dataListeners.delete(cb);
    },
    onExit(cb) {
      exitListeners.add(cb);
      return () => exitListeners.delete(cb);
    },
  };

  return {
    handle,
    written,
    isKilled: () => killed,
    emitData: (chunk: string) => dataListeners.forEach((cb) => cb(chunk)),
    emitExit: (code: number, error?: string) => exitListeners.forEach((cb) => cb({ code, error })),
  };
}

const baseOptions = {
  botId: "alpha",
  botName: "Alpha",
  channelId: "ch_dm_alpha",
  cwd: process.cwd(),
  systemPrompt: "",
  mcpServers: [],
  runtimeConfig: {},
  approvalPolicy: "ask-all" as const,
};

describe("PtyFallbackAdapter & single-writer human takeover (T22)", () => {
  it("reports unavailable without a trusted desktop PTY transport", async () => {
    const adapter = new PtyFallbackAdapter();
    const health = await adapter.checkHealth();
    expect(health.type).toBe("pty");
    expect(health.available).toBe(false);
    await expect(adapter.createSession(baseOptions)).rejects.toThrow("桌面端 PTY 宿主");
  });

  it("enforces strict single-writer control during takeover, handback, and cancel", async () => {
    const fake = createFakeTransport();
    const adapter = new PtyFallbackAdapter(() => fake.handle);
    const session = (await adapter.createSession(baseOptions)) as PtyFallbackSession;

    // Initial owner is agent -> agent can write, direct human writePty is rejected
    expect(session.getControlOwner()).toBe("agent");
    expect(session.writeFromAgent("ls\r").ok).toBe(true);
    expect(() => session.writePty("whoami\r")).toThrow("人工接管");

    // Human takes over -> human writePty succeeds, agent automatic writes are blocked!
    expect(session.takeover()).toBe(true);
    expect(session.getControlOwner()).toBe("human_takeover");
    session.writePty("manual_cmd\r");
    const blocked = session.writeFromAgent("auto_agent_cmd\r");
    expect(blocked.ok).toBe(false);
    expect(blocked.blockedByTakeover).toBe(true);

    // Agent sendTurn during takeover emits structured HUMAN_TAKEOVER_ACTIVE error and does not write
    const events: RuntimeEvent[] = [];
    for await (const ev of session.sendTurn("should-not-write")) {
      events.push(ev);
    }
    expect(events.some((e) => e.type === "error" && e.code === "HUMAN_TAKEOVER_ACTIVE")).toBe(true);
    expect(fake.written).toEqual(["ls\r", "manual_cmd\r"]);

    // Cancel takeover sends Ctrl+C (\x03) and hands control back to agent
    expect(session.cancelTakeover()).toBe(true);
    expect(session.getControlOwner()).toBe("agent");
    expect(fake.written.at(-1)).toBe("\x03");
    expect(session.writeFromAgent("after_handback\r").ok).toBe(true);

    await session.close();
    expect(fake.isKilled()).toBe(true);
  });

  it("releases takeover lock cleanly when underlying PTY exits abnormally", async () => {
    const fake = createFakeTransport();
    const session = new PtyFallbackSession(fake.handle, baseOptions);
    const transitions: string[] = [];
    session.onControlChange((ev) => transitions.push(ev.owner));

    session.takeover();
    expect(session.getControlOwner()).toBe("human_takeover");

    fake.emitExit(13, "宿主意外退出");
    expect(session.isAlive()).toBe(false);
    expect(session.getControlOwner()).toBe("user");
    expect(transitions).toEqual(["human_takeover", "user"]);
    expect(session.takeover()).toBe(false);
  });
});
