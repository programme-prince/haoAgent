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
      chat_kind TEXT NOT NULL DEFAULT 'group',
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
  it("retries a failed dispatch binding without resending confirmed deliveries and stops after five attempts", async () => {
    const db = openDaemonDatabase(":memory:");
    const manager = new ImGatewayManager(db);
    const replay = new ImGatewayManager(db);
    const telegram = makeFakeAdapter("telegram");
    const sendFeishu = vi.fn().mockRejectedValue(new Error("unavailable"));
    const feishu = makeFakeAdapter("feishu", DEFAULT_FEISHU_ACCOUNT_ID, { sendMessage: sendFeishu });
    db.exec(`INSERT INTO channels (id, type, name, created_at, updated_at) VALUES ('ch_main', 'group', '', '', '')`);
    manager.bindChannel("telegram", "tg-chat", "bot", "ch_main");
    manager.bindChannel("feishu", "fs-chat", "bot", "ch_main", DEFAULT_FEISHU_ACCOUNT_ID);
    const result = { id: "dsp_1", channelId: "ch_main", botId: "bot", title: "Task", status: "completed" } as const;
    const exhausted = () => db.prepare("SELECT attempts, next_attempt_at_ms, body FROM im_dispatch_outbox").all();

    vi.useFakeTimers();
    try {
      manager.registerAdapter(telegram);
      manager.registerAdapter(feishu);
      manager.resumeDispatchResults();
      manager.enqueueDispatchResult(result, "Worker", "en-US");
      manager.enqueueDispatchResult(result, "Worker", "en-US");
      await vi.advanceTimersByTimeAsync(10);
      expect(telegram.sendMessage).toHaveBeenCalledTimes(1);
      expect(sendFeishu).toHaveBeenCalledTimes(1);
      expect(exhausted()).toEqual([expect.objectContaining({ attempts: 1, next_attempt_at_ms: expect.any(Number) })]);
      const { idempotencyKey } = sendFeishu.mock.calls[0][2];
      expect(idempotencyKey).toEqual(expect.any(String));
      await manager.stopAll();
      await manager.closeDispatchResults();

      replay.registerAdapter(telegram);
      replay.registerAdapter(feishu);
      replay.resumeDispatchResults();
      await vi.advanceTimersByTimeAsync(156_000);
      expect(telegram.sendMessage).toHaveBeenCalledTimes(1);
      expect(sendFeishu).toHaveBeenCalledTimes(5);
      expect(sendFeishu.mock.calls.map((call) => call[2].idempotencyKey)).toEqual(Array(5).fill(idempotencyKey));
      expect(exhausted()).toEqual([{ attempts: 5, next_attempt_at_ms: null, body: "" }]);

      await replay.stopAll();
      replay.registerAdapter(feishu);
      replay.resumeDispatchResults();
      replay.enqueueDispatchResult(result, "Worker", "en-US");
      await vi.advanceTimersByTimeAsync(300_000);
      expect(sendFeishu).toHaveBeenCalledTimes(5);
    } finally {
      await manager.closeDispatchResults();
      await replay.closeDispatchResults();
      vi.useRealTimers();
      db.close();
    }
  });

  it("bounds shutdown while a send is outstanding and keeps its outbox row for restart", async () => {
    const db = openDaemonDatabase(":memory:");
    const manager = new ImGatewayManager(db);
    let releaseSend!: (result: { messageId: string }) => void;
    const send = vi.fn<ImGatewayAdapter["sendMessage"]>(
      () => new Promise<{ messageId: string }>((resolve) => { releaseSend = resolve; })
    );
    try {
      db.exec(`INSERT INTO channels (id, type, name, created_at, updated_at) VALUES ('ch_main', 'group', '', '', '')`);
      manager.bindChannel("telegram", "tg-chat", "bot", "ch_main");
      manager.registerAdapter(makeFakeAdapter("telegram", "", { sendMessage: send }));
      manager.resumeDispatchResults();
      manager.enqueueDispatchResult({ id: "dsp_1", channelId: "ch_main", botId: "bot", title: "Task", status: "completed" }, "Worker", "en-US");
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      await manager.closeDispatchResults();
      expect(send.mock.calls[0][2]?.signal?.aborted).toBe(true);
      expect(db.prepare("SELECT attempts FROM im_dispatch_outbox").get()?.attempts).toBe(0);
      releaseSend({ messageId: "late-ack" });
      await Promise.resolve();
      expect(db.prepare("SELECT COUNT(*) AS count FROM im_sent_messages").get()?.count).toBe(0);
    } finally {
      await manager.closeDispatchResults();
      db.close();
    }
  });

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

  it("sends attachments idempotently, isolates failures across mappings, skips missing/traversal files, and notifies redacted failure reasons", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-gm-att-"));
    try {
      fs.writeFileSync(path.join(tmpDir, "ok.txt"), "hello world");
      fs.writeFileSync(path.join(tmpDir, "ok2.png"), "png-bytes");

      const db = createImDb();
      const guard = new OutboundSecretGuard();
      const manager = new ImGatewayManager(db, guard);

      const feishuASendAtt = vi.fn(async (_ext: string, att: { name: string }) => {
        if (att.name === "ok2.png") {
          throw new Error("upload failed ghp_1234567890abcdefghijklmnop");
        }
        return { messageId: `om_a_${att.name}`, msgType: "file" as const, fileKey: "fk_1" };
      });
      const feishuASendMsg = vi.fn(async () => ({ messageId: "om_a_notice" }));
      const feishuBSendAtt = vi.fn(async (_ext: string, att: { name: string }) => ({
        messageId: `om_b_${att.name}`,
        msgType: "file" as const,
        fileKey: "fk_b",
      }));
      const feishuBSendMsg = vi.fn(async () => ({ messageId: "om_b_notice" }));
      const tgSendMsg = vi.fn(async () => ({ messageId: "tg_1" }));

      manager.registerAdapter(
        makeFakeAdapter("feishu", "app_a", {
          sendAttachment: feishuASendAtt,
          sendMessage: feishuASendMsg,
        })
      );
      manager.registerAdapter(
        makeFakeAdapter("feishu", "app_b", {
          sendAttachment: feishuBSendAtt,
          sendMessage: feishuBSendMsg,
        })
      );
      // Telegram adapter intentionally omits sendAttachment.
      manager.registerAdapter(makeFakeAdapter("telegram", undefined, { sendMessage: tgSendMsg }));

      manager.bindChannel("feishu", "oc_shared", "bot1", "ch_att", "app_a");
      manager.bindChannel("feishu", "oc_shared", "bot1", "ch_att", "app_b");
      manager.bindChannel("telegram", "tg_chat", "bot1", "ch_att");

      const attachments = [
        { type: "file" as const, path: "ok.txt", name: "ok.txt" },
        { type: "file" as const, path: "../escape.txt", name: "escape.txt" },
        { type: "image" as const, path: "ok2.png", name: "ok2.png" },
      ];

      const res = await manager.sendAttachmentsToChannel("ch_att", attachments, {
        messageId: "msg_att_1",
        resolveRoots: () => ({ baseRoot: tmpDir }),
        locale: "en-US",
      });

      // app_a: ok.txt sent, escape.txt failed, ok2.png failed (2 failed)
      // app_b: ok.txt sent, escape.txt failed, ok2.png sent (1 failed)
      // telegram: 3 skipped
      expect(res.sent).toBe(3);
      expect(res.skipped).toBe(3);
      expect(res.failed).toBe(3);
      expect(tgSendMsg).not.toHaveBeenCalled();

      // Notice on app_a must redact secret token and stay concise.
      expect(feishuASendMsg).toHaveBeenCalledTimes(1);
      const noticeA = String((feishuASendMsg.mock.calls[0] as unknown[])[1]);
      expect(noticeA).toContain("Failed to send attachment(s)");
      expect(noticeA).toContain("escape.txt");
      expect(noticeA).toContain("ok2.png");
      expect(noticeA).not.toContain("ghp_1234567890abcdefghijklmnop");

      expect(feishuBSendMsg).toHaveBeenCalledTimes(1);

      // Replaying the same message must NOT resend already-sent attachments or duplicate notices.
      feishuASendAtt.mockClear();
      feishuBSendAtt.mockClear();
      feishuASendMsg.mockClear();
      feishuBSendMsg.mockClear();

      const replay = await manager.sendAttachmentsToChannel("ch_att", attachments, {
        messageId: "msg_att_1",
        resolveRoots: () => ({ baseRoot: tmpDir }),
        locale: "en-US",
      });
      // Already sent: app_a ok.txt (1) + app_b ok.txt & ok2.png (2) + telegram (3) = 6 skipped.
      expect(replay.sent).toBe(0);
      expect(replay.skipped).toBe(6);
      expect(feishuASendAtt.mock.calls.map((c) => c[1].name)).toEqual(["ok2.png"]);
      expect(feishuBSendAtt).not.toHaveBeenCalled();
      expect(feishuASendMsg).not.toHaveBeenCalled();
      expect(feishuBSendMsg).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
  it("persists Feishu discovered chat kind and derives Telegram kind from chat id", () => {
    const db = createImDb();
    db.exec("CREATE TABLE im_feishu_discovered_chats (account_id TEXT, chat_id TEXT, kind TEXT, last_seen_at TEXT)");
    db.prepare("INSERT INTO im_feishu_discovered_chats VALUES (?, ?, ?, ?)").run("app", "oc_private", "p2p", new Date().toISOString());
    const manager = new ImGatewayManager(db);
    expect(manager.bindChannel("feishu", "oc_private", "bot", "ch", "app").chatKind).toBe("p2p");
    expect(manager.bindChannel("telegram", "-100123:7", "bot", "ch").chatKind).toBe("group");
    expect(manager.bindChannel("telegram", "12345", "bot", "ch2").chatKind).toBe("p2p");
    db.close();
  });
});
