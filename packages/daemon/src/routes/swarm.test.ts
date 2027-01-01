import type http from "node:http";
import { describe, expect, it } from "vitest";
import { ModelPricingService } from "../core/model-pricing.js";
import { FormationStore } from "../core/formation-store.js";
import { openDaemonDatabase } from "../db/schema.js";
import { handleSwarmRoute } from "./swarm.js";
import type { AlmaRouteContext } from "./types.js";

function setup(opts?: { local?: boolean; trusted?: boolean; budgetEnabled?: boolean; budgetLimitUsd?: number }) {
  const db = openDaemonDatabase(":memory:");
  const now = new Date().toISOString();
  const insertBot = (id: string, isMaster: number) =>
    db.prepare(
      `INSERT INTO bots (id, name, role, persona_path, memory_path, is_master, runtime_type, created_at, updated_at)
       VALUES (?, ?, 't', '', '', ?, 'claude-sdk', ?, ?)`
    ).run(id, id, isMaster, now, now);
  insertBot("m_master", 1);
  insertBot("m_impl", 0);
  insertBot("m_other", 0);

  db.prepare(`INSERT INTO channels (id, type, name, master_bot_id, created_at, updated_at) VALUES ('ch_grp', 'group', 'G', 'm_master', ?, ?)`).run(now, now);

  const store = new FormationStore(db);
  const f = store.createFormation({
    channelId: "ch_grp",
    template: "pincer",
    title: "Pincer demo",
    goal: "usage test",
    status: "active",
    orchestratorMode: "auto",
    createdByBotId: "m_master",
  });
  const m1 = store.insertMember({
    formationId: f.id, role: "implementer", step: 1, botId: "m_impl",
    dispatchType: "send_to_bot", targetChannelId: "ch_exec_1", runtimeType: "claude-sdk",
    model: "claude-sonnet-5-6", status: "completed",
  });
  void m1;
  // Member 2 not yet dispatched -> target_channel_id null, should contribute 0
  store.insertMember({
    formationId: f.id, role: "implementer", step: 1, botId: "m_other",
    dispatchType: "send_to_bot", targetChannelId: undefined, runtimeType: "claude-sdk",
    status: "pending",
  });

  const insertUsage = (msgId: string, chId: string, model: string, input: number, output: number, cost: number | null, at: string) => {
    db.prepare(
      `INSERT INTO token_usage (message_id, event_key, channel_id, bot_id, runtime, model, input, output, cached, cache_write, reported_cost_usd, aggregated, at)
       VALUES (?, 'k', ?, 'm_impl', 'claude-sdk', ?, ?, ?, 0, 0, ?, 0, ?)`
    ).run(msgId, chId, model, input, output, cost, at);
  };
  // Today row in member channel (Claude model trusts reported cost)
  const nowIso = new Date().toISOString();
  insertUsage("u1", "ch_exec_1", "claude-sonnet-5-6", 1000, 200, 0.25, nowIso);
  // Yesterday row in member channel
  insertUsage("u2", "ch_exec_1", "claude-sonnet-5-6", 500, 100, 0.1, "2020-01-01T00:00:00.000Z");
  // Unrelated channel (must NOT be included in formation totals, but IS in global usage-summary)
  insertUsage("u3", "ch_unrelated", "claude-sonnet-5-6", 9999, 1, 3.5, nowIso);

  const pricing = new ModelPricingService({ dataDir: "", disableNetworkSync: true });

  function run(
    method: string,
    pathname: string,
    flags: { local?: boolean; trusted?: boolean } = { local: opts?.local ?? true, trusted: opts?.trusted ?? true }
  ) {
    let status = 0;
    let body: Record<string, unknown> | undefined;
    const ctx = {
      db,
      dataDir: "",
      pricingService: pricing,
      localRequest: () => flags.local !== false,
      isTrustedLocalOrigin: () => flags.trusted !== false,
      sendJson: (_res: http.ServerResponse, code: number, payload: unknown) => {
        status = code;
        body = payload as Record<string, unknown>;
      },
      settingsStore: {
        getSettings: () => ({
          swarm: { budgetEnabled: opts?.budgetEnabled ?? true, budgetLimitUsd: opts?.budgetLimitUsd ?? 10 },
        }),
      },
    } as unknown as AlmaRouteContext;
    return handleSwarmRoute(ctx, { method, headers: {} } as http.IncomingMessage, {} as http.ServerResponse, new URL("http://127.0.0.1"), pathname)
      .then((handled) => ({ handled, status, body }));
  }

  return { db, f, run };
}

describe("GET /api/v1/swarm/formations/:id/usage", () => {
  it("returns 403 when request is not local OR origin is not trusted", async () => {
    const { f, run } = setup();
    for (const flags of [{ local: false, trusted: true }, { local: true, trusted: false }, { local: false, trusted: false }]) {
      const r = await run("GET", `/api/v1/swarm/formations/${f.id}/usage`, flags);
      expect(r.handled).toBe(true);
      expect(r.status).toBe(403);
    }
  });

  it("returns 404 for unknown formation id and 405 for non-GET", async () => {
    const { run } = setup();
    const notFound = await run("GET", "/api/v1/swarm/formations/fmt_does_not_exist/usage");
    expect(notFound.handled).toBe(true);
    expect(notFound.status).toBe(404);
    expect(notFound.body?.code).toBe("collab.formationNotFound");

    const badMethod = await run("POST", "/api/v1/swarm/formations/anything/usage");
    expect(badMethod.status).toBe(405);
  });

  it("aggregates member token_usage by target_channel_id and shares exact budget fields with /usage-summary", async () => {
    const { f, run } = setup({ budgetEnabled: true, budgetLimitUsd: 10 });
    const r = await run("GET", `/api/v1/swarm/formations/${f.id}/usage`);
    expect(r.status).toBe(200);
    const body = r.body as Record<string, unknown>;
    expect(body.formation_id).toBe(f.id);
    expect(body.attributed_channel_count).toBe(1); // only dispatched member has target_channel_id

    const totals = body.totals as { inputTokens: number; outputTokens: number; costUsd: number };
    expect(totals.inputTokens).toBe(1500); // 1000 + 500 (today + yesterday), excludes unrelated 9999
    expect(totals.outputTokens).toBe(300);
    expect(totals.costUsd).toBeCloseTo(0.35, 4);

    const today = body.today as { inputTokens: number; costUsd: number };
    expect(today.inputTokens).toBe(1000);
    expect(today.costUsd).toBeCloseTo(0.25, 4);

    const summary = await run("GET", "/api/v1/swarm/usage-summary");
    const budget = body.budget as Record<string, unknown>;
    // Global budget summary counts all channels today: 0.25 (member) + 3.5 (unrelated) = 3.75
    expect(budget).toEqual({
      period: "today",
      spentUsd: summary.body?.spentUsd,
      limitUsd: summary.body?.limitUsd,
      tripped: summary.body?.tripped,
      ratio: summary.body?.ratio,
    });
    expect(budget.spentUsd).toBeCloseTo(3.75, 4);

    const byMember = body.by_member as Array<{ target_channel_id: string | null; usage: { inputTokens: number } }>;
    expect(byMember).toHaveLength(2);
    expect(byMember.find((m) => m.target_channel_id === "ch_exec_1")!.usage.inputTokens).toBe(1500);
    expect(byMember.find((m) => m.target_channel_id === null)!.usage.inputTokens).toBe(0);
  });
});
