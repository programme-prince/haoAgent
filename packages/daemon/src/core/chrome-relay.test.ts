import { describe, expect, it, vi } from "vitest";
import { ChromeRelayHub } from "./chrome-relay.js";

describe("ChromeRelayHub", () => {
  it("authenticates tokens, responds to heartbeats, resolves commands, and detects stale timeouts", async () => {
    let clock = 1_000;
    const hub = new ChromeRelayHub({
      token: "tok_test_123456",
      heartbeatTimeoutMs: 45_000,
      now: () => clock,
    });

    expect(hub.verifyToken("tok_test_123456")).toBe(true);
    expect(hub.verifyToken("wrong")).toBe(false);
    expect(hub.isConnected()).toBe(false);

    const sent: string[] = [];
    hub.attach({ send: (d) => sent.push(d), close: vi.fn() }, { extensionVersion: "0.1.0" });
    expect(hub.isConnected()).toBe(true);

    hub.handleMessage(JSON.stringify({ type: "ping" }));
    expect(JSON.parse(sent[0]).type).toBe("pong");

    const promise = hub.sendCommand("Page.navigate", { url: "https://example.com" });
    const outgoing = JSON.parse(sent[1]);
    expect(outgoing.method).toBe("Page.navigate");

    hub.handleMessage(JSON.stringify({ type: "result", id: outgoing.id, result: { ok: true } }));
    await expect(promise).resolves.toEqual({ ok: true });

    clock += 46_000;
    expect(hub.isConnected()).toBe(false);
  });
});
