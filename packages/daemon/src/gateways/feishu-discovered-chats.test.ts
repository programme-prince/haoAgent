import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { FeishuAppPatch, FeishuChatSummary } from "@haoagent/shared";
import { openDaemonDatabase } from "../db/schema.js";
import { startDaemonServer, type DaemonInstance } from "../server.js";
import { FeishuGatewayAdapter } from "./feishu-adapter.js";
import { FeishuDiscoveredChatStore, MAX_DISCOVERED_CHATS } from "./feishu-discovered-chats.js";

it("retains only the most recent discoveries per Feishu app", () => {
  const db = openDaemonDatabase(":memory:");
  try {
    const store = new FeishuDiscoveredChatStore(db);
    const appA = { id: "account_a", appId: "cli_a" };
    const appB = { id: "account_b", appId: "cli_b" };
    for (let index = 0; index <= MAX_DISCOVERED_CHATS; index++) {
      store.save(appA.id, appA.appId, {
        chatId: `chat_${index}`,
        lastSeenAt: new Date(index).toISOString(),
        kind: "p2p",
      });
    }
    store.save(appB.id, appB.appId, { chatId: "chat_0", lastSeenAt: new Date(0).toISOString(), kind: "group" });
    const retained = store.list(appA.id, appA.appId);
    expect(retained).toHaveLength(MAX_DISCOVERED_CHATS);
    expect(retained[0].chatId).toBe(`chat_${MAX_DISCOVERED_CHATS}`);
    expect(retained.at(-1)?.chatId).toBe("chat_1");
    expect(store.list(appB.id, appB.appId)).toMatchObject([{ chatId: "chat_0", kind: "group" }]);
  } finally {
    db.close();
  }
});

it("lists discoveries after reconnect and daemon restart and scopes cleanup to the changed Feishu app", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "hao-feishu-discovery-"));
  const startOptions = {
    port: 0, dataDir, dbPath: join(dataDir, "daemon.sqlite"), seedDefaults: false, watchMemoryFiles: false,
  };
  const start = vi.spyOn(FeishuGatewayAdapter.prototype, "start").mockResolvedValue();
  const isRunning = vi.spyOn(FeishuGatewayAdapter.prototype, "isRunning").mockReturnValue(true);
  const nativeFetch = globalThis.fetch;
  const providerFetch = vi.fn(async (url: string) => {
    if (url.includes("tenant_access_token")) {
      return Response.json({ code: 0, tenant_access_token: "test-token", expire: 3600 });
    }
    if (url.endsWith("/im/v1/chats/oc_shared")) {
      return Response.json({ code: 0, data: { name: "Project group", description: "Discovered from an event" } });
    }
    return Response.json({ code: 0, data: { items: [] } });
  });
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((url, options) =>
    String(url).startsWith("https://open.feishu.cn/") ? providerFetch(String(url)) : nativeFetch(url, options)
  );
  const appA = { id: "fapp_a", appId: "cli_000000000000000a", appSecret: "test-a", enabled: true };
  const appB = { id: "fapp_b", appId: "cli_000000000000000b", appSecret: "test-b", enabled: true };
  const sharedChat = "oc_shared";
  let daemon: DaemonInstance | undefined;

  const patchApps = async (feishuApps: { upsert?: FeishuAppPatch[]; remove?: string[] }) => {
    const response = await fetch(`${daemon!.baseUrl}/api/v1/settings`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${daemon!.sshDesktop.control}` },
      body: JSON.stringify({ imGateways: { feishuApps } }),
    });
    expect(response.status).toBe(200);
  };
  const adapter = (accountId: string) => daemon!.imGatewayManager.getAdapter("feishu", accountId) as FeishuGatewayAdapter;
  const list = async (accountId: string, discoveredOnly = true) => {
    const query = new URLSearchParams({ accountId, ...(discoveredOnly ? { discoveredOnly: "1" } : {}) });
    const response = await fetch(`${daemon!.baseUrl}/api/v1/im-gateways/feishu/chats?${query}`);
    expect(response.status).toBe(200);
    const body = await response.json() as { chats: FeishuChatSummary[]; error?: string };
    expect(body.error).toBeUndefined();
    return body.chats;
  };
  const message = (chatId: string, kind: "p2p" | "group") => ({
    message: { message_id: `om_${chatId}`, chat_id: chatId, chat_type: kind, message_type: "text", content: '{"text":"Hello"}' },
  });

  try {
    daemon = await startDaemonServer(startOptions);
    await patchApps({ upsert: [appA, appB] });
    await vi.waitFor(() => expect(adapter(appB.id)).toBeInstanceOf(FeishuGatewayAdapter));
    const original = adapter(appA.id);
    await original.processMessageEvent(message(sharedChat, "p2p"));
    await original.processMessageEvent(message("oc_private", "p2p"));
    await adapter(appB.id).processMessageEvent(message(sharedChat, "group"));
    await vi.waitFor(() => expect(adapter(appB.id).listDiscoveredChats()[0]?.name).toBe("Project group"));

    providerFetch.mockClear();
    const chatsA = await list(appA.id);
    expect(chatsA).toHaveLength(2);
    expect(chatsA).toContainEqual({ chatId: sharedChat, kind: "p2p", discovered: true, lastSeenAt: expect.any(String) });
    const chatsB = await list(appB.id);
    expect(chatsB).toEqual([{
      chatId: sharedChat, kind: "group", name: "Project group", description: "Discovered from an event",
      lastSeenAt: expect.any(String), discovered: true,
    }]);
    expect(providerFetch).not.toHaveBeenCalled();

    const mapping = daemon.imGatewayManager.bindChannel("feishu", sharedChat, "bot", "channel", appA.id);
    expect(daemon.imGatewayManager.deleteMapping(mapping.id)).toBe(true);
    expect(await list(appA.id)).toEqual(chatsA);
    expect(await list(appB.id)).toEqual(chatsB);

    await patchApps({ upsert: [{ id: appA.id, name: "Renamed" }] });
    await vi.waitFor(() => {
      expect(adapter(appA.id)).toBeInstanceOf(FeishuGatewayAdapter);
      expect(adapter(appA.id)).not.toBe(original);
    });
    expect(await list(appA.id, false)).toEqual(chatsA);
    await daemon.close();
    daemon = undefined;
    daemon = await startDaemonServer(startOptions);
    await vi.waitFor(() => expect(adapter(appB.id)).toBeInstanceOf(FeishuGatewayAdapter));
    expect(await list(appA.id, false)).toEqual(chatsA);
    expect(await list(appB.id)).toEqual(chatsB);

    const removedAdapter = adapter(appA.id);
    await patchApps({ remove: [appA.id] });
    await removedAdapter.processMessageEvent(message("oc_late", "p2p"));
    await patchApps({ upsert: [appA] });
    await vi.waitFor(() => expect(adapter(appA.id)).toBeInstanceOf(FeishuGatewayAdapter));
    expect(await list(appA.id)).toEqual([]);
    expect(await list(appB.id)).toEqual(chatsB);

    await patchApps({ upsert: [{ ...appB, appId: "cli_000000000000000c" }] });
    await vi.waitFor(async () => expect(await list(appB.id)).toEqual([]));
    expect(await list(appA.id)).toEqual([]);
  } finally {
    try {
      await daemon?.close();
    } finally {
      fetchSpy.mockRestore();
      isRunning.mockRestore();
      start.mockRestore();
      await rm(dataDir, { recursive: true, force: true });
    }
  }
}, 20_000);
