import { dtCurrent } from "../desktop-locale.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { unprotectWindowsDpapi } from "./windows-dpapi.js";

export type DecryptOutcome =
  | { ok: true; value: string }
  | { ok: false; reason: "v20_app_bound" | "unsupported_prefix" | "decrypt_failed" | "hash_mismatch" | "empty" };

const DPAPI_PREFIX = Buffer.from("DPAPI", "ascii");
const V10_PREFIX = Buffer.from("v10", "ascii");
const V11_PREFIX = Buffer.from("v11", "ascii");
const V20_PREFIX = Buffer.from("v20", "ascii");

/**
 * Load and decrypt Chromium's master AES-256 key from `Local State` JSON.
 */
export async function readChromiumMasterKey(userDataDir: string): Promise<Buffer | null> {
  if (process.platform !== "win32") return null;
  const localStatePath = path.join(userDataDir, "Local State");
  if (!fs.existsSync(localStatePath)) return null;
  const state = JSON.parse(fs.readFileSync(localStatePath, "utf8")) as {
    os_crypt?: { encrypted_key?: string };
  };
  const b64Key = state?.os_crypt?.encrypted_key;
  if (!b64Key || typeof b64Key !== "string") return null;
  const raw = Buffer.from(b64Key, "base64");
  if (raw.length <= 5 || !raw.subarray(0, 5).equals(DPAPI_PREFIX)) {
    throw new Error(dtCurrent("browserImport.missingDpapiPrefix"));
  }
  const aesKey = await unprotectWindowsDpapi(raw.subarray(5));
  if (aesKey.length !== 32) {
    throw new Error(dtCurrent("browserImport.badAesKeyLength", { length: aesKey.length }));
  }
  return aesKey;
}

/**
 * Pure decryption function for Chromium v10/v11 AES-256-GCM blobs.
 * - Detects v20 App-Bound Encryption and returns `{ ok: false, reason: "v20_app_bound" }`
 *   without attempting privilege escalation or process injection.
 * - For cookie schema >= 24, validates and strips the leading 32-byte SHA-256(host_key).
 */
export function decryptChromiumValue(
  encryptedValue: Uint8Array,
  masterKey: Buffer,
  options?: { cookieSchemaVersion?: number; hostKey?: string }
): DecryptOutcome {
  const buf = Buffer.from(encryptedValue);
  if (buf.length === 0) return { ok: false, reason: "empty" };
  if (buf.length < 3) return { ok: false, reason: "unsupported_prefix" };

  const prefix = buf.subarray(0, 3);
  if (prefix.equals(V20_PREFIX)) {
    return { ok: false, reason: "v20_app_bound" };
  }
  if (!prefix.equals(V10_PREFIX) && !prefix.equals(V11_PREFIX)) {
    return { ok: false, reason: "unsupported_prefix" };
  }
  if (buf.length < 3 + 12 + 16) {
    return { ok: false, reason: "decrypt_failed" };
  }

  try {
    const nonce = buf.subarray(3, 15);
    const authTag = buf.subarray(buf.length - 16);
    const ciphertext = buf.subarray(15, buf.length - 16);
    const decipher = crypto.createDecipheriv("aes-256-gcm", masterKey, nonce);
    decipher.setAuthTag(authTag);
    let plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

    // Chromium Cookie DB schema >= 24 prefixes plaintext with SHA-256(host_key) (32 bytes).
    if ((options?.cookieSchemaVersion ?? 0) >= 24 && options?.hostKey !== undefined) {
      if (plain.length < 32) return { ok: false, reason: "hash_mismatch" };
      const expectedHash = crypto.createHash("sha256").update(options.hostKey, "utf8").digest();
      if (!plain.subarray(0, 32).equals(expectedHash)) {
        return { ok: false, reason: "hash_mismatch" };
      }
      plain = plain.subarray(32);
    }

    return { ok: true, value: plain.toString("utf8") };
  } catch {
    return { ok: false, reason: "decrypt_failed" };
  }
}

/**
 * Convert Chromium FILETIME microseconds (since 1601-01-01 UTC) to Unix epoch milliseconds.
 */
export function chromiumTimeToUnixMs(webkitMicros: bigint | number): number {
  const n = typeof webkitMicros === "bigint" ? Number(webkitMicros) : webkitMicros;
  if (!Number.isFinite(n) || n <= 0) return 0;
  const EPOCH_DIFF_MS = 11644473600000;
  return Math.floor(n / 1000) - EPOCH_DIFF_MS;
}

/**
 * Convert Chromium FILETIME microseconds to Unix epoch seconds (for CDP cookies).
 */
export function chromiumTimeToUnixSec(webkitMicros: bigint | number): number | undefined {
  const ms = chromiumTimeToUnixMs(webkitMicros);
  return ms > 0 ? Math.floor(ms / 1000) : undefined;
}
