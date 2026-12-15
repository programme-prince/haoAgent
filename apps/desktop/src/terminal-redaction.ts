export const DEFAULT_TERMINAL_BUFFER_LIMIT_BYTES = 128 * 1024;
export const DEFAULT_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;

const SENSITIVE_PATTERNS: Array<{ regex: RegExp; replacement: string }> = [
  // OpenAI / Anthropic / common API keys
  { regex: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, replacement: "[REDACTED_API_KEY]" },
  // GitHub tokens
  { regex: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}\b/g, replacement: "[REDACTED_GH_TOKEN]" },
  // AWS access key IDs
  { regex: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "[REDACTED_AWS_KEY]" },
  // Bearer tokens
  { regex: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, replacement: "$1[REDACTED_TOKEN]" },
  // Key-value secret assignments (PASSWORD=..., API_KEY=..., SECRET=..., TOKEN=...)
  {
    regex: /\b([A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|API_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY)[A-Z0-9_]*\s*[:=]\s*)(?:"[^"\r\n]{4,}"|'[^'\r\n]{4,}'|[^\s"'`;&|]{4,})/gi,
    replacement: "$1[REDACTED]",
  },
  // PEM private key blocks
  {
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY_BLOCK]",
  },
];

/**
 * Redacts common secret patterns before writing terminal output snapshots to disk.
 */
export function redactSensitiveTerminalOutput(raw: string): string {
  if (!raw) return "";
  let out = raw;
  for (const { regex, replacement } of SENSITIVE_PATTERNS) {
    out = out.replace(regex, replacement);
  }
  return out;
}

export class BoundedTerminalBuffer {
  private chunks: string[] = [];
  private totalBytes = 0;
  private truncated = false;

  constructor(private readonly maxBytes = DEFAULT_TERMINAL_BUFFER_LIMIT_BYTES) {}

  append(chunk: string): void {
    if (!chunk) return;
    const bytes = Buffer.byteLength(chunk, "utf8");
    if (bytes >= this.maxBytes) {
      // Keep only the tail up to maxBytes
      const buf = Buffer.from(chunk, "utf8");
      const tail = buf.subarray(buf.length - this.maxBytes).toString("utf8");
      this.chunks = [tail];
      this.totalBytes = Buffer.byteLength(tail, "utf8");
      this.truncated = true;
      return;
    }
    this.chunks.push(chunk);
    this.totalBytes += bytes;
    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const removed = this.chunks.shift()!;
      this.totalBytes -= Buffer.byteLength(removed, "utf8");
      this.truncated = true;
    }
  }

  read(): string {
    return this.chunks.join("");
  }

  isTruncated(): boolean {
    return this.truncated;
  }

  byteLength(): number {
    return this.totalBytes;
  }

  clear(): void {
    this.chunks = [];
    this.totalBytes = 0;
    this.truncated = false;
  }
}

export function isSnapshotExpired(timestampMs: number, now = Date.now(), ttlMs = DEFAULT_SNAPSHOT_TTL_MS): boolean {
  return !Number.isFinite(timestampMs) || now - timestampMs > ttlMs;
}
