import { describe, expect, it } from "vitest";
import {
  MASKED_PASSWORD_VALUE,
  buildAxSnapshot,
  computeSnapshotDelta,
  detectAuthNotice,
  detectTakeoverSignal,
  type RawAxNode,
} from "./snapshot-engine.js";

describe("snapshot-engine", () => {
  it("builds @eN refs for interactive nodes and redacts password lengths", () => {
    const nodes: RawAxNode[] = [
      { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["h1", "user", "pass", "btn"] },
      { nodeId: "h1", role: { value: "heading" }, name: { value: "Sign in" } },
      { nodeId: "user", role: { value: "textbox" }, name: { value: "Email" }, value: { value: "a@b.com" }, backendDOMNodeId: 10 },
      {
        nodeId: "pass",
        role: { value: "textbox" },
        name: { value: "Password" },
        value: { value: "supersecretpassword123" },
        properties: [{ name: "inputType", value: { value: "password" } }],
        backendDOMNodeId: 11,
      },
      { nodeId: "btn", role: { value: "button" }, name: { value: "Log in" }, backendDOMNodeId: 12 },
    ];

    const res = buildAxSnapshot(nodes, { interactiveOnly: true });
    expect(res.refCount).toBe(3);
    expect(res.hasPasswordField).toBe(true);
    expect(res.refs.get("@e1")?.backendDOMNodeId).toBe(10);
    expect(res.refs.get("@e3")?.role).toBe("button");
    expect(res.text).toContain(MASKED_PASSWORD_VALUE);
    expect(res.text).not.toContain("supersecretpassword123");
    expect(res.text).toContain('[@e1] textbox "Email" value="a@b.com"');
    expect(res.text).toContain('[@e3] button "Log in"');
  });

  it("computes concise line-level deltas", () => {
    expect(computeSnapshotDelta("a\nb", "a\nb")).toBe("unchanged");
    const diff = computeSnapshotDelta("a\nb", "a\nc");
    expect(diff).toContain("- b");
    expect(diff).toContain("+ c");
  });

  it("detects auth gates from URL/title and password fields", () => {
    expect(detectAuthNotice("https://example.com/login", "Login", "", true)).toBeTruthy();
    expect(detectAuthNotice("https://github.com/login", "Sign in", "", false)).toBeTruthy();
    expect(detectAuthNotice("https://news.ycombinator.com", "Hacker News", "Top stories", false)).toBeNull();
  });

  it("scopes snapshot to rootBackendDOMNodeId when selector matches a subtree", () => {
    const nodes: RawAxNode[] = [
      { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["nav", "main"] },
      { nodeId: "nav", role: { value: "navigation" }, backendDOMNodeId: 100, childIds: ["navBtn"] },
      { nodeId: "navBtn", role: { value: "button" }, name: { value: "Outside" }, backendDOMNodeId: 101 },
      { nodeId: "main", role: { value: "main" }, backendDOMNodeId: 200, childIds: ["innerBtn"] },
      { nodeId: "innerBtn", role: { value: "button" }, name: { value: "Inside" }, backendDOMNodeId: 201 },
    ];
    const scoped = buildAxSnapshot(nodes, { interactiveOnly: true, rootBackendDOMNodeId: 200 });
    expect(scoped.refCount).toBe(1);
    expect(scoped.text).toContain("Inside");
    expect(scoped.text).not.toContain("Outside");
  });

  it("detects CAPTCHA, 2FA, payment, and login takeover signals (read-only)", () => {
    expect(
      detectTakeoverSignal("https://example.com", "Just a moment...", "Verify you are human cf-turnstile", false)
    )?.toMatchObject({ kind: "captcha" });
    expect(
      detectTakeoverSignal("https://example.com/auth", "Verify", "Enter your two-factor verification code", false)
    )?.toMatchObject({ kind: "two_factor" });
    expect(
      detectTakeoverSignal("https://checkout.stripe.com/pay/123", "Checkout", "Card number CVV", false)
    )?.toMatchObject({ kind: "payment" });
    expect(
      detectTakeoverSignal("https://example.com/login", "Login", "", true)
    )?.toMatchObject({ kind: "login" });
    expect(
      detectTakeoverSignal("https://docs.example.com", "Docs", "Welcome to the docs", false)
    ).toBeNull();
  });
});
