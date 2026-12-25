import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { OutboundSecretGuard } from "../core/outbound-secret-guard.js";
import { ImGatewayManager } from "./gateway-manager.js";

function createImDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE im_channel_mappings (
      id TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      external_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (platform, external_id)
    );
  `);
  return db;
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
});
