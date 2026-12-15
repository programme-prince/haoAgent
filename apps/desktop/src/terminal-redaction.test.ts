import { describe, expect, it } from "vitest";
import {
  BoundedTerminalBuffer,
  isSnapshotExpired,
  redactSensitiveTerminalOutput,
} from "./terminal-redaction.js";

describe("terminal redaction and bounded output buffer (T23)", () => {
  it("redacts API keys, GitHub tokens, Bearer headers, passwords, and private keys", () => {
    const raw = [
      "KEY sk-proj-1234567890abcdefghijklmnop",
      "GH=ghp_1234567890abcdefghij",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "DB_PASSWORD=super_secret_pw",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQE\n-----END RSA PRIVATE KEY-----",
      "normal log line: hello world",
    ].join("\n");

    const clean = redactSensitiveTerminalOutput(raw);
    expect(clean).not.toContain("sk-proj-1234567890");
    expect(clean).not.toContain("ghp_1234567890");
    expect(clean).not.toContain("eyJhbGciOiJIUzI1Ni");
    expect(clean).not.toContain("super_secret_pw");
    expect(clean).not.toContain("MIIEowIBAAKCAQE");
    expect(clean).toContain("[REDACTED_API_KEY]");
    expect(clean).toContain("[REDACTED_GH_TOKEN]");
    expect(clean).toContain("[REDACTED_TOKEN]");
    expect(clean).toContain("[REDACTED]");
    expect(clean).toContain("[REDACTED_PRIVATE_KEY_BLOCK]");
    expect(clean).toContain("normal log line: hello world");
  });

  it("enforces bounded tail byte limits and clears cleanly", () => {
    const buf = new BoundedTerminalBuffer(64);
    buf.append("A".repeat(40));
    expect(buf.isTruncated()).toBe(false);
    buf.append("B".repeat(40));
    expect(buf.isTruncated()).toBe(true);
    expect(buf.byteLength()).toBeLessThanOrEqual(64);
    expect(buf.read()).toContain("B".repeat(40));

    buf.clear();
    expect(buf.read()).toBe("");
    expect(buf.isTruncated()).toBe(false);
    expect(buf.byteLength()).toBe(0);
  });

  it("expires snapshots past TTL accurately", () => {
    const now = 1_000_000;
    expect(isSnapshotExpired(now - 500, now, 1000)).toBe(false);
    expect(isSnapshotExpired(now - 1500, now, 1000)).toBe(true);
  });
});
