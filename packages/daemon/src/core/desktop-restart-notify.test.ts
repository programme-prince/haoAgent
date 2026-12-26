import { describe, expect, it, vi } from "vitest";
import { openDaemonDatabase } from "../db/schema.js";
import type { ImGatewayAdapter } from "../gateways/types.js";
import { DesktopControlService } from "./desktop-control.js";
import {
  DesktopRestartMarkerStore,
  deliverPendingRestartNotifications,
  formatRestartCompletedMessage,
} from "./desktop-restart-notify.js";

function createMockAdapter(
  accountId: string,
  sendMessageImpl?: ImGatewayAdapter["sendMessage"]
): ImGatewayAdapter & { sendMessage: ReturnType<typeof vi.fn<ImGatewayAdapter["sendMessage"]>> } {
  const sendMessage = vi.fn<ImGatewayAdapter["sendMessage"]>(
    sendMessageImpl ?? (async () => ({ messageId: `om_${accountId}` }))
  );
  return {
    platform: "feishu",
    accountId,
    mode: "bidirectional",
    start: async () => {},
    stop: async () => {},
    isRunning: () => true,
    getLastError: () => undefined,
    sendMessage,
    editMessage: async () => {},
    sendApprovalCard: async () => {},
  };
}

describe("DesktopRestartMarkerStore & DesktopControlService handshake", () => {
  it("persists marker only on markRestartExecuting, stays idempotent, and clears on cancel", async () => {
    const db = openDaemonDatabase(":memory:");
    try {
      let nowMs = 1_700_000_000_000;
      const store = new DesktopRestartMarkerStore(db, () => nowMs);
      const sent: Array<{ requestId: string; options?: { delayMs?: number; force?: boolean } }> = [];
      let activeWork = true;

      const service = new DesktopControlService({
        isConnected: () => true,
        hasActiveWork: () => activeWork,
        markerStore: store,
        now: () => nowMs,
        send: (msg) => {
          sent.push({ requestId: msg.requestId, options: msg.options });
          queueMicrotask(() => {
            service.receiveResponse({
              type: "desktop_control_response",
              requestId: msg.requestId,
              ok: true,
              action: "restart",
              alreadyScheduled: false,
              scheduledDelayMs: msg.options?.delayMs ?? 5000,
              forced: msg.options?.force === true,
            });
          });
        },
      });

      // Tool deferred restart must NOT persist a marker while waiting for idle
      await service.request("restart", {
        source: "tool",
        origin: { source: "tool", channelId: "ch_tool", requestedBy: "bot_1", locale: "zh-CN" },
      });
      expect(store.listAll()).toHaveLength(0);
      expect(service.markRestartExecuting("exec_premature")).toEqual({ ok: false });

      // Force Feishu gateway restart preempts and schedules; still no marker until executing IPC
      await service.request("restart", {
        source: "gateway",
        force: true,
        delayMs: 1000,
        origin: {
          source: "gateway",
          platform: "feishu",
          accountId: "acc_a",
          externalId: "oc_chat_1",
          channelId: "ch_mapped",
          command: "/restart force",
          locale: "en-US",
        },
      });
      expect(store.listAll()).toHaveLength(0);

      // Simulate slow terminal shutdown past PENDING_RESTART_GRACE_MS (5000ms)
      nowMs += 12_000;
      const firstExec = service.markRestartExecuting("exec_1");
      expect(firstExec.ok).toBe(true);
      expect(firstExec.markerId).toBeTruthy();

      // Duplicate executing notification with same requestId is idempotent
      const dupExec = service.markRestartExecuting("exec_1");
      expect(dupExec).toEqual(firstExec);

      const markers = store.listAll();
      expect(markers).toHaveLength(1);
      expect(markers[0]).toMatchObject({
        id: firstExec.markerId,
        ipcRequestId: "exec_1",
        source: "gateway",
        platform: "feishu",
        accountId: "acc_a",
        externalId: "oc_chat_1",
        channelId: "ch_mapped",
        command: "/restart force",
        force: true,
        locale: "en-US",
      });

      // Cancelling deletes the marker cleanly
      expect(service.cancelRestartExecuting({ requestId: "exec_1", markerId: firstExec.markerId })).toBe(true);
      expect(store.listAll()).toHaveLength(0);
      activeWork = false;
    } finally {
      db.close();
    }
  });

  it("does not record marker origin when desktop refuses restart as busy", async () => {
    const db = openDaemonDatabase(":memory:");
    try {
      const store = new DesktopRestartMarkerStore(db);
      const service = new DesktopControlService({
        isConnected: () => true,
        markerStore: store,
        send: (msg) => {
          queueMicrotask(() => {
            service.receiveResponse({
              type: "desktop_control_response",
              requestId: msg.requestId,
              ok: false,
              action: "restart",
              busy: true,
              errorCode: "desktop_busy",
              activeWork: true,
            });
          });
        },
      });

      const res = await service.request("restart", {
        source: "gateway",
        origin: {
          source: "gateway",
          platform: "feishu",
          accountId: "acc_a",
          externalId: "oc_chat_1",
        },
      });
      expect(res.ok).toBe(false);
      expect(service.markRestartExecuting("exec_busy")).toEqual({ ok: false });
      expect(store.listAll()).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("commits restartOrigin synchronously in receiveResponse and blocks stale re-population after marker persistence", async () => {
    const db = openDaemonDatabase(":memory:");
    try {
      const store = new DesktopRestartMarkerStore(db);
      let firstReqId = "";
      let secondReqId = "";
      const service = new DesktopControlService({
        isConnected: () => true,
        markerStore: store,
        send: (msg) => {
          if (!firstReqId) firstReqId = msg.requestId;
          else secondReqId = msg.requestId;
        },
      });

      const req1 = service.request("restart", {
        source: "gateway",
        delayMs: 0,
        origin: {
          source: "gateway",
          platform: "feishu",
          accountId: "acc_sync",
          externalId: "oc_sync",
          command: "/restart",
          locale: "zh-CN",
        },
      });

      // Simulate desktop_control_response and desktop_restart_executing arriving in the same IPC batch (no microtask yield).
      service.receiveResponse({
        type: "desktop_control_response",
        requestId: firstReqId,
        ok: true,
        action: "restart",
        alreadyScheduled: false,
        scheduledDelayMs: 0,
      });
      const execOutcome = service.markRestartExecuting("exec_same_tick");
      expect(execOutcome.ok).toBe(true);
      await req1;

      // A follow-up alreadyScheduled response must not re-populate restartOrigin after marker persistence.
      const req2 = service.request("restart", {
        source: "api",
        force: true,
        origin: { source: "api", channelId: "ch_late", command: "api:restart" },
      });
      service.receiveResponse({
        type: "desktop_control_response",
        requestId: secondReqId,
        ok: true,
        action: "restart",
        alreadyScheduled: true,
        scheduledDelayMs: 0,
        forced: true,
      });
      await req2;
      expect(service.markRestartExecuting("exec_after_already_scheduled")).toEqual({ ok: false });
      expect(store.listAll()).toHaveLength(1);
      expect(store.listAll()[0]?.externalId).toBe("oc_sync");
    } finally {
      db.close();
    }
  });
});

describe("deliverPendingRestartNotifications", () => {
  it("delivers Feishu gateway restart completion once to the exact same app/chat and respects locale", async () => {
    const db = openDaemonDatabase(":memory:");
    try {
      const nowMs = 1_700_000_012_000;
      const store = new DesktopRestartMarkerStore(db, () => nowMs - 8_000);
      store.recordExecuting(
        {
          source: "gateway",
          platform: "feishu",
          accountId: "acc_b",
          externalId: "oc_b",
          command: "/restart",
          requestedAt: new Date(nowMs - 13_000).toISOString(),
          locale: "zh-CN",
        },
        { ipcRequestId: "exec_zh" }
      );

      const adapterA = createMockAdapter("acc_a");
      const adapterB = createMockAdapter("acc_b");
      const sendToChannel = vi.fn(async () => 0);
      const postChannelNotice = vi.fn();

      const summary = await deliverPendingRestartNotifications({
        markerStore: store,
        getDefaultLocale: () => "en-US",
        imGatewayManager: {
          getMapping: (platform, externalId, accountId) =>
            platform === "feishu" && externalId === "oc_b" && accountId === "acc_b" ? { id: "map_b" } : null,
          getAdapter: (platform, accountId) => {
            if (platform !== "feishu") return undefined;
            if (accountId === "acc_a") return adapterA;
            if (accountId === "acc_b") return adapterB;
            return undefined;
          },
          listAdapters: () => [adapterA, adapterB],
          sendToChannel,
        },
        hasChannel: () => false,
        postChannelNotice,
        now: () => nowMs,
        log: () => {},
        warn: () => {},
      });

      expect(summary).toEqual({
        claimed: 1,
        delivered: 1,
        discardedStale: 0,
        skippedNoTarget: 0,
        failed: 0,
      });
      expect(adapterA.sendMessage).not.toHaveBeenCalled();
      expect(adapterB.sendMessage).toHaveBeenCalledTimes(1);
      expect(adapterB.sendMessage.mock.calls[0]?.[0]).toBe("oc_b");
      expect(adapterB.sendMessage.mock.calls[0]?.[1]).toContain("\u5df2\u91cd\u542f\u5b8c\u6210");
      expect(adapterB.sendMessage.mock.calls[0]?.[1]).toContain("8");
      expect(postChannelNotice).not.toHaveBeenCalled();
      expect(sendToChannel).not.toHaveBeenCalled();

      // Second invocation must not resend (one-shot delivery)
      const second = await deliverPendingRestartNotifications({
        markerStore: store,
        getDefaultLocale: () => "en-US",
        imGatewayManager: {
          getMapping: () => ({ id: "map_b" }),
          getAdapter: () => adapterB,
          listAdapters: () => [adapterB],
          sendToChannel,
        },
        hasChannel: () => false,
        postChannelNotice,
        now: () => nowMs,
        log: () => {},
        warn: () => {},
      });
      expect(second.claimed).toBe(0);
      expect(adapterB.sendMessage).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  });

  it("discards stale markers and isolates Feishu send failures without throwing or re-inserting", async () => {
    const db = openDaemonDatabase(":memory:");
    try {
      const nowMs = 1_700_001_000_000;
      const store = new DesktopRestartMarkerStore(db);
      store.recordExecuting(
        {
          source: "gateway",
          platform: "feishu",
          accountId: "acc_1",
          externalId: "oc_stale",
          requestedAt: new Date(nowMs - 20 * 60_000).toISOString(),
          locale: "en-US",
        },
        { ipcRequestId: "exec_stale", executingAt: new Date(nowMs - 15 * 60_000).toISOString() }
      );
      store.recordExecuting(
        {
          source: "gateway",
          platform: "feishu",
          accountId: "acc_1",
          externalId: "oc_fail",
          requestedAt: new Date(nowMs - 6_000).toISOString(),
          locale: "en-US",
        },
        { ipcRequestId: "exec_fail", executingAt: new Date(nowMs - 5_000).toISOString() }
      );

      const failingAdapter = createMockAdapter("acc_1", async () => {
        throw new Error("feishu network down");
      });
      const warn = vi.fn();

      const summary = await deliverPendingRestartNotifications({
        markerStore: store,
        getDefaultLocale: () => "en-US",
        imGatewayManager: {
          getMapping: () => ({ id: "map_1" }),
          getAdapter: () => failingAdapter,
          listAdapters: () => [failingAdapter],
          sendToChannel: async () => 0,
        },
        hasChannel: () => false,
        postChannelNotice: () => {},
        now: () => nowMs,
        warn,
        log: () => {},
      });

      expect(summary).toEqual({
        claimed: 2,
        delivered: 0,
        discardedStale: 1,
        skippedNoTarget: 0,
        failed: 1,
      });
      expect(failingAdapter.sendMessage).toHaveBeenCalledTimes(1);
      expect(failingAdapter.sendMessage.mock.calls[0]?.[0]).toBe("oc_fail");
      expect(store.listAll()).toHaveLength(0);
      expect(warn).toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it("handles tool/api channel notices, IM forwarding, and missing targets safely", async () => {
    const db = openDaemonDatabase(":memory:");
    try {
      const nowMs = 1_700_002_000_000;
      const store = new DesktopRestartMarkerStore(db);
      store.recordExecuting(
        {
          source: "tool",
          channelId: "ch_alive",
          requestedBy: "haohao",
          command: "control_desktop:restart_app",
          requestedAt: new Date(nowMs - 6_000).toISOString(),
          locale: "en-US",
        },
        { ipcRequestId: "exec_tool_ok", executingAt: new Date(nowMs - 4_000).toISOString() }
      );
      store.recordExecuting(
        {
          source: "api",
          channelId: "ch_deleted",
          command: "api:restart",
          requestedAt: new Date(nowMs - 6_000).toISOString(),
          locale: "en-US",
        },
        { ipcRequestId: "exec_api_missing", executingAt: new Date(nowMs - 4_000).toISOString() }
      );

      const postChannelNotice = vi.fn();
      const sendToChannel = vi.fn(async () => 1);
      const summary = await deliverPendingRestartNotifications({
        markerStore: store,
        getDefaultLocale: () => "zh-CN",
        imGatewayManager: {
          getMapping: () => null,
          getAdapter: () => undefined,
          listAdapters: () => [],
          sendToChannel,
        },
        hasChannel: (channelId) => channelId === "ch_alive",
        postChannelNotice,
        now: () => nowMs,
        log: () => {},
        warn: () => {},
      });

      expect(summary).toEqual({
        claimed: 2,
        delivered: 1,
        discardedStale: 0,
        skippedNoTarget: 1,
        failed: 0,
      });
      expect(postChannelNotice).toHaveBeenCalledTimes(1);
      expect(postChannelNotice.mock.calls[0]?.[0]).toBe("ch_alive");
      expect(postChannelNotice.mock.calls[0]?.[2]).toContain("restart completed");
      expect(sendToChannel).toHaveBeenCalledTimes(1);
      expect(sendToChannel.mock.calls[0]?.[0]).toBe("ch_alive");

      // Also verify direct formatting in both locales
      const zhMsg = formatRestartCompletedMessage({
        elapsedMs: 3200,
        startedAtMs: nowMs,
        locale: "zh-CN",
      });
      const enMsg = formatRestartCompletedMessage({
        elapsedMs: 3200,
        startedAtMs: nowMs,
        locale: "en-US",
      });
      expect(zhMsg).toContain("3");
      expect(enMsg).toContain("3s");
    } finally {
      db.close();
    }
  });

  it("skips gateway Feishu notification if chat mapping was removed during restart", async () => {
    const db = openDaemonDatabase(":memory:");
    try {
      const nowMs = 1_700_003_000_000;
      const store = new DesktopRestartMarkerStore(db);
      store.recordExecuting(
        {
          source: "gateway",
          platform: "feishu",
          accountId: "acc_1",
          externalId: "oc_unmapped",
          requestedAt: new Date(nowMs - 4_000).toISOString(),
        },
        { ipcRequestId: "exec_unmapped", executingAt: new Date(nowMs - 3_000).toISOString() }
      );
      const adapter = createMockAdapter("acc_1");

      const summary = await deliverPendingRestartNotifications({
        markerStore: store,
        getDefaultLocale: () => "zh-CN",
        imGatewayManager: {
          getMapping: () => null,
          getAdapter: () => adapter,
          listAdapters: () => [adapter],
          sendToChannel: async () => 0,
        },
        hasChannel: () => false,
        postChannelNotice: () => {},
        now: () => nowMs,
        log: () => {},
        warn: () => {},
      });
      expect(summary.skippedNoTarget).toBe(1);
      expect(adapter.sendMessage).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });
});
