import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WsServerEnvelope } from "@haoagent/shared";
import { DaemonHttpGuard, classifyHttpRoute } from "./http-guard.js";
import { TurnConcurrencyLimiter, resolveDefaultMaxConcurrentTurns } from "./turn-concurrency.js";
import { WsBroadcastHub, type WsSendableSocket } from "./ws-broadcast.js";

function createFakeReqRes(method = "GET", url = "/api/v1/bots") {
  const req = new EventEmitter() as IncomingMessage;
  req.method = method;
  req.url = url;
  req.headers = {};

  const res = new EventEmitter() as ServerResponse & {
    statusCode: number;
    headers: Record<string, string>;
    body: string;
    writableEnded: boolean;
    destroyed: boolean;
    headersSent: boolean;
  };
  res.statusCode = 200;
  res.headers = {};
  res.body = "";
  res.writableEnded = false;
  res.destroyed = false;
  res.headersSent = false;
  res.setHeader = ((key: string, val: string) => {
    res.headers[key.toLowerCase()] = String(val);
    return res;
  }) as ServerResponse["setHeader"];
  res.writeHead = ((code: number, headers?: Record<string, string>) => {
    res.statusCode = code;
    res.headersSent = true;
    if (headers) {
      for (const [k, v] of Object.entries(headers)) res.headers[k.toLowerCase()] = String(v);
    }
    return res;
  }) as ServerResponse["writeHead"];
  res.end = ((chunk?: unknown) => {
    if (chunk !== undefined) res.body += String(chunk);
    res.writableEnded = true;
    res.emit("close");
    return res;
  }) as ServerResponse["end"];
  return { req, res };
}

class FakeWsSocket implements WsSendableSocket {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  sent: Array<Record<string, unknown>> = [];
  terminated = false;
  failSends = 0;

  send(data: string): void {
    if (this.failSends > 0) {
      this.failSends -= 1;
      throw new Error("synthetic send failure");
    }
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  terminate(): void {
    this.terminated = true;
    this.readyState = 3;
  }
}

let seqCounter = 0;
function makeEnv(
  channelId: string,
  event: WsServerEnvelope["event"],
  seq = ++seqCounter
): WsServerEnvelope {
  return {
    seq,
    timestamp: "2027-01-01T00:00:00.000Z",
    channelId,
    traceId: `tr_${seq}`,
    event,
  };
}

describe("DaemonHttpGuard", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("classifies health/metrics/SSE/long routes correctly", () => {
    expect(classifyHttpRoute("OPTIONS", "/api/v1/bots")).toBe("bypass");
    expect(classifyHttpRoute("GET", "/api/v1/health")).toBe("bypass");
    expect(classifyHttpRoute("GET", "/api/v1/boot/status")).toBe("bypass");
    expect(classifyHttpRoute("GET", "/api/v1/metrics")).toBe("bypass");
    expect(classifyHttpRoute("POST", "/mcp")).toBe("stream");
    expect(classifyHttpRoute("POST", "/api/v1/git-hosts/github/login")).toBe("stream");
    expect(classifyHttpRoute("GET", "/api/v1/channels/c1/file/raw")).toBe("stream");
    expect(classifyHttpRoute("get", "/api/v1/channels/c1/file/download")).toBe("stream");
    expect(classifyHttpRoute("POST", "/api/v1/channels/c1/upload")).toBe("long");
    expect(classifyHttpRoute("POST", "/api/v1/runtimes/pi/install")).toBe("long");
    expect(classifyHttpRoute("POST", "/api/v1/usage/scan")).toBe("long");
    expect(classifyHttpRoute("POST", "/api/v1/ai-accounts/quota/refresh")).toBe("long");
    expect(classifyHttpRoute("GET", "/api/v1/bots")).toBe("normal");
  });

  it("enforces maxActive and maxQueue with 503 overload rejection and Retry-After", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const guard = new DaemonHttpGuard({ maxActive: 1, maxQueue: 1, requestTimeoutMs: 5_000 });
    let releaseFirst!: () => void;

    const r1 = createFakeReqRes();
    const p1 = guard.run(r1.req, r1.res, "/api/v1/bots", () => new Promise<void>((r) => {
      releaseFirst = r;
    }));

    const r2 = createFakeReqRes();
    const p2 = guard.run(r2.req, r2.res, "/api/v1/bots", async () => {
      r2.res.end("ok-2");
    });

    const r3 = createFakeReqRes();
    await guard.run(r3.req, r3.res, "/api/v1/bots", async () => {
      r3.res.end("should-not-run");
    });

    expect(r3.res.statusCode).toBe(503);
    expect(r3.res.headers["retry-after"]).toBe("1");

    // Health probe bypasses overload rejection.
    const rh = createFakeReqRes("GET", "/api/v1/health");
    await guard.run(rh.req, rh.res, "/api/v1/health", async () => {
      rh.res.end("healthy");
    });
    expect(rh.res.body).toBe("healthy");

    releaseFirst();
    await Promise.all([p1, p2]);
    expect(r2.res.body).toBe("ok-2");

    const metrics = guard.getMetrics();
    expect(metrics.rejected).toBe(1);
    expect(metrics.bypassed).toBe(1);
    expect(metrics.peakActive).toBe(1);
    expect(metrics.peakQueue).toBe(1);
    expect(metrics.active).toBe(0);
    expect(metrics.queued).toBe(0);
  });

  it("times out hung normal requests with 504 and releases the active slot", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const guard = new DaemonHttpGuard({ maxActive: 1, maxQueue: 0, requestTimeoutMs: 500 });

    const r1 = createFakeReqRes();
    const p1 = guard.run(r1.req, r1.res, "/api/v1/bots", () => new Promise<void>(() => {}));

    await vi.advanceTimersByTimeAsync(500);
    expect(r1.res.statusCode).toBe(504);
    expect(guard.getMetrics().timedOut).toBe(1);
    expect(guard.getMetrics().active).toBe(0);
    void p1;
  });
});

describe("TurnConcurrencyLimiter", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps default global turn limit >= GROUP_REPLY_CONCURRENCY (6) and bounded", () => {
    const def = resolveDefaultMaxConcurrentTurns();
    expect(def).toBeGreaterThanOrEqual(6);
    expect(def).toBeLessThanOrEqual(12);
  });

  it("caps active turns, queues excess, rejects beyond maxQueued with 429, and transfers slots cleanly", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const limiter = new TurnConcurrencyLimiter({ maxConcurrent: 2, maxQueued: 1, queueTimeoutMs: 5_000 });

    const rel1 = await limiter.acquire();
    const rel2 = await limiter.acquire();

    const p3 = limiter.acquire();
    await expect(limiter.acquire()).rejects.toMatchObject({ statusCode: 429, code: "collab.turnConcurrencyLimit" });

    // Releasing slot 1 immediately grants p3 without oversubscribing.
    rel1();
    const rel3 = await p3;
    expect(limiter.getMetrics().active).toBe(2);
    expect(limiter.getMetrics().peakActive).toBe(2);
    expect(limiter.getMetrics().peakQueued).toBe(1);
    expect(limiter.getMetrics().rejected).toBe(1);

    rel2();
    rel3();
    rel3(); // idempotent
    expect(limiter.getMetrics().active).toBe(0);
  });

  it("supports aborting a queued turn and enforcing queueTimeoutMs", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const limiter = new TurnConcurrencyLimiter({ maxConcurrent: 1, maxQueued: 2, queueTimeoutMs: 200 });

    const rel1 = await limiter.acquire();
    const ac = new AbortController();
    const queuedAbort = limiter.acquire(ac.signal);
    const queuedTimeout = limiter.acquire();

    ac.abort(new Error("cancelled"));
    await expect(queuedAbort).rejects.toThrow("cancelled");

    const timeoutCheck = queuedTimeout.then(
      () => null,
      (err: unknown) => err
    );
    await vi.advanceTimersByTimeAsync(200);
    await expect(timeoutCheck).resolves.toMatchObject({ statusCode: 429, code: "collab.turnQueueTimeout" });

    rel1();
    expect(limiter.getMetrics().cancelledWhileQueued).toBe(1);
    expect(limiter.getMetrics().timedOut).toBe(1);
    expect(limiter.getMetrics().active).toBe(0);
  });
});

describe("WsBroadcastHub hard caps, global coalescing, and slow socket isolation", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    seqCounter = 0;
  });

  it("caps pendingChunks under synthetic 100k distinct messageId burst and emits resync_required", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const hub = new WsBroadcastHub<FakeWsSocket>({
      coalesceMs: 40_000,
      maxPendingChunks: 500,
      maxPendingChunkBytes: 4 * 1024 * 1024,
    });
    const ws = new FakeWsSocket();
    hub.register(ws);
    hub.subscribe(ws, ["ch_1"]);

    for (let i = 0; i < 10_000; i += 1) {
      hub.publish(
        makeEnv("ch_1", {
          type: "message.delta",
          messageId: `m_${i}`,
          botId: "b1",
          delta: "chunk",
        })
      );
    }

    const beforeFlush = hub.getMetrics();
    expect(beforeFlush.pendingChunks).toBeLessThanOrEqual(500);
    expect(beforeFlush.droppedOnCapTotal).toBe(9_500);

    hub.flush();
    expect(ws.sent.some((m) => m.type === "resync_required" && m.channelId === "ch_1")).toBe(true);
    expect(hub.getMetrics().pendingChunks).toBe(0);
    expect(hub.getMetrics().pendingChunkBytes).toBe(0);
    hub.close();
  });

  it("coalesces rapid bot.status and session.busy global metadata events", () => {
    vi.useFakeTimers();
    const hub = new WsBroadcastHub<FakeWsSocket>({ coalesceMs: 40 });
    const ws = new FakeWsSocket();
    hub.register(ws);
    hub.subscribe(ws, ["ch_other"], ["bot.status", "session.busy"]);

    hub.publish(makeEnv("ch_1", { type: "bot.status", botId: "b1", status: "busy" }));
    hub.publish(makeEnv("ch_1", { type: "bot.status", botId: "b1", status: "idle" }));
    hub.publish(makeEnv("ch_1", { type: "session.busy", busy: true }));
    hub.publish(makeEnv("ch_1", { type: "session.busy", busy: false }));
    expect(ws.sent).toHaveLength(0);

    vi.advanceTimersByTime(40);
    expect(ws.sent).toHaveLength(2);
    expect(ws.sent.map((m) => m.event)).toEqual([
      { type: "session.busy", busy: false },
      { type: "bot.status", botId: "b1", status: "idle" },
    ]);
    expect(hub.getMetrics().coalescedGlobalEventsTotal).toBe(2);
    hub.close();
  });

  it("terminates sustained high-watermark slow sockets after maxSustainedDrops", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const hub = new WsBroadcastHub<FakeWsSocket>({
      coalesceMs: 0,
      maxBufferedBytes: 2048,
      maxSustainedDrops: 3,
      maxSustainedBackpressureMs: 0,
    });
    const slow = new FakeWsSocket();
    slow.bufferedAmount = 4096;
    hub.register(slow);
    hub.subscribe(slow, ["ch_1"]);

    hub.publish(makeEnv("ch_1", { type: "message.delta", messageId: "m1", botId: "b1", delta: "1" }));
    hub.publish(makeEnv("ch_1", { type: "message.delta", messageId: "m1", botId: "b1", delta: "2" }));
    expect(slow.terminated).toBe(false);

    hub.publish(makeEnv("ch_1", { type: "message.delta", messageId: "m1", botId: "b1", delta: "3" }));
    expect(slow.terminated).toBe(true);
    expect(hub.clientCount).toBe(0);
    expect(hub.getMetrics().slowSocketsTerminatedTotal).toBe(1);
    hub.close();
  });

  it("retains resync notifications when a socket send fails", () => {
    const hub = new WsBroadcastHub<FakeWsSocket>({ coalesceMs: 40_000, maxPendingChunks: 1 });
    const ws = new FakeWsSocket();
    hub.register(ws);
    hub.subscribe(ws, ["ch_1"]);

    hub.publish(makeEnv("ch_1", { type: "message.delta", messageId: "m1", botId: "b1", delta: "a" }));
    hub.publish(makeEnv("ch_1", { type: "message.delta", messageId: "m2", botId: "b1", delta: "b" }));
    ws.failSends = 2;
    hub.flush();

    expect(hub.getSubscription(ws)?.droppedChannels.has("ch_1")).toBe(true);
    hub.flush();
    expect(ws.sent.some((m) => m.type === "resync_required" && m.channelId === "ch_1")).toBe(true);
    expect(hub.getSubscription(ws)?.droppedChannels.size).toBe(0);
    hub.close();
  });
});
