import { afterEach, describe, expect, it, vi } from "vitest";
import { connectDaemonWs, type WsConnectionState } from "./api.js";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;

  constructor(public readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  open() {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }

  receive(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({} as CloseEvent);
  }
}

describe("connectDaemonWs heartbeat & reconnect (#4)", () => {
  afterEach(() => {
    FakeWebSocket.instances = [];
    vi.useRealTimers();
  });

  it("detects heartbeat timeout, retries with backoff, stops after maxAttempts, and recovers via reconnectNow", () => {
    vi.useFakeTimers();
    const states: WsConnectionState[] = [];
    const handle = connectDaemonWs(
      () => {},
      (s) => states.push(s),
      {
        wsUrl: "ws://127.0.0.1:18790/ws",
        heartbeatIntervalMs: 1000,
        heartbeatTimeoutMs: 500,
        maxAttempts: 2,
        retryDelaysMs: [200, 400],
        createWebSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      }
    );

    expect(states.at(-1)?.phase).toBe("connecting");
    const first = FakeWebSocket.instances[0];
    first.open();
    expect(states.at(-1)?.phase).toBe("connected");
    expect(first.sent).toContain(JSON.stringify({ type: "subscribe", channelIds: ["*"] }));

    // Heartbeat with pong keeps connection healthy
    vi.advanceTimersByTime(1000);
    expect(first.sent).toContain(JSON.stringify({ type: "ping" }));
    first.receive({ type: "pong", timestamp: new Date().toISOString() });
    vi.advanceTimersByTime(600);
    expect(states.at(-1)?.phase).toBe("connected");

    // Next heartbeat without pong triggers timeout -> reconnecting attempt 1/2
    vi.advanceTimersByTime(400);
    vi.advanceTimersByTime(500);
    expect(states.at(-1)?.phase).toBe("reconnecting");
    expect(states.at(-1)?.attempt).toBe(1);
    expect(states.at(-1)?.lastError).toContain("心跳响应超时");

    // Attempt 1 fails -> reconnecting attempt 2/2
    vi.advanceTimersByTime(200);
    const second = FakeWebSocket.instances[1];
    second.close();
    expect(states.at(-1)?.phase).toBe("reconnecting");
    expect(states.at(-1)?.attempt).toBe(2);

    // Attempt 2 fails -> disconnected (exceeds maxAttempts)
    vi.advanceTimersByTime(400);
    const third = FakeWebSocket.instances[2];
    third.close();
    expect(states.at(-1)?.phase).toBe("disconnected");
    expect(states.at(-1)?.attempt).toBe(2);

    // No further automatic reconnects while disconnected
    vi.advanceTimersByTime(10_000);
    expect(FakeWebSocket.instances.length).toBe(3);

    // Manual reconnectNow recovers cleanly
    handle.reconnectNow();
    expect(FakeWebSocket.instances.length).toBe(4);
    expect(states.at(-1)?.phase).toBe("reconnecting");
    FakeWebSocket.instances[3].open();
    expect(states.at(-1)?.phase).toBe("connected");
    expect(states.at(-1)?.attempt).toBe(0);

    handle.disconnect();
  });
});
