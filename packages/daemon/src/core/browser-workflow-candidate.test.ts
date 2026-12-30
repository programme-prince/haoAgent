import { describe, expect, it } from "vitest";
import { AfterTurnPipeline } from "./after-turn-pipeline.js";
import { extractBrowserWorkflowCandidate, sanitizeWorkflowUrlPattern } from "./browser-workflow-candidate.js";

describe("browser-workflow-candidate", () => {
  it("sanitizes dynamic path IDs and redacts sensitive query parameters", () => {
    expect(
      sanitizeWorkflowUrlPattern("https://app.example.com/orders/123456?token=supersecret123&tab=info")
    ).toBe("https://app.example.com/orders/{id}?token={redacted}&tab=info");
  });

  it("generates a redacted workflow candidate for a successful browser_batch without leaking secrets", () => {
    const candidate = extractBrowserWorkflowCandidate({
      origin: "https://portal.example.com",
      finalUrl: "https://portal.example.com/reports/998877?access_token=tok_live_secret_999",
      finalTitle: "Weekly Report",
      steps: [
        { op: "navigate", url: "https://portal.example.com/login?token=abc123SECRET" },
        { op: "type", target: "#password", text: "MyUltraSecretPass!" },
        { op: "type", target: "#email", text: "user@example.com" },
        { op: "select", target: "#env", value: "prod-secret-option" },
        { op: "click", target: "button[type=submit]" },
        { op: "eval", expression: "fetch('/api', { headers: { Authorization: 'Bearer sk-1234567890abcdef1234567890' } })" },
      ],
      traces: [
        { index: 0, op: "navigate", ok: true, durationMs: 120 },
        { index: 1, op: "type", ok: true, durationMs: 20 },
        { index: 2, op: "type", ok: true, durationMs: 20 },
        { index: 3, op: "select", ok: true, durationMs: 15 },
        { index: 4, op: "click", ok: true, durationMs: 80 },
        { index: 5, op: "eval", ok: true, durationMs: 40 },
      ],
    });

    expect(candidate).not.toBeNull();
    expect(candidate!.markdown).toContain("{{secret}}");
    expect(candidate!.markdown).toContain("{{email}}");
    expect(candidate!.markdown).toContain("<redacted-js-expression>");
    expect(candidate!.markdown).not.toContain("MyUltraSecretPass!");
    expect(candidate!.markdown).not.toContain("user@example.com");
    expect(candidate!.markdown).not.toContain("prod-secret-option");
    expect(candidate!.markdown).not.toContain("tok_live_secret_999");
    expect(candidate!.markdown).not.toContain("abc123SECRET");
    expect(candidate!.markdown).not.toContain("sk-1234567890abcdef1234567890");

    // Records into AfterTurnPipeline as pending and deduplicates repeat entries
    const pipeline = new AfterTurnPipeline();
    const first = pipeline.recordCandidate({
      channelId: "ch1",
      botId: "bot1",
      name: candidate!.name,
      description: candidate!.description,
      markdown: candidate!.markdown,
      toolCallCount: candidate!.toolCallCount,
    });
    const dup = pipeline.recordCandidate({
      channelId: "ch1",
      botId: "bot1",
      name: candidate!.name,
      description: candidate!.description,
      markdown: candidate!.markdown,
      toolCallCount: candidate!.toolCallCount,
    });
    expect(first?.status).toBe("pending");
    expect(dup?.id).toBe(first?.id);
    expect(pipeline.listCandidates("pending")).toHaveLength(1);
  });

  it("does not generate candidates for failed batches or batches with takeover/dialog/security blocks", () => {
    const base = {
      origin: "https://portal.example.com",
      finalUrl: "https://portal.example.com/form",
      steps: [
        { op: "navigate" as const, url: "https://portal.example.com/form" },
        { op: "click" as const, target: "#submit" },
      ],
    };

    expect(
      extractBrowserWorkflowCandidate({
        ...base,
        traces: [
          { index: 0, op: "navigate", ok: true, durationMs: 10 },
          { index: 1, op: "click", ok: false, durationMs: 10, error: "not found" },
        ],
      })
    ).toBeNull();

    expect(
      extractBrowserWorkflowCandidate({
        ...base,
        hasTakeoverSignal: true,
        traces: [
          { index: 0, op: "navigate", ok: true, durationMs: 10 },
          { index: 1, op: "click", ok: true, durationMs: 10 },
        ],
      })
    ).toBeNull();

    expect(
      extractBrowserWorkflowCandidate({
        ...base,
        securityBlockCount: 1,
        traces: [
          { index: 0, op: "navigate", ok: true, durationMs: 10 },
          { index: 1, op: "click", ok: true, durationMs: 10 },
        ],
      })
    ).toBeNull();
  });

  it("redacts auth_token, csrf, session_id, JWT, Basic auth, AWS keys, emails, selector attr values, urlContains query, and unusual pressKey", () => {
    const candidate = extractBrowserWorkflowCandidate({
      origin: "https://app.example.com",
      finalUrl: "https://app.example.com/ok?auth_token=shortTok&csrf=csrfVal&session_id=sess99&email=alice@corp.test",
      finalTitle: "JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sigvalue123",
      steps: [
        { op: "navigate", url: "https://app.example.com/cb?client_secret=cs_123&x-amz-security-token=amz_tok" },
        { op: "click", target: 'button[data-token="dt_secret"][value="val_secret"]' },
        { op: "type", target: 'input[name="note"]', text: "hello", pressKey: "SecretPass99!" },
        { op: "wait", urlContains: "/callback?auth_token=wc_secret&ok=1", selector: 'a[href*="sid=s12345"]' },
        { op: "eval", expression: "Basic dXNlcjpwYXNz AKIAIOSFODNN7EXAMPLE" },
      ],
      traces: Array.from({ length: 5 }, (_, i) => ({ index: i, op: "click" as const, ok: true, durationMs: 5 })),
    });
    expect(candidate).not.toBeNull();
    const md = candidate!.markdown;
    for (const leaked of [
      "shortTok",
      "csrfVal",
      "sess99",
      "alice@corp.test",
      "eyJhbGciOiJIUzI1NiJ9",
      "cs_123",
      "amz_tok",
      "dt_secret",
      "val_secret",
      "SecretPass99!",
      "wc_secret",
      "s12345",
      "dXNlcjpwYXNz",
      "AKIAIOSFODNN7EXAMPLE",
    ]) {
      expect(md).not.toContain(leaked);
    }
    expect(md).toContain("<redacted-key>");
  });
});
