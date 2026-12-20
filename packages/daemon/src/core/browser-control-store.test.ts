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

    // Also blocks mutations when tabId is omitted and defaults to the channel's taken-over tab
    const blockedImplicit = await store.dispatchOperation({
      channelId: "ch1",
      botId: "b1",
      payload: { action: "type", target: "@e1", text: "abc" },
    });
    expect(blockedImplicit.ok).toBe(false);
    expect(blockedImplicit.code).toBe("human_takeover");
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
