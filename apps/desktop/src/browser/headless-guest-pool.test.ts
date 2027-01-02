import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const createdWindows: FakeBrowserWindow[] = [];
let nextWcId = 1;
let executeOpImpl: (
  wc: { id: number },
  op: Record<string, unknown>
) => Promise<{ ok: boolean; data?: unknown }> = async () => ({ ok: true });

class FakeBrowserWindow {
  readonly webContents = {
    id: nextWcId++,
    setWindowOpenHandler: vi.fn(),
  };
  private destroyed = false;
  private listeners = new Map<string, Array<() => void>>();

  constructor(public readonly options: unknown) {
    createdWindows.push(this);
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  once(event: string, cb: () => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(cb);
    this.listeners.set(event, list);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    const list = this.listeners.get("closed") ?? [];
    this.listeners.delete("closed");
    for (const cb of list) cb();
  }
}

vi.mock("electron", () => ({
  BrowserWindow: FakeBrowserWindow,
  session: {
    fromPartition: vi.fn(() => ({
      setPermissionRequestHandler: vi.fn(),
    })),
  },
}));

vi.mock("./action-executor.js", () => ({
  executeBrowserAgentOp: (wc: { id: number }, op: Record<string, unknown>) => executeOpImpl(wc, op),
}));

vi.mock("./cdp-session.js", () => ({
  disposeCdpSession: vi.fn(),
}));

const releaseGuestDownloadStateMock = vi.fn();

vi.mock("./download-manager.js", () => ({
  attachDownloadManager: vi.fn(),
  markGuestAgentActive: vi.fn(),
  registerGuestChannelForDownloads: vi.fn(),
  releaseGuestDownloadState: releaseGuestDownloadStateMock,
}));

vi.mock("./proxy-manager.js", () => ({
  applyProxyToSession: vi.fn(async () => proxyGate?.()),
}));

let proxyGate: (() => Promise<void>) | null = null;

vi.mock("./security-guard.js", () => ({
  attachSecurityGuard: vi.fn(),
}));

const poolMod = await import("./headless-guest-pool.js");

describe("HeadlessGuestPool limits, LRU eviction, queueing, and TTL", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    createdWindows.length = 0;
    nextWcId = 1;
    proxyGate = null;
    releaseGuestDownloadStateMock.mockClear();
    executeOpImpl = async () => ({ ok: true });
    poolMod.configureHeadlessGuestPool({
      maxGuests: poolMod.DEFAULT_MAX_HEADLESS_GUESTS,
      idleTtlMs: poolMod.DEFAULT_HEADLESS_IDLE_TTL_MS,
    });
  });

  afterEach(() => {
    poolMod.disposeAllHeadlessGuests();
    vi.useRealTimers();
  });

  it("defaults to max 6 guests and 90s idle TTL", () => {
    expect(poolMod.DEFAULT_MAX_HEADLESS_GUESTS).toBe(6);
    expect(poolMod.DEFAULT_HEADLESS_IDLE_TTL_MS).toBe(90_000);
    expect(poolMod.getHeadlessGuestPoolStats()).toMatchObject({
      maxGuests: 6,
      idleTtlMs: 90_000,
    });
  });

  it("evicts the least-recently-used idle guest when exceeding the cap", async () => {
    poolMod.configureHeadlessGuestPool({ maxGuests: 2, idleTtlMs: 90_000 });

    const w1 = await poolMod.getOrCreateHeadlessGuest("ch_1", "persist:a", "s1");
    vi.advanceTimersByTime(100);
    const w2 = await poolMod.getOrCreateHeadlessGuest("ch_2", "persist:a", "s2");
    vi.advanceTimersByTime(100);

    // Touch w1 so w2 becomes the LRU guest.
    const w1Again = await poolMod.getOrCreateHeadlessGuest("ch_1", "persist:a", "s1");
    expect(w1Again).toBe(w1);

    vi.advanceTimersByTime(100);
    const w3 = await poolMod.getOrCreateHeadlessGuest("ch_3", "persist:a", "s3");

    expect(w2.isDestroyed()).toBe(true);
    expect(w1.isDestroyed()).toBe(false);
    expect(w3.isDestroyed()).toBe(false);
    expect(poolMod.getHeadlessGuestPoolStats().total).toBe(2);
  });

  it("queues new guest creation when all slots are busy and proceeds once an op finishes", async () => {
    poolMod.configureHeadlessGuestPool({ maxGuests: 2, idleTtlMs: 90_000 });
    const resolvers: Array<() => void> = [];
    executeOpImpl = async () =>
      new Promise((resolve) => {
        resolvers.push(() => resolve({ ok: true }));
      });

    const op1 = poolMod.executeHeadlessBrowserOp({
      channelId: "ch_1",
      partition: "persist:a",
      op: { action: "snapshot" } as never,
    });
    const op2 = poolMod.executeHeadlessBrowserOp({
      channelId: "ch_2",
      partition: "persist:a",
      op: { action: "snapshot" } as never,
    });
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));

    let op3Resolved = false;
    const op3 = poolMod
      .executeHeadlessBrowserOp({
        channelId: "ch_3",
        partition: "persist:a",
        op: { action: "snapshot" } as never,
      })
      .then((res) => {
        op3Resolved = true;
        return res;
      });

    await Promise.resolve();
    expect(poolMod.getHeadlessGuestPoolStats()).toMatchObject({
      total: 2,
      active: 2,
      waiting: 1,
    });
    expect(op3Resolved).toBe(false);

    // Finish op1 -> frees a slot -> op3 evicts idle ch_1 and runs.
    resolvers[0]();
    await op1;
    await vi.waitFor(() => expect(resolvers).toHaveLength(3));
    expect(createdWindows[0].isDestroyed()).toBe(true);
    expect(createdWindows[1].isDestroyed()).toBe(false);

    resolvers[1]();
    resolvers[2]();
    await Promise.all([op2, op3]);
    expect(op3Resolved).toBe(true);
    expect(poolMod.getHeadlessGuestPoolStats().total).toBe(2);
    expect(poolMod.getHeadlessGuestPoolStats().active).toBe(0);
  });

  it("evicts idle guests after 90 seconds", async () => {
    const win = await poolMod.getOrCreateHeadlessGuest("ch_ttl", "persist:a", "s1");
    vi.advanceTimersByTime(89_999);
    expect(win.isDestroyed()).toBe(false);

    vi.advanceTimersByTime(1);
    expect(win.isDestroyed()).toBe(true);
    expect(poolMod.getHeadlessGuestPoolStats().total).toBe(0);
  });

  it("uses strict LRU order when multiple idle guests share the same timestamp", async () => {
    poolMod.configureHeadlessGuestPool({ maxGuests: 2, idleTtlMs: 90_000 });
    const w1 = await poolMod.getOrCreateHeadlessGuest("ch_same_1", "persist:a", "s1");
    const w2 = await poolMod.getOrCreateHeadlessGuest("ch_same_2", "persist:a", "s2");
    // Touch w1 without advancing fake clock.
    await poolMod.getOrCreateHeadlessGuest("ch_same_1", "persist:a", "s1");

    const w3 = await poolMod.getOrCreateHeadlessGuest("ch_same_3", "persist:a", "s3");
    expect(w2.isDestroyed()).toBe(true);
    expect(w1.isDestroyed()).toBe(false);
    expect(w3.isDestroyed()).toBe(false);
  });

  it("destroys a window if disposed while its creation is still in flight", async () => {
    let releaseProxy!: () => void;
    proxyGate = () =>
      new Promise<void>((resolve) => {
        releaseProxy = resolve;
      });

    const creating = poolMod.getOrCreateHeadlessGuest("ch_inflight", "persist:a", "s1");
    await vi.waitFor(() => expect(typeof releaseProxy).toBe("function"));

    poolMod.disposeHeadlessGuest("ch_inflight", "persist:a", "s1");
    releaseProxy();

    await expect(creating).rejects.toThrow(/disposed during creation/i);
    expect(createdWindows).toHaveLength(1);
    expect(createdWindows[0].isDestroyed()).toBe(true);
    expect(poolMod.getHeadlessGuestPoolStats().total).toBe(0);
  });

  it("wakes queued waiters when maxGuests is increased", async () => {
    poolMod.configureHeadlessGuestPool({ maxGuests: 1, idleTtlMs: 90_000 });
    const resolvers: Array<() => void> = [];
    executeOpImpl = async () =>
      new Promise((resolve) => {
        resolvers.push(() => resolve({ ok: true }));
      });

    const op1 = poolMod.executeHeadlessBrowserOp({
      channelId: "ch_w1",
      partition: "persist:a",
      op: { action: "snapshot" } as never,
    });
    await vi.waitFor(() => expect(resolvers).toHaveLength(1));

    const op2 = poolMod.executeHeadlessBrowserOp({
      channelId: "ch_w2",
      partition: "persist:a",
      op: { action: "snapshot" } as never,
    });
    await Promise.resolve();
    expect(poolMod.getHeadlessGuestPoolStats().waiting).toBe(1);

    poolMod.configureHeadlessGuestPool({ maxGuests: 2 });
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));

    resolvers[0]();
    resolvers[1]();
    await Promise.all([op1, op2]);
    expect(poolMod.getHeadlessGuestPoolStats().waiting).toBe(0);
  });

  it("releases guest download tracking state when headless guests are disposed or closed", async () => {
    const win = await poolMod.getOrCreateHeadlessGuest("ch_dl_cleanup", "persist:a", "s1");
    const wcId = win.webContents.id;

    poolMod.disposeHeadlessGuest("ch_dl_cleanup", "persist:a", "s1");
    expect(releaseGuestDownloadStateMock).toHaveBeenCalledWith(wcId);
  });
});
