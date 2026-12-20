import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { chromiumTimeToUnixMs, decryptChromiumValue } from "./chromium-decrypt.js";
import { parseCookieFileContent } from "./cookie-file-importer.js";
import { shouldSkipDeviceBoundCookie } from "./cookie-writer-cdp.js";
import { toRegistrableDomain } from "./cookie-sites-scanner.js";
import { sanitizeHistoryUrl } from "./history-importer.js";
import { isSafeProfileDirName } from "./profile-detector.js";

function encryptV10(plaintext: Buffer, key: Buffer): Buffer {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from("v10", "ascii"), nonce, ct, tag]);
}

describe("browser-import helpers", () => {
  it("decrypts v10 AES-256-GCM values and strips schema >= 24 SHA-256(host_key) prefix", () => {
    const key = crypto.randomBytes(32);
    const plainBlob = encryptV10(Buffer.from("hello-cookie", "utf8"), key);
    expect(decryptChromiumValue(plainBlob, key)).toEqual({ ok: true, value: "hello-cookie" });

    const hostKey = ".github.com";
    const hash = crypto.createHash("sha256").update(hostKey, "utf8").digest();
    const schema24Blob = encryptV10(Buffer.concat([hash, Buffer.from("session=abc", "utf8")]), key);
    expect(decryptChromiumValue(schema24Blob, key, { cookieSchemaVersion: 24, hostKey })).toEqual({
      ok: true,
      value: "session=abc",
    });
    expect(
      decryptChromiumValue(schema24Blob, key, { cookieSchemaVersion: 24, hostKey: ".evil.com" })
    ).toEqual({ ok: false, reason: "hash_mismatch" });
  });

  it("identifies v20 App-Bound Encryption without throwing", () => {
    const key = crypto.randomBytes(32);
    const v20 = Buffer.concat([Buffer.from("v20", "ascii"), crypto.randomBytes(32)]);
    expect(decryptChromiumValue(v20, key)).toEqual({ ok: false, reason: "v20_app_bound" });
  });

  it("converts Chromium FILETIME microseconds to Unix ms", () => {
    // 2020-01-01T00:00:00Z = 1577836800000ms
    const webkitMicros = (1577836800000n + 11644473600000n) * 1000n;
    expect(chromiumTimeToUnixMs(webkitMicros)).toBe(1577836800000);
  });

  it("parses JSON array, Playwright storageState, and Netscape cookies.txt", () => {
    const arr = parseCookieFileContent(
      JSON.stringify([{ name: "sid", value: "123", domain: ".example.com", httpOnly: true, secure: true }])
    );
    expect(arr.format).toBe("json");
    expect(arr.cookies).toHaveLength(1);
    expect(arr.cookies[0].name).toBe("sid");

    const ss = parseCookieFileContent(
      JSON.stringify({ cookies: [{ name: "tok", value: "xyz", domain: "api.example.com", path: "/" }] })
    );
    expect(ss.format).toBe("storageState");
    expect(ss.cookies).toHaveLength(1);

    const netscape = parseCookieFileContent(
      "# Netscape HTTP Cookie File\n#HttpOnly_.github.com\tTRUE\t/\tTRUE\t1893456000\tuser_session\tabc123\n"
    );
    expect(netscape.format).toBe("netscape");
    expect(netscape.cookies).toHaveLength(1);
    expect(netscape.cookies[0].httpOnly).toBe(true);
    expect(netscape.cookies[0].name).toBe("user_session");
    expect(netscape.cookies[0].value).toBe("abc123");
  });

  it("blocks path traversal in profile dir names and sanitizes history URLs", () => {
    expect(isSafeProfileDirName("Default")).toBe(true);
    expect(isSafeProfileDirName("Profile 1")).toBe(true);
    expect(isSafeProfileDirName("../Local State")).toBe(false);
    expect(isSafeProfileDirName("foo/bar")).toBe(false);
    expect(isSafeProfileDirName("..")).toBe(false);

    expect(sanitizeHistoryUrl("https://user:pass@example.com/path")).toBe("https://example.com/path");
    expect(sanitizeHistoryUrl("chrome://settings")).toBeNull();
    expect(sanitizeHistoryUrl("file:///C:/secret.txt")).toBeNull();
  });

  it("skips Google device-bound cookies and aggregates registrable domains", () => {
    expect(shouldSkipDeviceBoundCookie("SIDCC", ".google.com")).toBe(true);
    expect(shouldSkipDeviceBoundCookie("SIDCC", ".example.com")).toBe(false);
    expect(toRegistrableDomain(".sub.github.com")).toBe("github.com");
    expect(toRegistrableDomain("docs.example.com.cn")).toBe("example.com.cn");
  });
});
