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
});
