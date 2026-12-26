import { describe, expect, it } from "vitest";
import { DaemonEventBus } from "./event-bus.js";
import { BrowserControlStore } from "./browser-control-store.js";

describe("BrowserControlStore", () => {
  it("syncs tabs, dispatches ops, and completes them via result callback", async () => {
    const bus = new DaemonEventBus();
    const store = new BrowserControlStore(bus);
    let dispatchedOpId = "";
    bus.subscribe((env) => {
      if (env.event.type === "browser.op_requested") {
        dispatchedOpId = env.event.op.opId;
        setTimeout(() => {
          store.completeOperation(dispatchedOpId, { ok: true, data: { title: "Example" } });
        }, 5);
      }
    });

    store.syncTabs("ch1", [
      {
        tabId: "t1",
        channelId: "ch1",
        url: "https://example.com",
        title: "Example",
        profileId: "default",
        profilePartition: "persist:haoagent-browser-default",
      },
    ]);

    const res = await store.dispatchOperation({
      channelId: "ch1",
      botId: "b1",
      tabId: "t1",
      payload: { action: "snapshot" },
    });
    expect(dispatchedOpId).toMatch(/^bop_/);
    expect(res.ok).toBe(true);
    expect(res.data).toEqual({ title: "Example" });
  });

  it("blocks mutations during human takeover and rejects cross-channel access", async () => {
    const bus = new DaemonEventBus();
    const store = new BrowserControlStore(bus);
    store.syncTabs("ch1", [
      {
        tabId: "t1",
        channelId: "ch1",
        url: "https://example.com",
        title: "Example",
        profileId: "default",
        profilePartition: "persist:haoagent-browser-default",
      },
    ]);

    const cross = await store.dispatchOperation({
      channelId: "ch2",
      botId: "b1",
      tabId: "t1",
      payload: { action: "click", target: "@e1" },
    });
    expect(cross.ok).toBe(false);
    expect(cross.code).toBe("cross_scope");

    store.setControlOwner("t1", "human_takeover", "user");
    const blocked = await store.dispatchOperation({
      channelId: "ch1",
      botId: "b1",
      tabId: "t1",
      payload: { action: "click", target: "@e1" },
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe("human_takeover");

    const blockedSnap = await store.dispatchOperation({
      channelId: "ch1",
      botId: "b1",
      tabId: "t1",
      payload: { action: "snapshot" },
    });
    expect(blockedSnap.ok).toBe(false);
    expect(blockedSnap.code).toBe("human_takeover");

    // Also blocks mutations and snapshots when tabId is omitted and defaults to the channel's taken-over tab
    const blockedImplicit = await store.dispatchOperation({
      channelId: "ch1",
      botId: "b1",
      payload: { action: "type", target: "@e1", text: "abc" },
    });
    expect(blockedImplicit.ok).toBe(false);
    expect(blockedImplicit.code).toBe("human_takeover");

    const blockedImplicitSnap = await store.dispatchOperation({
      channelId: "ch1",
      botId: "b1",
      payload: { action: "snapshot" },
    });
    expect(blockedImplicitSnap.ok).toBe(false);
    expect(blockedImplicitSnap.code).toBe("human_takeover");
  });

  it("aborts queued operations on takeover without replaying them after release, then allows fresh ops", async () => {
    const bus = new DaemonEventBus();
    const store = new BrowserControlStore(bus);
    const dispatched: Array<{ opId: string; action: string }> = [];
    bus.subscribe((env) => {
      if (env.event.type === "browser.op_requested") {
        dispatched.push({ opId: env.event.op.opId, action: env.event.op.payload.action });
      }
    });

    store.syncTabs("ch1", [
      {
        tabId: "t1",
        channelId: "ch1",
        url: "https://example.com",
        title: "Example",
        profileId: "default",
        profilePartition: "persist:haoagent-browser-default",
      },
    ]);

    const queuedExplicit = store.dispatchOperation(
      { channelId: "ch1", botId: "b1", tabId: "t1", payload: { action: "click", target: "@e1" } },
      5000
    );
    const queuedImplicit = store.dispatchOperation(
      { channelId: "ch1", botId: "b1", payload: { action: "snapshot" } },
      5000
    );
    expect(dispatched).toHaveLength(2);
    const oldIds = dispatched.map((d) => d.opId);

    store.setControlOwner("t1", "human_takeover", "user");
    const [resExplicit, resImplicit] = await Promise.all([queuedExplicit, queuedImplicit]);
    expect(resExplicit.ok).toBe(false);
    expect(resExplicit.code).toBe("human_takeover");
    expect(resImplicit.ok).toBe(false);
    expect(resImplicit.code).toBe("human_takeover");

    // Release takeover: old ops must not replay or be accepted
    store.setControlOwner("t1", "agent", "user");
    expect(dispatched).toHaveLength(2);
    for (const oldId of oldIds) {
      expect(store.completeOperation(oldId, { ok: true })).toBe(false);
    }

    // Fresh snapshot and click work normally after release
    const snapPromise = store.dispatchOperation(
      { channelId: "ch1", botId: "b1", tabId: "t1", payload: { action: "snapshot" } },
      5000
    );
    expect(dispatched).toHaveLength(3);
    expect(store.completeOperation(dispatched[2].opId, { ok: true, data: { snapshot: "ok" } })).toBe(true);
    const snapRes = await snapPromise;
    expect(snapRes.ok).toBe(true);
    expect(snapRes.data).toEqual({ snapshot: "ok" });

    const clickPromise = store.dispatchOperation(
      { channelId: "ch1", botId: "b1", tabId: "t1", payload: { action: "click", target: "@e1" } },
      5000
    );
    expect(dispatched).toHaveLength(4);
    expect(store.completeOperation(dispatched[3].opId, { ok: true, data: { clicked: "@e1" } })).toBe(true);
    const clickRes = await clickPromise;
    expect(clickRes.ok).toBe(true);
  });

  it("aborts queued ops when syncTabs enters human_takeover and leaves other tabs unaffected", async () => {
    const bus = new DaemonEventBus();
    const store = new BrowserControlStore(bus);
    const dispatched: Array<{ opId: string; tabId?: string; action: string }> = [];
    bus.subscribe((env) => {
      if (env.event.type === "browser.op_requested") {
        dispatched.push({
          opId: env.event.op.opId,
          tabId: env.event.op.tabId,
          action: env.event.op.payload.action,
        });
      }
    });

    store.syncTabs("ch1", [
      {
        tabId: "t1",
        channelId: "ch1",
        url: "https://sensitive.example",
        title: "Sensitive",
        profileId: "default",
        profilePartition: "persist:haoagent-browser-default",
      },
      {
        tabId: "t2",
        channelId: "ch1",
        url: "https://public.example",
        title: "Public",
        profileId: "default",
        profilePartition: "persist:haoagent-browser-default",
      },
    ]);

    const pendingShot = store.dispatchOperation(
      { channelId: "ch1", botId: "b1", tabId: "t1", payload: { action: "screenshot" } },
      5000
    );
    const pendingImplicit = store.dispatchOperation(
      { channelId: "ch1", botId: "b1", payload: { action: "snapshot" } },
      5000
    );
    const pendingOtherTab = store.dispatchOperation(
      { channelId: "ch1", botId: "b1", tabId: "t2", payload: { action: "click", target: "@e1" } },
      5000
    );

    store.syncTabs("ch1", [
      {
        tabId: "t1",
        channelId: "ch1",
        url: "https://sensitive.example",
        title: "Sensitive",
        profileId: "default",
        profilePartition: "persist:haoagent-browser-default",
        controlOwner: "human_takeover",
      },
      {
        tabId: "t2",
        channelId: "ch1",
        url: "https://public.example",
        title: "Public",
        profileId: "default",
        profilePartition: "persist:haoagent-browser-default",
        controlOwner: "agent",
      },
    ]);

    expect(await pendingShot).toMatchObject({ ok: false, code: "human_takeover" });
    expect(await pendingImplicit).toMatchObject({ ok: false, code: "human_takeover" });

    // Non-taken-over tab t2 continues executing normally
    const t2Op = dispatched.find((d) => d.tabId === "t2")!;
    expect(store.completeOperation(t2Op.opId, { ok: true, data: { clicked: "@e1" } })).toBe(true);
    expect(await pendingOtherTab).toMatchObject({ ok: true, data: { clicked: "@e1" } });

    // Screenshot on t1 is also blocked while taken over; open_tab remains allowed
    const blockedShot = await store.dispatchOperation({
      channelId: "ch1",
      botId: "b1",
      tabId: "t1",
      payload: { action: "screenshot" },
    });
    expect(blockedShot).toMatchObject({ ok: false, code: "human_takeover" });

    const openTabPromise = store.dispatchOperation(
      { channelId: "ch1", botId: "b1", payload: { action: "open_tab", url: "https://new.example" } },
      5000
    );
    const openOp = dispatched.find((d) => d.action === "open_tab")!;
    expect(store.completeOperation(openOp.opId, { ok: true, data: { tabId: "t3" } })).toBe(true);
    expect(await openTabPromise).toMatchObject({ ok: true, data: { tabId: "t3" } });
  });

  it("aborts pending operations immediately when a tab is closed", async () => {
    const bus = new DaemonEventBus();
    const store = new BrowserControlStore(bus);
    store.syncTabs("ch1", [
      {
        tabId: "t1",
        channelId: "ch1",
        url: "https://example.com",
        title: "Example",
        profileId: "default",
        profilePartition: "persist:haoagent-browser-default",
      },
    ]);

    const promise = store.dispatchOperation(
      {
        channelId: "ch1",
        botId: "b1",
        tabId: "t1",
        payload: { action: "snapshot" },
      },
      5000
    );
    store.syncTabs("ch1", []);
    const res = await promise;
    expect(res.ok).toBe(false);
    expect(res.code).toBe("tab_aborted");
  });
});
