import { EventEmitter } from "node:events";
import type { Client, ConnectConfig, HostVerifier } from "ssh2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RemoteHostSchema } from "@haoagent/shared";
import { SshConnection } from "./ssh-connection.js";
import { SshError } from "./ssh-errors.js";

const host = RemoteHostSchema.parse({ id: "rh_000000000001", label: "Demo", host: "demo.test",
  username: "unit", createdAt: "", updatedAt: "" });
class FakeClient extends EventEmitter {
  config!: ConnectConfig;
  connect(config: ConnectConfig) { this.config = config; }
  setNoDelay() {}
  destroy = vi.fn();
}
function setup() {
  vi.useFakeTimers();
  const clients: FakeClient[] = [];
  const config = { resolve: vi.fn(async () => ({ host })) };
  const keys = { verify: vi.fn(async () => {}) };
  const callbacks = {
    onStateChange: vi.fn(),
    onCredentialRequest: vi.fn(),
    onHostKeyVerification: vi.fn(),
  };
  const connection = new SshConnection(host, callbacks, {
    config, keys, reconnectDelays: [10, 20], createClient: () => {
      const client = new FakeClient();
      clients.push(client);
      return client as unknown as Client;
    },
  });
  return { clients, config, keys, connection };
}
afterEach(() => vi.useRealTimers());

describe("SSH connection lifecycle", () => {
  it("shares a bounded automatic attempt and backs off after a network failure", async () => {
    const { connection, clients } = setup();
    connection.connect(true);
    const pending = connection.waitUntilConnected();
    connection.connect(true);
    expect(connection.waitUntilConnected()).toBe(pending);
    const failed = expect(pending).rejects.toMatchObject({ kind: "network" });
    await vi.advanceTimersByTimeAsync(0);
    clients[0].emit("error", { code: "ECONNREFUSED" });
    await failed;
    expect(() => connection.connect(true)).toThrow();
    await vi.advanceTimersByTimeAsync(10);
    expect(clients).toHaveLength(1);
    connection.connect(true);
    const retry = connection.waitUntilConnected();
    await vi.advanceTimersByTimeAsync(0);
    clients[1].emit("ready");
    await expect(retry).resolves.toMatchObject({ client: clients[1] });
    clients[1].emit("close");
    expect(connection.state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(20);
    expect(clients).toHaveLength(3);
    connection.dispose();
  });

  it("wakes an automatic reconnection backoff once for on-demand requests", async () => {
    const { connection, clients } = setup();
    connection.connect(true);
    await vi.advanceTimersByTimeAsync(0);
    clients[0].emit("ready");
    clients[0].emit("close");
    expect(connection.state).toBe("reconnecting");
    connection.retryAutomaticNow();
    const first = connection.waitUntilConnected();
    connection.retryAutomaticNow();
    expect(connection.waitUntilConnected()).toBe(first);
    await vi.advanceTimersByTimeAsync(0);
    expect(clients).toHaveLength(2);
    clients[1].emit("ready");
    await expect(first).resolves.toMatchObject({ client: clients[1] });
    connection.dispose();
  });

  it("does not wake a manual reconnection backoff during automatic requests", async () => {
    const { connection, clients } = setup();
    connection.connect();
    await vi.advanceTimersByTimeAsync(0);
    clients[0].emit("ready");
    clients[0].emit("close");
    expect(connection.state).toBe("reconnecting");
    connection.retryAutomaticNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(clients).toHaveLength(1);
    connection.dispose();
  });

  it("times out configuration resolution and discards its late result", async () => {
    const { connection, config, clients } = setup();
    const gate = Promise.withResolvers<{ host: typeof host }>();
    config.resolve.mockReturnValueOnce(gate.promise);
    connection.connect(true);
    const failed = expect(connection.waitUntilConnected()).rejects.toMatchObject({ kind: "network" });
    await vi.advanceTimersByTimeAsync(20_000);
    await failed;
    expect(connection.state).toBe("reconnection-failed");
    gate.resolve({ host });
    await vi.advanceTimersByTimeAsync(0);
    expect(clients).toEqual([]);
  });

  it("does not retry automatic authentication failures and still allows manual connection", async () => {
    const { connection, clients } = setup();
    connection.connect(true);
    const failed = expect(connection.waitUntilConnected()).rejects.toMatchObject({ kind: "auth" });
    await vi.advanceTimersByTimeAsync(0);
    clients[0].emit("error", { level: "client-authentication" });
    await failed;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(() => connection.connect(true)).toThrow();
    expect(clients).toHaveLength(1);
    connection.connect();
    await vi.advanceTimersByTimeAsync(0);
    clients[1].emit("ready");
    expect(connection.state).toBe("connected");
    connection.dispose();
  });

  it("fences a stale resolver and refuses events after disposal", async () => {
    const { connection, clients } = setup();
    connection.connect();
    connection.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(clients).toEqual([]);
    expect(connection.state).toBe("disconnected");
    expect(() => connection.connect()).toThrow();
  });
  it("aborts pending credentials, fences late events and resets backoff only after stability", async () => {
    const { connection, clients } = setup();
    connection.connect();
    await vi.advanceTimersByTimeAsync(0);
    clients[0].emit("ready");
    const { signal } = connection.connectedClient();
    clients[0].emit("error", { code: "ECONNRESET" });
    expect(signal.aborted).toBe(true);
    expect(connection.state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(10);
    clients[0].emit("close");
    clients[0].emit("error", { level: "client-authentication" });
    clients[1].emit("ready");
    expect(connection.state).toBe("connected");
    await vi.advanceTimersByTimeAsync(60_000);
    clients[1].emit("close");
    await vi.advanceTimersByTimeAsync(10);
    expect(clients).toHaveLength(3);
    clients[2].emit("error", { code: "EHOSTUNREACH" });
    await vi.advanceTimersByTimeAsync(20);
    clients[3].emit("error", { code: "ECONNREFUSED" });
    expect(connection.state).toBe("reconnection-failed");
    await vi.advanceTimersByTimeAsync(99_000);
    expect(clients).toHaveLength(4);
  });
  it("never retries a rejected password, even after a following close", async () => {
    const { connection, clients } = setup();
    connection.connect();
    await vi.advanceTimersByTimeAsync(0);
    clients[0].emit("error", { level: "client-authentication", message: "sensitive" });
    clients[0].emit("close");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(clients).toHaveLength(1);
    expect(connection.state).toBe("auth-failed");
    expect(connection.error).not.toContain("sensitive");
  });
  it.each(["host-key", "cancelled"] as const)("does not retry on %s", async (kind) => {
    const { connection, clients, keys } = setup();
    keys.verify.mockRejectedValueOnce(new SshError(kind, "拒绝"));
    connection.connect();
    await vi.advanceTimersByTimeAsync(0);
    const verify = vi.fn();
    (clients[0].config.hostVerifier as HostVerifier)(Buffer.alloc(5), verify);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(verify).toHaveBeenCalledWith(false);
    expect(clients).toHaveLength(1);
    expect(clients[0].destroy).toHaveBeenCalledOnce();
    expect(connection.state).toBe(kind === "host-key" ? "error" : "disconnected");
  });
  it("aborts an outstanding host key callback and ignores late approval", async () => {
    const { connection, clients, keys } = setup();
    const gate = Promise.withResolvers<void>();
    keys.verify.mockReturnValueOnce(gate.promise);
    connection.connect();
    await vi.advanceTimersByTimeAsync(0);
    const verify = vi.fn();
    (clients[0].config.hostVerifier as HostVerifier)(Buffer.alloc(5), verify);
    connection.dispose();
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(verify).not.toHaveBeenCalled();
    expect(connection.state).toBe("disconnected");
  });
});
