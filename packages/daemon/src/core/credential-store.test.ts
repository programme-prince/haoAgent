import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDaemonDatabase } from "../db/schema.js";
import {
  CREDENTIAL_HKDF_INFO,
  CREDENTIAL_HKDF_SALT,
  CredentialKeyNotReadyError,
  CredentialStore,
} from "./credential-store.js";

function randomKey(): Buffer {
  return crypto.randomBytes(32);
}

describe("CredentialStore", () => {
  let tmpDir: string;
  let dbPath: string;
  let db: DatabaseSync;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-cred-store-"));
    dbPath = path.join(tmpDir, "haoagent.db");
    db = openDaemonDatabase(dbPath);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates code_host_credentials table on fresh and upgraded databases", () => {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'code_host_credentials'")
      .all() as Array<{ name: string }>;
    expect(tables).toHaveLength(1);

    const legacyPath = path.join(tmpDir, "legacy.db");
    const legacyRaw = new DatabaseSync(legacyPath);
    legacyRaw.exec("CREATE TABLE app_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);");
    legacyRaw.close();

    const upgraded = openDaemonDatabase(legacyPath);
    const cols = upgraded
      .prepare("PRAGMA table_info(code_host_credentials)")
      .all() as Array<{ name: string }>;
    const colNames = cols.map((c) => c.name);
    expect(colNames).toEqual([
      "provider",
      "host",
      "login",
      "kind",
      "ciphertext",
      "refresh_ciphertext",
      "expires_at",
      "created_at",
      "updated_at",
    ]);
    upgraded.close();
  });

  it("refuses to save or decrypt before key arrives (never falls back to plaintext)", () => {
    const store = new CredentialStore(db, () => "en-US");
    expect(store.isKeyReady()).toBe(false);
    expect(store.getKeyMode()).toBe("locked");
    expect(store.getDecryptedToken("gitee", "gitee.com")).toBeUndefined();

    expect(() =>
      store.saveCredential("gitee", "gitee.com", "alice", "fake_token_abc1234567890abcdef01")
    ).toThrow(CredentialKeyNotReadyError);
    expect(store.hasStoredCredential("gitee", "gitee.com")).toBe(false);

    // Save with a key, then re-instantiate locked store and verify it refuses to decrypt.
    const key = randomKey();
    store.setKey(key, "safeStorage");
    store.saveCredential("gitee", "gitee.com", "alice", "fake_token_abc1234567890abcdef01");

    const lockedStore = new CredentialStore(db, () => "en-US");
    expect(lockedStore.hasStoredCredential("gitee", "gitee.com")).toBe(true);
    expect(() => lockedStore.getDecryptedToken("gitee", "gitee.com")).toThrow(
      CredentialKeyNotReadyError
    );
  });

  it("round-trips encrypted credentials across reopen with the same master key", () => {
    const key = randomKey();
    const secret = "0123456789abcdef0123456789abcdef";

    const store = new CredentialStore(db);
    store.setKey(key, "safeStorage");
    store.saveCredential("gitee", "Gitee.COM", "alice", secret, "pat");

    const rawRow = db
      .prepare("SELECT provider, host, login, kind, ciphertext FROM code_host_credentials")
      .get() as { provider: string; host: string; login: string; kind: string; ciphertext: string };
    expect(rawRow.provider).toBe("gitee");
    expect(rawRow.host).toBe("gitee.com");
    expect(rawRow.login).toBe("alice");
    expect(rawRow.kind).toBe("pat");
    expect(rawRow.ciphertext).not.toContain(secret);
    expect(Buffer.from(rawRow.ciphertext, "base64").length).toBeGreaterThan(12 + 16);

    db.close();
    db = openDaemonDatabase(dbPath);
    const reopened = new CredentialStore(db);
    reopened.setKey(key, "safeStorage");

    expect(reopened.getDecryptedToken("gitee", "gitee.com")).toEqual({
      token: secret,
      kind: "pat",
      login: "alice",
    });
    expect(reopened.getStorageMeta("gitee", "gitee.com")).toMatchObject({
      login: "alice",
      kind: "pat",
      insecureStorage: false,
    });
  });

  it("updates token for same login and replaces login cleanly on upsert", () => {
    const store = new CredentialStore(db);
    store.setKey(randomKey(), "env");
    expect(store.isInsecureStorage()).toBe(false);

    store.saveCredential("gitee", "gitee.com", "alice", "token_one_1111111111111111111111");
    expect(store.getDecryptedToken("gitee", "gitee.com")?.token).toBe(
      "token_one_1111111111111111111111"
    );

    store.saveCredential("gitee", "gitee.com", "alice", "token_two_2222222222222222222222");
    expect(store.getDecryptedToken("gitee", "gitee.com")).toEqual({
      token: "token_two_2222222222222222222222",
      kind: "pat",
      login: "alice",
    });

    store.saveCredential("gitee", "gitee.com", "bob", "token_bob_3333333333333333333333");
    expect(store.getDecryptedToken("gitee", "gitee.com")).toEqual({
      token: "token_bob_3333333333333333333333",
      kind: "pat",
      login: "bob",
    });

    expect(store.deleteCredential("gitee", "gitee.com")).toBe(true);
    expect(store.deleteCredential("gitee", "gitee.com")).toBe(false);
    expect(store.hasStoredCredential("gitee", "gitee.com")).toBe(false);
  });

  it("marks dev_keyfile as insecureStorage", () => {
    const store = new CredentialStore(db);
    store.setKey(randomKey(), "dev_keyfile");
    store.saveCredential("gitee", "gitee.com", "alice", "fake_dev_token_0000000000000000");

    expect(store.isInsecureStorage()).toBe(true);
    expect(store.getStorageMeta("gitee", "gitee.com")?.insecureStorage).toBe(true);
  });

  it("fails decryption on wrong key, tampered AAD (login), or tampered ciphertext", () => {
    const store = new CredentialStore(db);
    store.setKey(randomKey(), "safeStorage");
    store.saveCredential("gitee", "gitee.com", "alice", "fake_secret_token_aaaaaaaaaaaaaa");

    const wrongKeyStore = new CredentialStore(db);
    wrongKeyStore.setKey(randomKey(), "safeStorage");
    expect(() => wrongKeyStore.getDecryptedToken("gitee", "gitee.com")).toThrow();

    // Tamper AAD binding by changing login directly in SQLite.
    db.prepare("UPDATE code_host_credentials SET login = 'mallory' WHERE provider = 'gitee'").run();
    expect(() => store.getDecryptedToken("gitee", "gitee.com")).toThrow();

    // Restore login, tamper ciphertext byte.
    db.prepare("UPDATE code_host_credentials SET login = 'alice' WHERE provider = 'gitee'").run();
    const row = db
      .prepare("SELECT ciphertext FROM code_host_credentials WHERE provider = 'gitee'")
      .get() as { ciphertext: string };
    const buf = Buffer.from(row.ciphertext, "base64");
    buf[buf.length - 1] ^= 0xff;
    db.prepare("UPDATE code_host_credentials SET ciphertext = ? WHERE provider = 'gitee'").run(
      buf.toString("base64")
    );
    expect(() => store.getDecryptedToken("gitee", "gitee.com")).toThrow();
  });

  it("uses deterministic HKDF constants, rejects invalid key lengths, and rotates keys cleanly", () => {
    expect(CREDENTIAL_HKDF_INFO).toBe("haoagent/code-host-credentials/v1");
    expect(CREDENTIAL_HKDF_SALT.length).toBeGreaterThan(0);

    const store = new CredentialStore(db);
    expect(() => store.setKey(Buffer.alloc(16), "safeStorage")).toThrow();

    const firstKey = randomKey();
    const secondKey = randomKey();
    store.setKey(firstKey, "safeStorage");
    store.saveCredential("gitee", "gitee.com", "alice", "fake_token_before_rotation");

    // Rotating to a different master key discards the previous derived key.
    store.setKey(secondKey, "safeStorage");
    expect(() => store.getDecryptedToken("gitee", "gitee.com")).toThrow();

    // Switching back to the original master key decrypts deterministically.
    store.setKey(firstKey, "safeStorage");
    expect(store.getDecryptedToken("gitee", "gitee.com")?.token).toBe("fake_token_before_rotation");
  });
});
