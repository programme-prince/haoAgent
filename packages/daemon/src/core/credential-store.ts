import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  formatMessage,
  type CodeHostProviderId,
  type ResolvedUiLocale,
} from "@haoagent/shared";
import { CodeHostError } from "./code-hosts/types.js";

export type CredentialKeyMode = "safeStorage" | "dev_keyfile" | "env";
export type CredentialKind = "pat" | "oauth";

export const CREDENTIAL_HKDF_INFO = "haoagent/code-host-credentials/v1";
export const CREDENTIAL_HKDF_SALT = Buffer.from(
  "haoagent-code-host-credentials-salt-v1",
  "utf8"
);
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const DERIVED_KEY_LENGTH = 32;

export class CredentialKeyNotReadyError extends CodeHostError {
  constructor(locale: ResolvedUiLocale = "zh-CN") {
    super(
      "invalid",
      formatMessage("codeHost.credentialKeyNotReady", locale),
      undefined,
      503
    );
    this.name = "CredentialKeyNotReadyError";
  }
}

export interface DecryptedCredential {
  token: string;
  kind: CredentialKind;
  login: string;
}

export interface CredentialStorageMeta {
  login: string;
  kind: CredentialKind;
  insecureStorage: boolean;
  updatedAt: string;
}

function normalizeProviderHost(
  provider: CodeHostProviderId,
  host: string
): { provider: CodeHostProviderId; host: string } {
  const normalizedHost = host.trim().toLowerCase();
  if (!normalizedHost) {
    throw new Error("Credential host must not be empty");
  }
  return { provider, host: normalizedHost };
}

function buildAad(provider: string, host: string, login: string): Buffer {
  return Buffer.from(`${provider}:${host}:${login}`, "utf8");
}

function deriveCredentialKey(masterKey: Buffer): Buffer {
  if (masterKey.length !== DERIVED_KEY_LENGTH) {
    throw new Error("Credential master key must be 32 bytes (256-bit)");
  }
  const derived = crypto.hkdfSync(
    "sha256",
    masterKey,
    CREDENTIAL_HKDF_SALT,
    Buffer.from(CREDENTIAL_HKDF_INFO, "utf8"),
    DERIVED_KEY_LENGTH
  );
  return Buffer.from(derived);
}

/**
 * Encrypted storage for code-host credentials (e.g. Gitee PAT / future OAuth tokens).
 * Uses HKDF-SHA256 to derive a dedicated 32-byte key from the daemon privacy key
 * and AES-256-GCM with AAD bound to `provider:host:login`.
 *
 * Refuses to persist or decrypt while locked (never falls back to plaintext).
 */
export class CredentialStore {
  private derivedKey: Buffer | null = null;
  private mode: CredentialKeyMode | "locked" = "locked";
  private readonly keyListeners = new Set<() => void>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly getLocale: () => ResolvedUiLocale = () => "zh-CN"
  ) {}

  setKey(key: Buffer, mode: CredentialKeyMode): void {
    const nextDerived = deriveCredentialKey(key);
    if (this.derivedKey) {
      this.derivedKey.fill(0);
    }
    this.derivedKey = nextDerived;
    this.mode = mode;
    for (const listener of this.keyListeners) {
      try {
        listener();
      } catch {
        // ignore listener errors during key delivery
      }
    }
  }

  lock(): void {
    if (this.derivedKey) {
      this.derivedKey.fill(0);
    }
    this.derivedKey = null;
    this.mode = "locked";
    for (const listener of this.keyListeners) {
      try {
        listener();
      } catch {
        // ignore listener errors
      }
    }
  }

  onKeyChange(listener: () => void): () => void {
    this.keyListeners.add(listener);
    return () => {
      this.keyListeners.delete(listener);
    };
  }

  isKeyReady(): boolean {
    return this.derivedKey !== null;
  }

  getKeyMode(): CredentialKeyMode | "locked" {
    return this.derivedKey ? this.mode : "locked";
  }

  isInsecureStorage(): boolean {
    return this.derivedKey !== null && this.mode === "dev_keyfile";
  }

  saveCredential(
    provider: CodeHostProviderId,
    host: string,
    login: string,
    token: string,
    kind: CredentialKind = "pat"
  ): void {
    if (!this.derivedKey) {
      throw new CredentialKeyNotReadyError(this.getLocale());
    }
    const target = normalizeProviderHost(provider, host);
    const normalizedLogin = login.trim();
    const normalizedToken = token.trim();
    if (!normalizedLogin) {
      throw new Error("Credential login must not be empty");
    }
    if (!normalizedToken) {
      throw new CodeHostError(
        "invalid",
        formatMessage("codeHost.tokenRequired", this.getLocale()),
        provider,
        400
      );
    }

    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.derivedKey, iv);
    cipher.setAAD(buildAad(target.provider, target.host, normalizedLogin));
    const encrypted = Buffer.concat([
      cipher.update(normalizedToken, "utf8"),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    const payload = Buffer.concat([iv, tag, encrypted]).toString("base64");
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO code_host_credentials
          (provider, host, login, kind, ciphertext, refresh_ciphertext, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)
         ON CONFLICT(provider, host) DO UPDATE SET
           login = excluded.login,
           kind = excluded.kind,
           ciphertext = excluded.ciphertext,
           refresh_ciphertext = NULL,
           expires_at = NULL,
           updated_at = excluded.updated_at`
      )
      .run(target.provider, target.host, normalizedLogin, kind, payload, now, now);
  }

  hasStoredCredential(provider: CodeHostProviderId, host: string): boolean {
    const target = normalizeProviderHost(provider, host);
    const row = this.db
      .prepare(
        "SELECT 1 AS ok FROM code_host_credentials WHERE provider = ? AND host = ? LIMIT 1"
      )
      .get(target.provider, target.host) as { ok?: number } | undefined;
    return Boolean(row?.ok);
  }

  getStorageMeta(
    provider: CodeHostProviderId,
    host: string
  ): CredentialStorageMeta | undefined {
    const target = normalizeProviderHost(provider, host);
    const row = this.db
      .prepare(
        "SELECT login, kind, updated_at FROM code_host_credentials WHERE provider = ? AND host = ? LIMIT 1"
      )
      .get(target.provider, target.host) as
      | { login: string; kind: string; updated_at: string }
      | undefined;
    if (!row) return undefined;
    return {
      login: row.login,
      kind: row.kind === "oauth" ? "oauth" : "pat",
      insecureStorage: this.isInsecureStorage(),
      updatedAt: row.updated_at,
    };
  }

  getDecryptedToken(
    provider: CodeHostProviderId,
    host: string
  ): DecryptedCredential | undefined {
    const target = normalizeProviderHost(provider, host);
    const row = this.db
      .prepare(
        "SELECT login, kind, ciphertext FROM code_host_credentials WHERE provider = ? AND host = ? LIMIT 1"
      )
      .get(target.provider, target.host) as
      | { login: string; kind: string; ciphertext: string }
      | undefined;
    if (!row) return undefined;

    if (!this.derivedKey) {
      throw new CredentialKeyNotReadyError(this.getLocale());
    }

    const raw = Buffer.from(row.ciphertext, "base64");
    if (raw.length <= IV_LENGTH + TAG_LENGTH) {
      throw new Error("Stored credential ciphertext is corrupted");
    }
    const iv = raw.subarray(0, IV_LENGTH);
    const tag = raw.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
    const ciphertext = raw.subarray(IV_LENGTH + TAG_LENGTH);

    const decipher = crypto.createDecipheriv("aes-256-gcm", this.derivedKey, iv);
    decipher.setAAD(buildAad(target.provider, target.host, row.login));
    decipher.setAuthTag(tag);
    const token = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");

    return {
      token,
      kind: row.kind === "oauth" ? "oauth" : "pat",
      login: row.login,
    };
  }

  deleteCredential(provider: CodeHostProviderId, host: string): boolean {
    const target = normalizeProviderHost(provider, host);
    const result = this.db
      .prepare("DELETE FROM code_host_credentials WHERE provider = ? AND host = ?")
      .run(target.provider, target.host);
    return result.changes > 0;
  }
}
