import { describe, expect, it } from "vitest";
import { PageRefRegistry } from "./cdp-session.js";
import {
  MASKED_PASSWORD_VALUE,
  MAX_IFRAME_COUNT,
  MAX_IFRAME_DEPTH,
  buildAxSnapshot,
  computeSnapshotDelta,
  detectAuthNotice,
  detectTakeoverSignal,
  type FrameSnapshotInput,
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

  it("prunes zero-width text, duplicate StaticText, and anonymous wrapper containers while preserving interactive labels", () => {
    const nodes: RawAxNode[] = [
      { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["wrap1", "wrapEmpty"] },
      { nodeId: "wrapEmpty", role: { value: "generic" }, childIds: [] },
      { nodeId: "wrap1", role: { value: "generic" }, childIds: ["wrap2"] },
      { nodeId: "wrap2", role: { value: "none" }, childIds: ["btn", "wsText", "uniqueText"] },
      { nodeId: "btn", role: { value: "button" }, name: { value: "Save\u200B" }, backendDOMNodeId: 10, childIds: ["dupText"] },
      { nodeId: "dupText", role: { value: "StaticText" }, name: { value: "Save" } },
      { nodeId: "wsText", role: { value: "StaticText" }, name: { value: "   \u200B\uFEFF  " } },
      { nodeId: "uniqueText", role: { value: "StaticText" }, name: { value: "Helper note" } },
    ];
    const res = buildAxSnapshot(nodes, { interactiveOnly: false });
    expect(res.text).toContain('[@e1] button "Save"');
    expect(res.text).toContain('statictext "Helper note"');
    expect(res.text).not.toContain('statictext "Save"');
    expect(res.text).not.toContain("generic");
    expect(res.text).not.toContain("\u200B");
    expect(res.text.split("\n").length).toBe(2);
  });

  it("keeps @eN refs stable across snapshots of the same document and tombstones them on navigation", () => {
    const registry = new PageRefRegistry();
    const nodes1: RawAxNode[] = [
      { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["a", "b"] },
      { nodeId: "a", role: { value: "button" }, name: { value: "First" }, backendDOMNodeId: 101 },
      { nodeId: "b", role: { value: "button" }, name: { value: "Second" }, backendDOMNodeId: 102 },
    ];
    const s1 = buildAxSnapshot(nodes1, { refRegistry: registry, mainFrameId: "main" });
    registry.commitSnapshot(s1.refs);
    expect(s1.text).toContain('[@e1] button "First"');
    expect(s1.text).toContain('[@e2] button "Second"');

    // Insert a brand-new button BEFORE First — First & Second MUST keep @e1 and @e2!
    const nodes2: RawAxNode[] = [
      { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["new0", "a", "b"] },
      { nodeId: "new0", role: { value: "button" }, name: { value: "Banner Close" }, backendDOMNodeId: 200 },
      { nodeId: "a", role: { value: "button" }, name: { value: "First" }, backendDOMNodeId: 101 },
      { nodeId: "b", role: { value: "button" }, name: { value: "Second" }, backendDOMNodeId: 102 },
    ];
    const s2 = buildAxSnapshot(nodes2, { refRegistry: registry, mainFrameId: "main" });
    registry.commitSnapshot(s2.refs);
    expect(s2.text).toContain('[@e3] button "Banner Close"');
    expect(s2.text).toContain('[@e1] button "First"');
    expect(s2.text).toContain('[@e2] button "Second"');

    registry.resetForNavigation();
    expect(registry.resolve("@e1")).toEqual({ stale: true });
    expect(registry.resolve("@e2")).toEqual({ stale: true });
    expect(registry.resolve("@e999")).toEqual({ stale: false });
  });

  it("stitches same-origin and OOPIF iframes without backendDOMNodeId collision, masks passwords, and enforces limits", () => {
    const registry = new PageRefRegistry();
    const mainNodes: RawAxNode[] = [
      { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["topBtn", "frameSame", "frameOopif"] },
      { nodeId: "topBtn", role: { value: "button" }, name: { value: "Top" }, backendDOMNodeId: 10 },
      { nodeId: "frameSame", role: { value: "iframe" }, backendDOMNodeId: 50 },
      { nodeId: "frameOopif", role: { value: "iframe" }, backendDOMNodeId: 60 },
    ];
    const childFrames: FrameSnapshotInput[] = [
      {
        frameId: "f_same",
        url: "https://example.com/embed",
        depth: 1,
        parentOwnerBackendDOMNodeId: 50,
        nodes: [
          {
            nodeId: "f1_pw",
            role: { value: "textbox" },
            name: { value: "PIN" },
            value: { value: "987654" },
            properties: [{ name: "inputType", value: { value: "password" } }],
            // Same backendDOMNodeId as topBtn — must not collide!
            backendDOMNodeId: 10,
          },
        ],
      },
      {
        frameId: "f_oopif",
        url: "https://pay.other.example/checkout",
        depth: 1,
        parentOwnerBackendDOMNodeId: 60,
        unattached: true,
        nodes: [],
      },
    ];
    const snap = buildAxSnapshot(mainNodes, {
      interactiveOnly: false,
      refRegistry: registry,
      mainFrameId: "main",
      childFrames,
    });
    expect(snap.hasPasswordField).toBe(true);
    expect(snap.text).toContain('[@e1] button "Top"');
    expect(snap.text).toContain('[iframe url="https://example.com/embed" frameId="f_same"]');
    expect(snap.text).toContain('[@e2] textbox "PIN"');
    expect(snap.text).toContain(MASKED_PASSWORD_VALUE);
    expect(snap.text).not.toContain("987654");
    expect(snap.text).toContain('unattached="true"');
    expect(snap.refs.get("@e1")?.frameId).toBe("main");
    expect(snap.refs.get("@e2")?.frameId).toBe("f_same");

    // Depth and count limits
    const manyFrames: FrameSnapshotInput[] = Array.from({ length: MAX_IFRAME_COUNT + 5 }, (_, i) => ({
      frameId: `f_${i}`,
      url: `https://ad.example/${i}`,
      depth: i === 0 ? MAX_IFRAME_DEPTH + 1 : 1,
      nodes: [],
    }));
    const limited = buildAxSnapshot(mainNodes, { childFrames: manyFrames });
    const iframeLines = limited.text.split("\n").filter((l) => l.includes("[iframe "));
    expect(iframeLines.length).toBeLessThanOrEqual(MAX_IFRAME_COUNT);
    expect(limited.text).not.toContain('frameId="f_0"');
  });

  it("filters interactive nodes outside viewport when scope=viewport", () => {
    const nodes: RawAxNode[] = [
      { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["inView", "offView"] },
      { nodeId: "inView", role: { value: "button" }, name: { value: "Visible" }, backendDOMNodeId: 1 },
      { nodeId: "offView", role: { value: "button" }, name: { value: "BelowFold" }, backendDOMNodeId: 2 },
    ];
    const snap = buildAxSnapshot(nodes, {
      scope: "viewport",
      mainFrameId: "main",
      visibleNodeKeys: new Set([":main:1"]),
    });
    expect(snap.text).toContain("Visible");
    expect(snap.text).not.toContain("BelowFold");
    expect(snap.refCount).toBe(1);
  });
});
