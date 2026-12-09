import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonEventBus } from "./core/event-bus.js";
import { NotificationService } from "./core/notification-service.js";
import { SettingsStore } from "./core/settings-store.js";
import { openDaemonDatabase } from "./db/schema.js";
import { startDaemonServer, type DaemonInstance } from "./server.js";

describe("NotificationService unit tests", () => {
  it("creates actionable notifications on approval.requested and resolves them on approval.resolved", () => {
    const db = openDaemonDatabase(":memory:");
    const bus = new DaemonEventBus();
    const settings = new SettingsStore(db);
    const service = new NotificationService(db, bus, settings);

    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO bots (id, name, role, persona_path, memory_path, runtime_type, created_at, updated_at)
       VALUES ('bot_1', 'Alice', 'Assistant', '/p', '/m', 'mock', ?, ?)`
    ).run(now, now);
    db.prepare(
      `INSERT INTO channels (id, type, name, created_at, updated_at)
       VALUES ('ch_1', 'dm', 'Alice DM', ?, ?)`
    ).run(now, now);

    const emitted: string[] = [];
    bus.subscribe((env) => {
      if (env.event.type.startsWith("notification.")) {
        emitted.push(env.event.type);
      }
    });

    bus.emit("ch_1", "trc_1", {
      type: "approval.requested",
      approval: {
        id: "apr_1",
        traceId: "trc_1",
        channelId: "ch_1",
        botId: "bot_1",
        actionType: "command",
        summary: "Run npm test",
        detail: {},
        status: "pending",
        decidedBy: "",
        decisionNote: "",
        createdAt: now,
        decidedAt: "",
      },
    });

    let res = service.list();
    expect(res.unreadCount).toBe(1);
    expect(res.notifications[0]).toMatchObject({
      kind: "approval_requested",
      priority: "high",
      actionable: true,
      refId: "apr_1",
      title: "Alice 请求审批",
      body: "Run npm test",
      readAt: "",
      resolvedAt: "",
    });

    bus.emit("ch_1", "trc_1", {
      type: "approval.resolved",
      approvalId: "apr_1",
      status: "allowed",
      decidedBy: "desktop",
      decisionNote: "",
    });

    res = service.list();
    expect(res.unreadCount).toBe(0);
    expect(res.notifications[0].actionable).toBe(false);
    expect(res.notifications[0].resolvedAt).not.toBe("");
    expect(res.notifications[0].readAt).not.toBe("");
    expect(emitted).toEqual(["notification.created", "notification.updated"]);

    service.dispose();
    db.close();
  });

  it("merges multi-bot group replies on session.busy=false and skips cancelled or trcauto_ messages", () => {
    const db = openDaemonDatabase(":memory:");
    const bus = new DaemonEventBus();
    const settings = new SettingsStore(db);
    const service = new NotificationService(db, bus, settings);

    const t0 = new Date("2026-01-01T00:00:00.000Z").toISOString();
    const t1 = new Date("2026-01-01T00:00:15.000Z").toISOString();
    db.prepare(
      `INSERT INTO bots (id, name, role, persona_path, memory_path, runtime_type, created_at, updated_at)
       VALUES ('b1', 'Alpha', 'R', '/p', '/m', 'mock', ?, ?),
              ('b2', 'Beta', 'R', '/p', '/m', 'mock', ?, ?)`
    ).run(t0, t0, t0, t0);
    db.prepare(
      `INSERT INTO channels (id, type, name, created_at, updated_at)
       VALUES ('ch_grp', 'group', '研发群', ?, ?)`
    ).run(t0, t0);
    db.prepare(
      `INSERT INTO messages (id, channel_id, trace_id, sender_type, sender_bot_id, content, status, created_at, updated_at)
       VALUES
         ('m1', 'ch_grp', 'trc_1', 'bot', 'b1', 'First reply', 'done', ?, ?),
         ('m2', 'ch_grp', 'trc_1', 'bot', 'b2', 'Second   reply', 'done', ?, ?),
         ('m_cancel', 'ch_grp', 'trc_2', 'bot', 'b1', 'Cancelled', 'cancelled', ?, ?),
         ('m_auto', 'ch_grp', 'trcauto_1', 'bot', 'b1', 'Auto reply', 'done', ?, ?)`
    ).run(t0, t0, t0, t0, t0, t0, t0, t0);

    // Multi-bot group reply
    bus.emit("ch_grp", "trc_1", {
      type: "message.done",
      messageId: "m1",
      finishedAt: t1,
      status: "done",
      finalContent: "First reply",
    });
    bus.emit("ch_grp", "trc_1", { type: "session.busy", busy: true });
    bus.emit("ch_grp", "trc_1", {
      type: "message.done",
      messageId: "m2",
      finishedAt: t1,
      status: "done",
      finalContent: "Second   reply",
    });
    bus.emit("ch_grp", "trc_1", { type: "session.busy", busy: false });

    let list = service.list();
    expect(list.notifications).toHaveLength(1);
    expect(list.notifications[0]).toMatchObject({
      kind: "turn_completed",
      title: "研发群：2 个 Bot 已回复",
      body: "Second reply",
    });
    expect(list.notifications[0].meta.durationMs).toBe(15000);

    // Cancelled and trcauto_ messages should be ignored
    bus.emit("ch_grp", "trc_2", {
      type: "message.done",
      messageId: "m_cancel",
      finishedAt: t1,
      status: "cancelled",
      finalContent: "Cancelled",
    });
    bus.emit("ch_grp", "trcauto_1", {
      type: "message.done",
      messageId: "m_auto",
      finishedAt: t1,
      status: "done",
      finalContent: "Auto reply",
    });
    bus.emit("ch_grp", "trcauto_1", { type: "session.busy", busy: false });

    list = service.list();
    expect(list.notifications).toHaveLength(1);

    service.dispose();
    db.close();
  });

  it("flushes turn buffer via 2000ms fallback timer when session.busy=false is not emitted", () => {
    vi.useFakeTimers();
    try {
      const db = openDaemonDatabase(":memory:");
      const bus = new DaemonEventBus();
      const settings = new SettingsStore(db);
      const service = new NotificationService(db, bus, settings);

      const now = new Date("2026-01-01T00:00:00.000Z").toISOString();
      db.prepare(
        `INSERT INTO bots (id, name, role, persona_path, memory_path, runtime_type, created_at, updated_at)
         VALUES ('b1', 'Alpha', 'R', '/p', '/m', 'mock', ?, ?)`
      ).run(now, now);
      db.prepare(
        `INSERT INTO channels (id, type, name, created_at, updated_at)
         VALUES ('ch_dm', 'dm', 'Alpha DM', ?, ?)`
      ).run(now, now);
      db.prepare(
        `INSERT INTO messages (id, channel_id, trace_id, sender_type, sender_bot_id, content, status, created_at, updated_at)
         VALUES ('m_fb', 'ch_dm', 'trc_fb', 'bot', 'b1', 'Done fallback', 'done', ?, ?)`
      ).run(now, now);

      bus.emit("ch_dm", "trc_fb", {
        type: "message.done",
        messageId: "m_fb",
        finishedAt: now,
        status: "done",
        finalContent: "Done fallback",
      });

      expect(service.list().notifications).toHaveLength(0);
      vi.advanceTimersByTime(2000);
      const list = service.list();
      expect(list.notifications).toHaveLength(1);
      expect(list.notifications[0].title).toBe("Alpha 已完成");

      service.dispose();
      db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("suppresses non-actionable notifications for muted channels or inApp=false, while keeping actionable ones", () => {
    const db = openDaemonDatabase(":memory:");
    const bus = new DaemonEventBus();
    const settings = new SettingsStore(db);
    const service = new NotificationService(db, bus, settings);

    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO bots (id, name, role, persona_path, memory_path, runtime_type, created_at, updated_at)
       VALUES ('b1', 'Alpha', 'R', '/p', '/m', 'mock', ?, ?)`
    ).run(now, now);
    db.prepare(
      `INSERT INTO channels (id, type, name, created_at, updated_at)
       VALUES ('ch_muted', 'dm', 'Muted DM', ?, ?), ('ch_ok', 'dm', 'OK DM', ?, ?)`
    ).run(now, now, now, now);
    db.prepare(
      `INSERT INTO messages (id, channel_id, trace_id, sender_type, sender_bot_id, content, status, created_at, updated_at)
       VALUES ('m_muted', 'ch_muted', 'trc_m', 'bot', 'b1', 'Hello', 'done', ?, ?)`
    ).run(now, now);

    settings.updateSettings({
      notifications: {
        mutedChannelIds: ["ch_muted"],
        kinds: {
          automation_completed: { inApp: false },
        },
      },
    });

    // Non-actionable on muted channel -> suppressed
    bus.emit("ch_muted", "trc_m", {
      type: "message.done",
      messageId: "m_muted",
      finishedAt: now,
      status: "done",
      finalContent: "Hello",
    });
    bus.emit("ch_muted", "trc_m", { type: "session.busy", busy: false });
    expect(service.list().notifications).toHaveLength(0);

    // Non-actionable with inApp=false -> suppressed
    bus.emit("ch_ok", "auto_1", {
      type: "automation.triggered",
      automationId: "auto_1",
      run: {
        id: "run_1",
        automationId: "auto_1",
        status: "completed",
        summary: "ok",
        startedAt: now,
        finishedAt: now,
      },
    });
    expect(service.list().notifications).toHaveLength(0);

    // Actionable on muted channel -> still created
    bus.emit("ch_muted", "trc_apr", {
      type: "approval.requested",
      approval: {
        id: "apr_muted",
        traceId: "trc_apr",
        channelId: "ch_muted",
        botId: "b1",
        actionType: "command",
        summary: "Need approval",
        detail: {},
        status: "pending",
        decidedBy: "",
        decisionNote: "",
        createdAt: now,
        decidedAt: "",
      },
    });
    expect(service.list().notifications).toHaveLength(1);

    service.dispose();
    db.close();
  });
});

describe("Notifications REST API", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-notif-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      startAutomationScheduler: false,
    });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("lists, marks read, marks all read, and clears read notifications via HTTP", async () => {
    const bot = daemon.botRegistry.createBot({
      id: "n_bot",
      name: "NotifyBot",
      avatar: "",
      role: "Helper",
      persona: "",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      extraMcpServers: [],
      isMaster: false,
      approvalPolicy: "ask-all",
    });
    const channel = daemon.collabEngine.createChannel({
      type: "dm",
      name: "DM",
      memberBotIds: [bot.id],
    });
    const channel2 = daemon.collabEngine.createChannel({
      type: "dm",
      name: "DM2",
      memberBotIds: [bot.id],
    });

    const { promise: aprPromise } = daemon.approvalHub.requestApproval({
      traceId: "trc_apr_rest",
      channelId: channel.id,
      botId: bot.id,
      actionType: "command",
      summary: "Run ls",
    });

    // Trigger two completed automation runs to create non-actionable notifications
    const auto1 = daemon.automationEngine.createAutomation({
      name: "Job 1",
      botId: bot.id,
      channelId: channel.id,
      triggerType: "once",
      runAt: new Date(Date.now() + 60_000).toISOString(),
      prompt: "hi",
    });
    const auto2 = daemon.automationEngine.createAutomation({
      name: "Job 2",
      botId: bot.id,
      channelId: channel2.id,
      triggerType: "once",
      runAt: new Date(Date.now() + 60_000).toISOString(),
      prompt: "hi",
    });
    daemon.automationEngine.setExecutor(async () => ({ status: "completed", summary: "Finished" }));
    await daemon.automationEngine.triggerNow(auto1.id);
    await daemon.automationEngine.triggerNow(auto2.id);

    const listRes = await fetch(`${daemon.baseUrl}/api/v1/notifications`);
    expect(listRes.status).toBe(200);
    const listData = (await listRes.json()) as {
      notifications: Array<{ id: string; channelId: string; readAt: string; actionable: boolean }>;
      unreadCount: number;
    };
    expect(listData.unreadCount).toBe(3);
    expect(listData.notifications).toHaveLength(3);

    const nonActionableCh1 = listData.notifications.find(
      (n) => !n.actionable && n.channelId === channel.id
    )!;
    const readOneRes = await fetch(
      `${daemon.baseUrl}/api/v1/notifications/${encodeURIComponent(nonActionableCh1.id)}/read`,
      { method: "POST" }
    );
    expect(readOneRes.status).toBe(200);

    const unreadOnlyRes = await fetch(`${daemon.baseUrl}/api/v1/notifications?unreadOnly=1`);
    const unreadOnlyData = (await unreadOnlyRes.json()) as {
      notifications: Array<{ id: string }>;
      unreadCount: number;
    };
    expect(unreadOnlyData.unreadCount).toBe(2);
    expect(unreadOnlyData.notifications).toHaveLength(2);

    // Clear read removes only non-actionable read notifications (the 1 we read)
    const clearRes = await fetch(`${daemon.baseUrl}/api/v1/notifications/read`, {
      method: "DELETE",
    });
    expect(clearRes.status).toBe(200);
    expect(await clearRes.json()).toEqual({ count: 1 });

    // Read-all scoped to channel2
    const readAllCh2 = await fetch(`${daemon.baseUrl}/api/v1/notifications/read-all`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channelId: channel2.id }),
    });
    expect(readAllCh2.status).toBe(200);
    expect(await readAllCh2.json()).toEqual({ count: 1 });

    // Actionable approval remains unread (1)
    const afterList = await fetch(`${daemon.baseUrl}/api/v1/notifications`);
    const afterData = (await afterList.json()) as { unreadCount: number; notifications: unknown[] };
    expect(afterData.unreadCount).toBe(1);
    expect(afterData.notifications).toHaveLength(2);

    // Clean up pending approval waiter
    daemon.approvalHub.decide(
      listData.notifications.find((n) => n.actionable)!.id ? "invalid" : "invalid",
      "deny"
    );
    const pending = daemon.approvalHub.listPending();
    for (const p of pending) daemon.approvalHub.decide(p.id, "deny");
    await aprPromise;
  });
});
