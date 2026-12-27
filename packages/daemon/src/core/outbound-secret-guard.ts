export interface SecretScanHit {
  kind: "configured_secret" | "pattern";
  label: string;
}

const SECRET_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "openai_key", regex: /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g },
  { label: "stripe_key", regex: /(?<![A-Za-z0-9])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}(?![A-Za-z0-9])/g },
  { label: "github_token", regex: /(?<![A-Za-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}(?![A-Za-z0-9])/g },
  { label: "github_pat", regex: /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}(?![A-Za-z0-9_])/g },
  { label: "slack_token", regex: /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{16,}(?![A-Za-z0-9-])/g },
  { label: "aws_access_key", regex: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])/g },
  { label: "google_api_key", regex: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{30,}(?![0-9A-Za-z_-])/g },
  { label: "huggingface_token", regex: /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{20,}(?![A-Za-z0-9])/g },
  { label: "telegram_bot_token", regex: /(?<![A-Za-z0-9])\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g },
  { label: "url_basic_auth", regex: /https?:\/\/[^/\s:@]+:[^/\s:@]+@[^/\s]+/g },
  { label: "private_key_pem", regex: /-----BEGIN ((?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g },
  { label: "auth_header_token", regex: /(?<![A-Za-z0-9])(?:Bearer|Basic)\s+[A-Za-z0-9._~+\/-]{16,}=*(?![A-Za-z0-9._~+\/-])/gi },
];

export interface OutboundSecretGuardOptions {
  /** Optional provider returning real configured secrets in memory (never logged). */
  getConfiguredSecrets?: () => string[];
}

/**
 * Deterministic outbound secret scanner applied before external exports,
 * issue drafts, or IM gateway messages leave the local machine.
 */
export class OutboundSecretGuard {
  constructor(private readonly options: OutboundSecretGuardOptions = {}) {}

  private collectConfiguredSecrets(): string[] {
    const raw = this.options.getConfiguredSecrets?.() ?? [];
    return raw
      .map((s) => s.trim())
      .filter((s) => s.length >= 12);
  }

  scan(text: string): SecretScanHit[] {
    if (!text) return [];
    const hits: SecretScanHit[] = [];
    const seen = new Set<string>();

    for (const secret of this.collectConfiguredSecrets()) {
      if (text.includes(secret) && !seen.has("configured_secret")) {
        seen.add("configured_secret");
        hits.push({ kind: "configured_secret", label: "configured_api_key" });
      }
    }

    for (const pattern of SECRET_PATTERNS) {
      pattern.regex.lastIndex = 0;
      if (pattern.regex.test(text) && !seen.has(pattern.label)) {
        seen.add(pattern.label);
        hits.push({ kind: "pattern", label: pattern.label });
      }
    }

    return hits;
  }

  assertSafe(text: string): { ok: true } | { ok: false; hits: SecretScanHit[] } {
    const hits = this.scan(text);
    return hits.length === 0 ? { ok: true } : { ok: false, hits };
  }

  redact(text: string, additionalSecrets: readonly string[] = []): string {
    if (!text) return text;
    let out = text;
    const literals = [...new Set([...this.collectConfiguredSecrets(), ...additionalSecrets]
      .filter((secret) => secret && text.includes(secret)))];
    // Match the original text in one pass so short values cannot rewrite a redaction marker.
    if (literals.length > 0) {
      const escaped = literals.sort((a, b) => b.length - a.length)
        .map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      out = out.replace(new RegExp(escaped.join("|"), "g"), "[REDACTED_SECRET]");
    }
    for (const pattern of SECRET_PATTERNS) {
      pattern.regex.lastIndex = 0;
      out = out.replace(pattern.regex, `[REDACTED_${pattern.label.toUpperCase()}]`);
    }
    return out;
  }
}
