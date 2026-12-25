import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CHROME_RELAY_ALLOWED_CDP_METHODS } from "@haoagent/shared";
import { openDaemonDatabase } from "../db/schema.js";
import { UserHooksRunner, validateHookRules } from "./user-hooks.js";
import { AfterTurnPipeline } from "./after-turn-pipeline.js";
import { slugifySkillName, writeSkillCandidateFile } from "../routes/skill-candidates.js";
import { PlanWeaveStore, validatePlanDag } from "./plan-weave.js";
import { McpOAuthManager } from "./mcp-oauth-manager.js";
import { ImGatewayManager } from "../gateways/gateway-manager.js";
import { TelegramGatewayAdapter } from "../gateways/telegram-adapter.js";
import { FeishuGatewayAdapter } from "../gateways/feishu-adapter.js";
import { ChromeRelayHub } from "./chrome-relay.js";
import { RearviewLedger } from "./rearview-ledger.js";
import { buildFormationInstructions, SwarmStallSentinel, validateFormationChoice } from "./swarm-guard.js";
import { createDaemonReferenceResolver } from "./reference-resolver.js";
import { SettingsStore } from "./settings-store.js";
import { OutboundSecretGuard } from "./outbound-secret-guard.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-alma-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("P1 UserHooksRunner enhancements", () => {
  it("validates hook rules and persists global rules atomically", () => {
    expect(validateHookRules("bad").ok).toBe(false);
    expect(validateHookRules([{ event: "unknown", command: "echo" }]).ok).toBe(false);
    expect(validateHookRules([{ event: "turn.completed", command: "  " }]).ok).toBe(false);

    const dir = makeTmpDir();
    const hooksFile = path.join(dir, "hooks.json");
    const runner = new UserHooksRunner({ globalHooksPath: hooksFile, trustedWorkspaces: [dir] });
    expect(runner.isWorkspaceTrusted(dir)).toBe(true);
    expect(runner.untrustWorkspace(dir)).toBe(true);
    expect(runner.isWorkspaceTrusted(dir)).toBe(false);

    runner.saveGlobalRules([{ event: "turn.completed", command: process.execPath, args: ["-e", "process.exit(0)"], enabled: true }]);
    expect(fs.existsSync(hooksFile)).toBe(true);
    expect(runner.listGlobalRules()).toHaveLength(1);
  });
});

describe("P2 AfterTurnPipeline persistence & skill file writer", () => {
  it("persists briefs and skill candidates in SQLite", async () => {
    const db = openDaemonDatabase(":memory:");
    const p1 = new AfterTurnPipeline({
      db,
      toolCallThreshold: 2,
      summarize: async () => "Quick test brief",
      extractSkill: async () => ({
        name: "My Test Skill!",
        description: "Reusable workflow",
        markdown: "# My Test Skill\n\nSteps here.",
      }),
    });
    const out = await p1.processTurn({
      channelId: "ch_1",
      botId: "maomao",
      userPrompt: "do stuff",
      reply: "done",
      toolCallsInTurn: 2,
    });
    expect(out.brief?.summary).toBe("Quick test brief");
    expect(out.candidate?.name).toBe("My Test Skill!");

    const p2 = new AfterTurnPipeline({ db });
    expect(p2.getBrief("ch_1")?.summary).toBe("Quick test brief");
    expect(p2.listCandidates("pending")).toHaveLength(1);
    p2.resolveCandidate(out.candidate!.id, "dismissed");
    expect(new AfterTurnPipeline({ db }).listCandidates("pending")).toHaveLength(0);
    db.close();
  });

  it("slugifies names safely and handles suffix collisions", () => {
    expect(slugifySkillName("../../Evil Skill!")).toBe("evil-skill");
    const botDir = makeTmpDir();
    const first = writeSkillCandidateFile({
      botDir,
      name: "helper",
      description: "d1",
      markdown: "body 1",
      collisionPolicy: "suffix",
    });
    const second = writeSkillCandidateFile({
      botDir,
      name: "helper",
      description: "d2",
      markdown: "body 2",
      collisionPolicy: "suffix",
    });
    expect(first).not.toBe(second);
    expect(fs.readFileSync(first, "utf8")).toContain("---");
    expect(fs.existsSync(path.join(botDir, ".claude", "skills", "helper"))).toBe(true);
  });
});

describe("P3 PlanWeaveStore validation & safety", () => {
  it("rejects unpaired review blocks and corrupted state JSON", () => {
    const err = validatePlanDag({
      title: "Bad",
      maxReviewCycles: 1,
      blocks: [{ id: "rev-1", taskId: "t1", kind: "review", title: "Review", dependsOn: [] }],
    });
    expect(err).toContain("no paired implementation block");

    const ws = makeTmpDir();
    const planDir = path.join(ws, ".haoagent", "plan");
    fs.mkdirSync(planDir, { recursive: true });
    fs.writeFileSync(path.join(planDir, "plan.json"), "{broken", "utf8");
    fs.writeFileSync(path.join(planDir, "state.json"), "{broken", "utf8");
    expect(() => new PlanWeaveStore(ws).getStatus()).toThrow(/Corrupted plan files/);
    expect(() => new PlanWeaveStore(ws).readReport("../secret")).toThrow(/Invalid block id/);
  });
});

describe("P4 McpOAuthManager token exchange & refresh", () => {
  it("exchanges authorization code and refreshes expired token", async () => {
    const db = openDaemonDatabase(":memory:");
    let nowMs = 1_700_000_000_000;
    const mgr = new McpOAuthManager(db, { now: () => nowMs });
    const pending = mgr.beginAuthorization({
      serverName: "remote-mcp",
      authorizationEndpoint: "https://auth.example.com/authorize",
      tokenEndpoint: "https://auth.example.com/token",
      clientId: "cid",
      redirectUri: "http://127.0.0.1:18790/api/v1/mcp/oauth/callback",
    });

    const mockExchange: typeof fetch = async () =>
      new Response(
        JSON.stringify({ access_token: "acc-1", refresh_token: "ref-1", expires_in: 120 }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    const exchanged = await mgr.completeAuthorization(pending, "code-123", mockExchange);
    expect(exchanged.ok).toBe(true);
    expect(await mgr.ensureFreshToken("remote-mcp")).toBe("acc-1");

    nowMs += 90_000;
    const mockRefresh: typeof fetch = async () =>
      new Response(
        JSON.stringify({ access_token: "acc-2", expires_in: 3600 }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    const fresh = await mgr.ensureFreshToken("remote-mcp", { fetchImpl: mockRefresh });
    expect(fresh).toBe("acc-2");
    expect(mgr.getStatus("remote-mcp").authorized).toBe(true);

    nowMs += 4_000_000;
    const invalidGrant: typeof fetch = async () =>
      new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    const failed = await mgr.refreshToken("remote-mcp", { fetchImpl: invalidGrant });
    expect(failed.ok).toBe(false);
    expect(mgr.getToken("remote-mcp")).toBeNull();
    db.close();
  });
});

describe("P5 IM Gateways", () => {
  it("supports mapping CRUD and Telegram inbound/callback handling", async () => {
    const db = openDaemonDatabase(":memory:");
    const guard = new OutboundSecretGuard();
    const manager = new ImGatewayManager(db, guard);
    const mapping = manager.bindChannel("telegram", "12345", "maomao", "ch_1");
    expect(manager.listAllMappings()).toHaveLength(1);
    expect(manager.deleteMapping(mapping.id)).toBe(true);
    expect(manager.listAllMappings()).toHaveLength(0);

    let savedOffset = 0;
    const inbound: string[] = [];
    const decisions: Array<{ approvalId: string; decision: string }> = [];
    const tg = new TelegramGatewayAdapter({
      botToken: "SECRET_TOKEN_XYZ",
      enablePolling: false,
      saveOffset: (o) => { savedOffset = o; },
      onInboundMessage: (ev) => { inbound.push(ev.text); },
      onApprovalDecision: async (ev) => {
        decisions.push({ approvalId: ev.approvalId, decision: ev.decision });
        return { ok: true, message: "Approved" };
      },
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, result: { message_id: 9 } })),
    });
    await tg.processUpdate({
      update_id: 10,
      message: { message_id: 1, chat: { id: 999 }, text: "hello bot" },
    });
    await tg.processUpdate({
      update_id: 11,
      callback_query: { id: "cb1", data: "apr:allow:apr_1", message: { message_id: 5, chat: { id: 999 } } },
    });
    expect(savedOffset).toBe(12);
    expect(inbound).toEqual(["hello bot"]);
    expect(decisions).toEqual([{ approvalId: "apr_1", decision: "allow" }]);

    const feishuPayloads: string[] = [];
    const feishu = new FeishuGatewayAdapter({
      appId: "app_1",
      appSecret: "sec_1",
      fetchImpl: async (url, init) => {
        const s = String(url);
        if (s.includes("tenant_access_token")) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: "tt_1", expire: 3600 }));
        }
        feishuPayloads.push(String(init?.body ?? ""));
        return new Response(JSON.stringify({ code: 0, data: { message_id: "om_1" } }));
      },
    });
    await feishu.sendApprovalCard("oc_1", { approvalId: "apr_1", summary: "Run ls" });
    const feishuBody = JSON.parse(feishuPayloads[0]) as {
      msg_type: string;
      receive_id: string;
      content: string;
    };
    expect(feishuBody.msg_type).toBe("interactive");
    expect(feishuBody.receive_id).toBe("oc_1");
    expect(feishuBody.content).toContain('"tag":"action"');
    expect(feishuBody.content).toContain('"approvalId":"apr_1"');
    expect(feishuBody.content).toContain('"decision":"allow"');
    expect(feishuBody.content).toContain('"decision":"deny"');
    db.close();
  });
});

describe("P6 Chrome Relay token rotation & CDP allowlist sync", () => {
  it("rotates token and disconnects stale socket", () => {
    const hub = new ChromeRelayHub({ token: "old-token" });
    let closed = false;
    hub.attach({ send: () => {}, close: () => { closed = true; } });
    expect(hub.isConnected()).toBe(true);
    const next = hub.rotateToken();
    expect(next).not.toBe("old-token");
    expect(closed).toBe(true);
    expect(hub.isConnected()).toBe(false);
    expect(hub.verifyToken("old-token")).toBe(false);
    expect(hub.verifyToken(next)).toBe(true);
  });

  it("keeps Chrome extension ALLOWED_CDP_METHODS synced with action-executor.ts", () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
    const extPath = path.join(repoRoot, "packages/chrome-extension/background.js");
    const execPath = path.join(repoRoot, "apps/desktop/src/browser/action-executor.ts");
    const extSrc = fs.readFileSync(extPath, "utf8");
    const execSrc = fs.readFileSync(execPath, "utf8");
    const allowSet = new Set<string>(CHROME_RELAY_ALLOWED_CDP_METHODS);

    for (const method of allowSet) {
      expect(extSrc).toContain(`"${method}"`);
    }
    const usedMatches = [...execSrc.matchAll(/session\.send\(\s*"([^"]+)"/g)].map((m) => m[1]);
    expect(usedMatches.length).toBeGreaterThan(0);
    for (const used of usedMatches) {
      expect(allowSet.has(used)).toBe(true);
    }
  });
});

describe("P7 Reference resolver strips secrets", () => {
  it("resolves mcp servers without headers/env/oauth secrets and returns null on missing", () => {
    const db = openDaemonDatabase(":memory:");
    const settingsStore = new SettingsStore(db);
    settingsStore.createMcpServer({
      name: "secret-mcp",
      transport: "http",
      url: "https://mcp.example.com",
      headers: { Authorization: "Bearer TOP_SECRET" },
      oauth: { enabled: true, clientId: "cid", clientSecret: "OAUTH_SECRET" },
      description: "Test",
      enabled: true,
    });
    const resolver = createDaemonReferenceResolver({
      db,
      dataDir: makeTmpDir(),
      botRegistry: { getBot: () => null } as never,
      collabEngine: { getChannel: () => null, listChannels: () => [] } as never,
      settingsStore,
      listProjects: () => [],
    });
    const card = resolver.resolve("mcp", "secret-mcp", true);
    expect(card?.missing).toBe(false);
    const serialized = JSON.stringify(card);
    expect(serialized).not.toContain("TOP_SECRET");
    expect(serialized).not.toContain("OAUTH_SECRET");
    expect(resolver.resolve("bot", "nonexistent", false)).toBeNull();
    db.close();
  });
});

describe("P8 Rearview structured export & filtering", () => {
  it("strips localChannelId and rejects invalid months", () => {
    const ledger = new RearviewLedger(makeTmpDir());
    const r1 = ledger.startRun("ch_secret");
    ledger.recordWaypoint(r1, "turn");
    ledger.recordWaypoint(r1, "mcp");
    ledger.setOutcome(r1, "✓");
    ledger.commitRun(r1, new Date("2026-12-25T00:00:00Z"));

    const entries = ledger.exportRecentEntries({ month: "2026-12", waypoint: "mcp", outcome: "✓" });
    expect(entries).toHaveLength(1);
    expect(JSON.stringify(entries)).not.toContain("ch_secret");
    expect(() => ledger.exportRecentEntries({ month: "../etc" })).toThrow(/Invalid month/);
  });
});

describe("P9 Swarm Guard formations & dynamic options", () => {
  it("enforces heterogeneous review requirement and updates sentinel options", () => {
    expect(validateFormationChoice("relay", { hasHeterogeneousReviewer: false }).ok).toBe(true);
    expect(validateFormationChoice("pincer", { hasHeterogeneousReviewer: false }).ok).toBe(false);
    expect(validateFormationChoice("pincer", { hasHeterogeneousReviewer: true }).ok).toBe(true);
    expect(buildFormationInstructions("pincer")).toContain("create_worktree");

    const sentinel = new SwarmStallSentinel({ stallThresholdMs: 60_000 });
    sentinel.setOptions({ stallThresholdMs: 1_000, cooldownMs: 1_000, maxWakes: 2 });
    expect(sentinel.evaluate("g1", { anyBusy: false, pendingDeliveries: 0, hasOpenWork: true }, 0).shouldWake).toBe(false);
    expect(sentinel.evaluate("g1", { anyBusy: false, pendingDeliveries: 0, hasOpenWork: true }, 2_000).shouldWake).toBe(true);
  });
});
