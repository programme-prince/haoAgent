import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { USER_MEMORY_SCOPE, botMemoryScope } from "@haoagent/shared";
import { FULL_MASK_PLACEHOLDER } from "@haoagent/memory";
import { startDaemonServer, type DaemonInstance } from "./server.js";

describe("Privacy Memory Vault & MCP Authorization E2E", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-priv-e2e-"));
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

  it("intercepts sensitive bot writes into global encrypted candidates and enforces ApprovalHub grants", async () => {
    const bot = daemon.botRegistry.createBot({
      id: "resume_bot",
      name: "ResumeBot",
      role: "assistant",
      persona: "",
      avatar: "",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      isMaster: false,
      extraMcpServers: [],
      approvalPolicy: "auto-safe",
    });
    const channelId = `ch_dm_${bot.id}`;
    daemon.collabEngine.listChannels();

    const ctx = {
      botId: bot.id,
      channelId,
      traceId: "tr_priv_1",
      hopDepth: 0,
      issuedAt: Date.now(),
    };

    // 1. Bot tries to save phone number into bot scope -> intercepted & converted into global private candidate
    const intercepted = await daemon.collabEngine.saveFact(ctx, {
      text: "用户手机号：13812345678",
      category: "identity",
      scope: "bot",
    });
    expect("interceptedAsPrivateCandidate" in intercepted).toBe(true);
    if ("interceptedAsPrivateCandidate" in intercepted) {
      expect(intercepted.candidate.scope).toBe(USER_MEMORY_SCOPE);
      expect(intercepted.candidate.suggestedPrivate).toBe(true);
      expect(intercepted.candidate.privateLabel).toBe("手机号");
      expect(intercepted.candidate.text).toBe(FULL_MASK_PLACEHOLDER);
    }

    // Nothing saved in bot scope or normal user facts
    expect(daemon.memoryStore.listFacts(botMemoryScope(bot.id))).toHaveLength(0);
    expect(daemon.memoryStore.listFacts(USER_MEMORY_SCOPE)).toHaveLength(0);

    // 2. User confirms candidate via REST API -> saved into global encrypted privacy vault
    const snapBefore = await fetch(`${daemon.baseUrl}/api/v1/memory?scope=user`).then((r) => r.json());
    expect(snapBefore.candidates).toHaveLength(1);
    const candId = snapBefore.candidates[0].id as string;

    const revealedCand = await fetch(
      `${daemon.baseUrl}/api/v1/memory/candidates/${candId}/reveal`,
      { method: "POST" }
    ).then((r) => r.json());
    expect(revealedCand.text).toBe("用户手机号：13812345678");

    const resolved = await fetch(`${daemon.baseUrl}/api/v1/memory/candidates/${candId}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "user", accept: true, asPrivate: true }),
    }).then((r) => r.json());
    expect(resolved.resolved).toBe(true);
    expect(resolved.fact.isPrivate).toBe(true);
    expect(resolved.fact.text).toBe(FULL_MASK_PLACEHOLDER);
    const phoneFactId = resolved.fact.id as string;

    // Also add a second private fact (email) via REST API
    const emailRes = await fetch(`${daemon.baseUrl}/api/v1/memory/facts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: "user",
        text: "个人邮箱：hello@example.com",
        category: "identity",
        isPrivate: true,
        privateLabel: "个人邮箱",
      }),
    }).then((r) => r.json());
    const emailFactId = emailRes.fact.id as string;

    // 3. Normal MCP list_facts and search_memories MUST NOT return private facts
    const listed = await daemon.collabEngine.listFacts(ctx, { scope: "all" });
    expect(listed).toHaveLength(0);
    const searched = await daemon.collabEngine.searchMemories(ctx, { query: "13812345678" });
    expect(searched).toHaveLength(0);

    // 4. Bot requests private memory -> triggers ApprovalHub card -> user selectively grants ONLY phone for session
    const reqPromise = daemon.collabEngine.requestPrivateMemory(ctx, {
      reason: "用于撰写简历的联系方式",
      labels: ["手机号", "个人邮箱"],
    });

    const pending = daemon.approvalHub.listPending();
    expect(pending).toHaveLength(1);
    expect(pending[0].actionType).toBe("private_memory");
    expect(pending[0].summary).toBe("用于撰写简历的联系方式");
    const detailCandidates = pending[0].detail.candidates as Array<{ id: string; privateLabel: string }>;
    expect(detailCandidates.map((c) => c.id)).toEqual(expect.arrayContaining([phoneFactId, emailFactId]));
    // Approval detail must never expose plaintext
    expect(JSON.stringify(pending[0].detail)).not.toContain("13812345678");
    expect(JSON.stringify(pending[0].detail)).not.toContain("hello@example.com");

    await daemon.approvalHub.decide(
      pending[0].id,
      "allow",
      "desktop",
      JSON.stringify({ selectedFactIds: [phoneFactId], grantMode: "session", ttlMinutes: 30 })
    );

    const grantedResult = await reqPromise;
    expect(grantedResult.granted).toBe(true);
    expect(grantedResult.grant_mode).toBe("session");
    expect(grantedResult.items).toEqual([
      { id: phoneFactId, label: "手机号", content: "用户手机号：13812345678" },
    ]);

    // 5. Subsequent call for phone within the same (channel, bot) session succeeds immediately without re-prompting
    const cachedResult = await daemon.collabEngine.requestPrivateMemory(ctx, {
      reason: "再次核对简历手机号",
      labels: ["手机号"],
    });
    expect(cachedResult.granted).toBe(true);
    expect(daemon.approvalHub.listPending()).toHaveLength(0);

    // 6. Resetting the channel session revokes active privacy grants automatically
    daemon.collabEngine.resetChannelSession(channelId, { botId: bot.id });
    const grantsAfterReset = await fetch(
      `${daemon.baseUrl}/api/v1/memory/privacy/grants?channelId=${encodeURIComponent(channelId)}&botId=${encodeURIComponent(bot.id)}`
    ).then((r) => r.json());
    expect(grantsAfterReset.grants).toHaveLength(0);

    // 7. Next request triggers approval again -> user denies
    const deniedPromise = daemon.collabEngine.requestPrivateMemory(ctx, {
      reason: "再次请求手机号",
      labels: ["手机号"],
    });
    const pending2 = daemon.approvalHub.listPending();
    expect(pending2).toHaveLength(1);
    await daemon.approvalHub.decide(pending2[0].id, "deny", "desktop", "拒绝");
    const deniedResult = await deniedPromise;
    expect(deniedResult.granted).toBe(false);
    expect(deniedResult.items).toEqual([]);

    // 8. Audit trail recorded allowed, revoked, and denied decisions
    const auditRes = await fetch(`${daemon.baseUrl}/api/v1/memory/privacy/audit?limit=20`).then((r) =>
      r.json()
    );
    const decisions = (auditRes.entries as Array<{ decision: string }>).map((e) => e.decision);
    expect(decisions).toEqual(expect.arrayContaining(["allowed", "revoked", "denied"]));
  });
});
