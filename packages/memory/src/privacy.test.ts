import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { USER_MEMORY_SCOPE, botMemoryScope } from "@haoagent/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FULL_MASK_PLACEHOLDER,
  MemoryPrivacyVault,
  detectSensitiveMemory,
  inferPrivacyLabel,
  isEncryptedPayload,
  redactSensitiveText,
} from "./privacy.js";
import { BotMemoryStore } from "./store.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as {
  DatabaseSync: new (location: string) => DatabaseSyncType;
};

describe("MemoryPrivacyVault & BotMemoryStore privacy isolation", () => {
  let tmpDir: string;
  let db: DatabaseSyncType;
  let vault: MemoryPrivacyVault;
  let store: BotMemoryStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-priv-"));
    db = new DatabaseSync(":memory:");
    vault = new MemoryPrivacyVault({ key: crypto.randomBytes(32), mode: "safeStorage" });
    store = new BotMemoryStore({
      db,
      dataDir: tmpDir,
      privacyVault: vault,
      resolveMemoryPath: (botId) => path.join(tmpDir, botId, "MEMORY.md"),
      dshMemoryPath: path.join(tmpDir, "memory_custom.json"),
    });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("encrypts private facts with AES-256-GCM at rest and returns full-masked text in snapshot", async () => {
    const phone = "我的手机号是 13812345678";
    const saved = await store.saveFact(USER_MEMORY_SCOPE, {
      text: phone,
      category: "identity",
      isPrivate: true,
      privateLabel: "手机号",
    });

    expect(saved.isPrivate).toBe(true);
    expect(saved.privateLabel).toBe("手机号");
    expect(saved.text).toBe(FULL_MASK_PLACEHOLDER);
    expect(saved.masked).toBe(true);
    expect(saved.proactive).toBe(false);
    expect(saved.alwaysInject).toBe(false);

    // Raw DB must store ciphertext, never plaintext
    const rawRow = db
      .prepare("SELECT text, tokenized_content FROM memory_facts WHERE id = ?")
      .get(saved.id) as { text: string; tokenized_content: string };
    expect(isEncryptedPayload(rawRow.text)).toBe(true);
    expect(rawRow.text).not.toContain("13812345678");
    expect(rawRow.tokenized_content).toBe("");

    // FTS index must not contain private fact
    const ftsRow = db
      .prepare("SELECT * FROM memory_fts_v2 WHERE entity_id = ?")
      .get(saved.id);
    expect(ftsRow).toBeUndefined();

    // Snapshot returns masked text, reveal decrypts plaintext on demand
    const snap = store.getSnapshot(USER_MEMORY_SCOPE);
    expect(snap.counts.privateFacts).toBe(1);
    expect(snap.counts.facts).toBe(0);
    expect(snap.facts[0].text).toBe(FULL_MASK_PLACEHOLDER);
    expect(snap.vaultStatus).toEqual({ unlocked: true, encryptionMode: "safeStorage" });

    const revealed = store.revealPrivateFact(saved.id);
    expect(revealed?.text).toBe(phone);
    expect(revealed?.privateLabel).toBe("手机号");
  });

  it("enforces global-only privacy scope and migrates bot facts into global privacy on privatize", async () => {
    await expect(
      store.saveFact(botMemoryScope("bot_a"), {
        text: "邮箱 alice@example.com",
        category: "general",
        isPrivate: true,
      })
    ).rejects.toThrow("全局个人记忆");

    const botFact = await store.saveFact(botMemoryScope("bot_a"), {
      text: "邮箱：alice@example.com",
      category: "general",
    });

    const migrated = store.setFactPrivacy(botMemoryScope("bot_a"), botFact.id, {
      isPrivate: true,
      privateLabel: "个人邮箱",
    });
    expect(migrated?.scope).toBe(USER_MEMORY_SCOPE);
    expect(migrated?.isPrivate).toBe(true);
    expect(migrated?.text).toBe(FULL_MASK_PLACEHOLDER);

    // Gone from bot scope, present in global scope
    expect(store.getSnapshot(botMemoryScope("bot_a")).facts).toHaveLength(0);
    expect(store.getSnapshot(USER_MEMORY_SCOPE).counts.privateFacts).toBe(1);

    // History for migrated fact must be redacted (no plaintext left behind)
    const allHistory = db.prepare("SELECT fact_json FROM memory_history").all() as Array<{
      fact_json: string | null;
    }>;
    for (const h of allHistory) {
      expect(h.fact_json ?? "").not.toContain("alice@example.com");
    }
  });

  it("isolates private facts from search, injection plaintext, markdown/json export, and agent edits/deletes", async () => {
    await store.saveFact(USER_MEMORY_SCOPE, {
      text: "用户是前端架构师",
      category: "identity",
      alwaysInject: true,
    });
    const priv = await store.saveFact(USER_MEMORY_SCOPE, {
      text: "个人邮箱：secret.user@example.com",
      category: "identity",
      isPrivate: true,
      privateLabel: "个人邮箱",
    });

    const scopes = store.resolveTargetScopes("bot_a", "all");
    expect(store.listFactsAcrossScopes(scopes).map((f) => f.id)).not.toContain(priv.id);

    const searchHits = await store.searchMemories(scopes, { query: "secret.user@example.com" });
    expect(searchHits).toHaveLength(0);

    // Injection in resume/inventory mode exposes only label metadata, zero plaintext
    const injected = await store.buildInjectionContext({
      botId: "bot_a",
      query: "帮我写一份简历",
    });
    expect(injected.inventoryMode).toBe(true);
    expect(injected.text).toContain("个人邮箱");
    expect(injected.text).toContain("request_private_memory");
    expect(injected.text).not.toContain("secret.user@example.com");

    // Markdown & default JSON export never include private plaintext
    expect(store.exportMarkdown(USER_MEMORY_SCOPE)).not.toContain("secret.user@example.com");
    expect(JSON.stringify(store.exportBackup(USER_MEMORY_SCOPE))).not.toContain(
      "secret.user@example.com"
    );

    // Agent-level edit/delete/forget rejected by default
    await expect(
      store.editFact(USER_MEMORY_SCOPE, { id: priv.id, text: "tampered" })
    ).rejects.toThrow();
    expect(() => store.deleteFact(USER_MEMORY_SCOPE, { id: priv.id })).toThrow();
    const forgot = await store.forgetMemory("bot_a", { id: priv.id, scope: "all" });
    expect(forgot.removed).toBe(false);

    // UI-level edit with allowPrivate succeeds & re-encrypts
    const edited = await store.editFact(
      USER_MEMORY_SCOPE,
      { id: priv.id, text: "个人邮箱：new.secret@example.com", privateLabel: "工作邮箱" },
      { allowPrivate: true }
    );
    expect(edited?.text).toBe(FULL_MASK_PLACEHOLDER);
    expect(edited?.privateLabel).toBe("工作邮箱");
    expect(store.revealPrivateFact(priv.id)?.text).toBe("个人邮箱：new.secret@example.com");

    // Unprivatize restores plaintext to original category
    const restored = store.setFactPrivacy(USER_MEMORY_SCOPE, priv.id, { isPrivate: false });
    expect(restored?.isPrivate).toBeUndefined();
    expect(restored?.category).toBe("identity");
    expect(restored?.text).toBe("个人邮箱：new.secret@example.com");
  });

  it("encrypts suggestedPrivate candidates and resolves them directly into the global privacy vault", async () => {
    expect(detectSensitiveMemory("电话 13900001111")).toMatchObject({
      sensitive: true,
      label: "手机号",
    });
    expect(inferPrivacyLabel("护照号：E12345678")).toBe("护照号");

    const cand = store.addCandidate(botMemoryScope("bot_x"), {
      text: "手机号 13900001111",
      category: "identity",
      suggestedPrivate: true,
      privateLabel: "手机号",
    });

    // Forced into global user scope and masked
    expect(cand.scope).toBe(USER_MEMORY_SCOPE);
    expect(cand.text).toBe(FULL_MASK_PLACEHOLDER);
    expect(cand.suggestedPrivate).toBe(true);

    // Encrypted at rest in memory_candidates
    const rawCand = db
      .prepare("SELECT text FROM memory_candidates WHERE id = ?")
      .get(cand.id) as { text: string };
    expect(isEncryptedPayload(rawCand.text)).toBe(true);
    expect(rawCand.text).not.toContain("13900001111");

    expect(store.revealPrivateCandidate(cand.id)?.text).toBe("手机号 13900001111");

    const resolved = await store.resolveCandidate(USER_MEMORY_SCOPE, cand.id, {
      accept: true,
      asPrivate: true,
    });
    expect(resolved.resolved).toBe(true);
    expect(resolved.fact?.isPrivate).toBe(true);
    expect(resolved.fact?.text).toBe(FULL_MASK_PLACEHOLDER);
    expect(store.revealPrivateFact(resolved.fact!.id)?.text).toBe("手机号 13900001111");
  });

  it("scopes session privacy grants to (channelId, botId) and supports revocation + audit", async () => {
    const priv = await store.saveFact(USER_MEMORY_SCOPE, {
      text: "手机号 13800009999",
      category: "identity",
      isPrivate: true,
      privateLabel: "手机号",
    });

    const grants = store.createPrivacyGrants({
      channelId: "ch_1",
      botId: "bot_a",
      factIds: [priv.id],
      grantMode: "session",
      ttlMinutes: 30,
    });
    expect(grants).toHaveLength(1);

    // Scoped strictly to (ch_1, bot_a)
    expect(store.listActivePrivacyGrants("ch_1", "bot_a")).toHaveLength(1);
    expect(store.listActivePrivacyGrants("ch_1", "bot_b")).toHaveLength(0);
    expect(store.listActivePrivacyGrants("ch_2", "bot_a")).toHaveLength(0);

    const revoked = store.revokePrivacyGrants({ channelId: "ch_1", botId: "bot_a" });
    expect(revoked).toBe(1);
    expect(store.listActivePrivacyGrants("ch_1", "bot_a")).toHaveLength(0);

    const audit = store.listPrivacyAudit(10);
    expect(audit.some((e) => e.decision === "revoked")).toBe(true);
  });

  it("redacts sensitive patterns cleanly in free-form conversation text", () => {
    const raw =
      "我本科在复旦，手机号是 13812345678，邮箱 alice@example.com，API Key 是 sk-abcdefghijklmnopqrstuvwxyz123456";
    const result = redactSensitiveText(raw);
    expect(result.redacted).toBe(true);
    expect(result.matchedLabels).toEqual(expect.arrayContaining(["手机号", "个人邮箱", "密钥/密码"]));
    expect(result.text).toContain("复旦");
    expect(result.text).toContain("[已脱敏:手机号]");
    expect(result.text).toContain("[已脱敏:个人邮箱]");
    expect(result.text).toContain("[已脱敏:密钥/密码]");
    expect(result.text).not.toContain("13812345678");
    expect(result.text).not.toContain("alice@example.com");
    expect(result.text).not.toContain("sk-abcdefghijklmnopqrstuvwxyz123456");

    const clean = redactSensitiveText("我本科在复旦大学计算机系毕业");
    expect(clean.redacted).toBe(false);
    expect(clean.text).toBe("我本科在复旦大学计算机系毕业");
  });

  it("redacts email patterns without polynomial backtracking on long dot/dash runs", () => {
    // Same result set as before the bounded-regex change on realistic inputs.
    expect(redactSensitiveText("邮箱 alice@example.com").matchedLabels).toContain("个人邮箱");
    expect(redactSensitiveText("邮箱 carol.roe+tag@sub.example.co.uk").matchedLabels).toContain(
      "个人邮箱"
    );
    expect(detectSensitiveMemory("check a@b.co")).toMatchObject({
      sensitive: true,
      matchedType: "email",
    });

    // Pathological inputs (long `.`/`-` runs shared by both char classes) must
    // complete in linear time instead of hanging the privacy scan. The legacy
    // unbounded regex took ~4s per pass (detect + redact ≈ 8s total on this input).
    const t0 = Date.now();
    const pathological = "a.b.".repeat(20_000);
    expect(detectSensitiveMemory(pathological).sensitive).toBe(false);
    expect(redactSensitiveText(pathological).redacted).toBe(false);
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(1000);
  });
});
