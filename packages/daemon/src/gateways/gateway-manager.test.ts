import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_FEISHU_ACCOUNT_ID } from "@haoagent/shared";
import { openDaemonDatabase } from "../db/schema.js";
import { OutboundSecretGuard } from "../core/outbound-secret-guard.js";
import { ImGatewayManager } from "./gateway-manager.js";
import type { ImGatewayAdapter } from "./types.js";

function createImDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE im_channel_mappings (
      id TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      account_id TEXT NOT NULL DEFAULT '',
      external_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (platform, account_id, external_id)
    );
    CREATE TABLE im_sent_messages (
      ref_key TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      account_id TEXT NOT NULL DEFAULT '',
      external_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  return db;
}

function makeFakeAdapter(
  platform: "telegram" | "feishu",
  accountId?: string,
  overrides: Partial<ImGatewayAdapter> = {}
): ImGatewayAdapter {
  return {
    platform,
    ...(accountId !== undefined ? { accountId } : {}),
    mode: "bidirectional",
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    isRunning: () => true,
    getLastError: () => undefined,
    sendMessage: vi.fn(async () => ({ messageId: "m1" })),
    editMessage: vi.fn(async () => {}),
    sendApprovalCard: vi.fn(async () => ({ messageId: "card_1" })),
    ...overrides,
  };
}

describe("ImGatewayManager", () => {
  it("persists channel mappings and redacts outbound secrets before sending", async () => {
    const db = createImDb();
    const sent: Array<{ id: string; text: string }> = [];
    const manager = new ImGatewayManager(db, new OutboundSecretGuard());
    manager.registerAdapter({
      platform: "telegram",
      mode: "bidirectional",
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      isRunning: () => true,
      getLastError: () => undefined,
      sendMessage: async (id, text) => {
        sent.push({ id, text });
        return { messageId: "m1" };
      },
      editMessage: vi.fn(async () => {}),
      sendApprovalCard: vi.fn(async () => {}),
    });

    manager.bindChannel("telegram", "chat_99", "haohao", "ch_main");
    expect(manager.listMappingsForChannel("ch_main")).toHaveLength(1);

    const count = await manager.sendToChannel("ch_main", "Leaked ghp_1234567890abcdefghijklmnop");
    expect(count).toBe(1);
    expect(sent[0].text).not.toContain("ghp_1234567890abcdefghijklmnop");
    expect(sent[0].text).toContain("[REDACTED_GITHUB_TOKEN]");
  });

  it("reports adapter mode dynamically in getStatus", () => {
    const db = createImDb();
    const manager = new ImGatewayManager(db);
    manager.registerAdapter({
      platform: "feishu",
      mode: "bidirectional",
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      isRunning: () => true,
      getLastError: () => undefined,
      sendMessage: vi.fn(async () => ({ messageId: "m1" })),
      editMessage: vi.fn(async () => {}),
      sendApprovalCard: vi.fn(async () => {}),
    });
    const statuses = manager.getStatus({
      feishu: { enabled: true, configured: true },
    });
    const feishu = statuses.find((s) => s.platform === "feishu");
    expect(feishu).toMatchObject({
      platform: "feishu",
      enabled: true,
      configured: true,
      running: true,
      mode: "bidirectional",
    });
  });

  it("isolates multiple Feishu accounts sharing the same chat_id and routes approvals per account", async () => {
    const db = createImDb();
    const manager = new ImGatewayManager(db);
    const sentA: Array<{ id: string; text: string }> = [];
    const sentB: Array<{ id: string; text: string }> = [];
    const editedA: Array<{ id: string; msgId: string; text: string }> = [];
    const editedB: Array<{ id: string; msgId: string; text: string }> = [];

    const adapterA = makeFakeAdapter("feishu", "fapp_a", {
      getLastError: () => "err_a",
      sendMessage: async (id, text) => {
        sentA.push({ id, text });
        return { messageId: "ma1" };
      },
      sendApprovalCard: async () => ({ messageId: "card_a" }),
      editMessage: async (id, msgId, text) => {
        editedA.push({ id, msgId, text });
      },
    });
    const adapterB = makeFakeAdapter("feishu", "fapp_b", {
      isRunning: () => false,
      sendMessage: async (id, text) => {
        sentB.push({ id, text });
        return { messageId: "mb1" };
      },
      sendApprovalCard: async () => ({ messageId: "card_b" }),
      editMessage: async (id, msgId, text) => {
        editedB.push({ id, msgId, text });
      },
    });

    manager.registerAdapter(adapterA);
    manager.registerAdapter(adapterB);

    // Same external chat_id bound to two different Feishu apps -> distinct mappings
    manager.bindChannel("feishu", "oc_same", "bot_a", "ch_a", "fapp_a");
    manager.bindChannel("feishu", "oc_same", "bot_b", "ch_b", "fapp_b");
    expect(manager.getMapping("feishu", "oc_same", "fapp_a")?.channelId).toBe("ch_a");
    expect(manager.getMapping("feishu", "oc_same", "fapp_b")?.channelId).toBe("ch_b");
    expect(manager.listMappingsForAccount("feishu", "fapp_a")).toHaveLength(1);
    expect(manager.getAdapter("feishu", "fapp_missing")).toBeUndefined();

    // Message to ch_a only reaches adapterA
    await manager.sendToChannel("ch_a", "hello A");
    expect(sentA).toEqual([{ id: "oc_same", text: "hello A" }]);
    expect(sentB).toEqual([]);

    // Bind both apps to ch_shared and broadcast approval -> both get separate ref_keys
    manager.bindChannel("feishu", "oc_shared", "bot_a", "ch_shared", "fapp_a");
    manager.bindChannel("feishu", "oc_shared", "bot_b", "ch_shared", "fapp_b");
    const count = await manager.broadcastApproval("ch_shared", {
      approvalId: "apr_multi",
      summary: "Deploy?",
    });
    expect(count).toBe(2);
    await manager.updateApprovalStatus("apr_multi", "[Approval allowed]");
    expect(editedA).toEqual([{ id: "oc_shared", msgId: "card_a", text: "[Approval allowed]" }]);
    expect(editedB).toEqual([{ id: "oc_shared", msgId: "card_b", text: "[Approval allowed]" }]);

    // Per-account status
    const statuses = manager.getStatus({
      feishuApps: [
        { id: "fapp_a", name: "App A", appId: "cli_a", enabled: true, configured: true },
        { id: "fapp_b", name: "App B", appId: "cli_b", enabled: true, configured: true },
      ],
    });
    const feishu = statuses.find((s) => s.platform === "feishu")!;
    expect(feishu.running).toBe(true);
    expect(feishu.accounts).toEqual([
      {
        accountId: "fapp_a",
        name: "App A",
        appId: "cli_a",
        enabled: true,
        configured: true,
        running: true,
        mode: "bidirectional",
        lastError: "err_a",
      },
      {
        accountId: "fapp_b",
        name: "App B",
        appId: "cli_b",
        enabled: true,
        configured: true,
        running: false,
        mode: "bidirectional",
      },
    ]);

    // If fapp_a is stopped/removed, sending to ch_a does NOT fall back to fapp_b
    manager.unregisterAdapter("feishu", "fapp_a");
    expect(await manager.sendToChannel("ch_a", "should not leak")).toBe(0);
    expect(sentB).toEqual([]);
  });

  it("stops all adapters even when one throws during stopAll and clears registry", async () => {
    const db = createImDb();
    const manager = new ImGatewayManager(db);
    const stopOk = vi.fn(async () => {});
    manager.registerAdapter(
      makeFakeAdapter("feishu", "fapp_bad", {
        stop: vi.fn(async () => {
          throw new Error("boom");
        }),
      })
    );
    manager.registerAdapter(makeFakeAdapter("feishu", "fapp_good", { stop: stopOk }));
    await manager.stopAll();
    expect(stopOk).toHaveBeenCalledTimes(1);
    expect(manager.listAdapters("feishu")).toHaveLength(0);
  });

  it("migrates legacy SQLite im_channel_mappings and im_sent_messages tables safely", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-im-mig-"));
    const dbPath = path.join(tmpDir, "daemon.db");
    try {
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`
        CREATE TABLE im_channel_mappings (
          id TEXT PRIMARY KEY,
          platform TEXT NOT NULL,
          external_id TEXT NOT NULL,
          bot_id TEXT NOT NULL,
          channel_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE (platform, external_id)
        );
        CREATE TABLE im_sent_messages (
          ref_key TEXT PRIMARY KEY,
          platform TEXT NOT NULL,
          external_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          ref_id TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        INSERT INTO im_channel_mappings VALUES ('m_fs', 'feishu', 'oc_1', 'bot1', 'ch1', '2026-01-01T00:00:00Z');
        INSERT INTO im_channel_mappings VALUES ('m_tg', 'telegram', '12345', 'bot1', 'ch1', '2026-01-01T00:00:00Z');
        INSERT INTO im_sent_messages VALUES ('approval:a1:feishu:oc_1', 'feishu', 'oc_1', 'om_1', 'approval', 'a1', '2026-01-01T00:00:00Z');
      `);
      legacy.close();

      const migrated = openDaemonDatabase(dbPath);
      const manager = new ImGatewayManager(migrated);
      expect(manager.getMapping("feishu", "oc_1", DEFAULT_FEISHU_ACCOUNT_ID)?.channelId).toBe("ch1");
      expect(manager.getMapping("telegram", "12345", "")?.channelId).toBe("ch1");
      expect(manager.listSentMessagesForRef("approval", "a1")).toEqual([
        { platform: "feishu", accountId: DEFAULT_FEISHU_ACCOUNT_ID, externalId: "oc_1", messageId: "om_1" },
      ]);

      // New unique constraint allows the same external_id under a second Feishu app account
      manager.bindChannel("feishu", "oc_1", "bot2", "ch2", "fapp_second");
      expect(manager.getMapping("feishu", "oc_1", DEFAULT_FEISHU_ACCOUNT_ID)?.channelId).toBe("ch1");
      expect(manager.getMapping("feishu", "oc_1", "fapp_second")?.channelId).toBe("ch2");
      migrated.close();

      // Re-opening an already migrated DB must be a safe no-op (idempotent migration).
      const reopened = openDaemonDatabase(dbPath);
      const reopenedManager = new ImGatewayManager(reopened);
      expect(reopenedManager.listAllMappings()).toHaveLength(3);
      expect(reopenedManager.listSentMessagesForRef("approval", "a1")).toEqual([
        { platform: "feishu", accountId: DEFAULT_FEISHU_ACCOUNT_ID, externalId: "oc_1", messageId: "om_1" },
      ]);
      reopened.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back for legacy empty-account Feishu mappings only when unambiguous", async () => {
    const db = createImDb();
    const manager = new ImGatewayManager(db);
    // Simulate an unmigrated/legacy record that still has an empty account_id.
    db.prepare(
      `INSERT INTO im_channel_mappings (id, platform, account_id, external_id, bot_id, channel_id, created_at)
       VALUES ('legacy_1', 'feishu', '', 'oc_legacy', 'bot1', 'ch_legacy', '2026-01-01T00:00:00Z')`
    ).run();
    const sentFirst: string[] = [];
    const sentSecond: string[] = [];
    manager.registerAdapter(
      makeFakeAdapter("feishu", "fapp_only", {
        sendMessage: async (id) => {
          sentFirst.push(id);
          return { messageId: "m1" };
        },
      })
    );
    // Sole Feishu adapter is used as legacy fallback.
    expect(await manager.sendToChannel("ch_legacy", "hello legacy")).toBe(1);
    expect(sentFirst).toEqual(["oc_legacy"]);

    // With two adapters neither named feishu_default, routing is ambiguous -> no send (strict isolation).
    manager.registerAdapter(
      makeFakeAdapter("feishu", "fapp_second", {
        sendMessage: async (id) => {
          sentSecond.push(id);
          return { messageId: "m2" };
        },
      })
    );
    expect(await manager.sendToChannel("ch_legacy", "ambiguous")).toBe(0);
    expect(sentSecond).toEqual([]);

    // Explicit default account takes precedence again once it exists.
    const sentDefault: string[] = [];
    manager.registerAdapter(
      makeFakeAdapter("feishu", DEFAULT_FEISHU_ACCOUNT_ID, {
        sendMessage: async (id) => {
          sentDefault.push(id);
          return { messageId: "m3" };
        },
      })
    );
    expect(await manager.sendToChannel("ch_legacy", "default")).toBe(1);
    expect(sentDefault).toEqual(["oc_legacy"]);
    expect(sentSecond).toEqual([]);
  });

  it("stops a superseded adapter when the same account is registered again", async () => {
    const db = createImDb();
    const manager = new ImGatewayManager(db);
    const oldStop = vi.fn(async () => {});
    manager.registerAdapter(makeFakeAdapter("feishu", "fapp_a", { stop: oldStop }));
    const replacement = makeFakeAdapter("feishu", "fapp_a");
    manager.registerAdapter(replacement);
    expect(manager.getAdapter("feishu", "fapp_a")).toBe(replacement);
    expect(oldStop).toHaveBeenCalledTimes(1);
  });

  it("stops an adapter that finishes starting after a concurrent reconfigure removed it", async () => {
    const db = createImDb();
    const manager = new ImGatewayManager(db);
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const stop = vi.fn(async () => {});
    const adapter = makeFakeAdapter("feishu", "fapp_race", {
      start: async () => {
        await startGate;
      },
      stop,
    });
    manager.registerAdapter(adapter);

    const starting = manager.startAll();
    await Promise.resolve();
    await manager.stopAll();
    releaseStart();
    await starting;

    expect(manager.listAdapters("feishu")).toHaveLength(0);
    // Once from stopAll, once as post-start cleanup for the late start.
    expect(stop.mock.calls.length).toBeGreaterThanOrEqual(2);
    // The registry stays empty so no untracked adapter is reported.
    expect(manager.getStatus({ feishuApps: [] }).find((s) => s.platform === "feishu")?.accounts).toEqual([]);
  });
});
