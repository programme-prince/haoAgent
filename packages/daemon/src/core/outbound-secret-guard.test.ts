import { describe, expect, it } from "vitest";
import { OutboundSecretGuard } from "./outbound-secret-guard.js";

describe("OutboundSecretGuard", () => {
  it("detects configured secrets and known key prefixes deterministically", () => {
    const configuredKey = "my_custom_provider_secret_987654";
    const guard = new OutboundSecretGuard({
      getConfiguredSecrets: () => [configuredKey],
    });

    expect(guard.assertSafe("normal markdown summary without secrets").ok).toBe(true);

    const ghHit = guard.assertSafe("token=ghp_1234567890abcdefghijklmnop");
    expect(ghHit.ok).toBe(false);
    if (!ghHit.ok) expect(ghHit.hits.map((h) => h.label)).toContain("github_token");

    const pemHit = guard.assertSafe("-----BEGIN OPENSSH PRIVATE KEY-----\nabc");
    expect(pemHit.ok).toBe(false);

    const cfgHit = guard.assertSafe(`leaked ${configuredKey} here`);
    expect(cfgHit.ok).toBe(false);

    const redacted = guard.redact(`key=${configuredKey} gh=ghp_1234567890abcdefghijklmnop`);
    expect(redacted).not.toContain(configuredKey);
    expect(redacted).not.toContain("ghp_1234567890abcdefghijklmnop");
    expect(redacted).toContain("[REDACTED_SECRET]");
  });

  it("removes the complete payload of a private key block", () => {
    const guard = new OutboundSecretGuard();
    const start = "-----BEGIN OPENSSH PRIVATE KEY-----";
    const end = "-----END OPENSSH PRIVATE KEY-----";
    expect(guard.redact(`before\n${start}\nfixture-payload\n${end}\nafter`))
      .toBe("before\n[REDACTED_PRIVATE_KEY_PEM]\nafter");
    expect(guard.redact(`${start}\npartial-fixture-payload`)).toBe("[REDACTED_PRIVATE_KEY_PEM]");
  });

  it("redacts generic bearer/basic tokens and preserves redaction markers in one pass", () => {
    const guard = new OutboundSecretGuard();
    expect(guard.redact("Authorization: Bearer opaque_custom_token_123456"))
      .toBe("Authorization: [REDACTED_AUTH_HEADER_TOKEN]");
    expect(guard.redact("value E _ short-secret", ["E", "_", "short-secret"]))
      .toBe("value [REDACTED_SECRET] [REDACTED_SECRET] [REDACTED_SECRET]");
  });
});
