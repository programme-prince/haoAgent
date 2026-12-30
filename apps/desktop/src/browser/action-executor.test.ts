import fs from "node:fs";
import { describe, expect, it } from "vitest";
import type { WebContents } from "electron";
import { executeBrowserAgentOp } from "./action-executor.js";
import { getOrCreateCdpSession } from "./cdp-session.js";

function createMockGuest(
  id: number,
  options?: {
    url?: () => string;
    title?: () => string;
    onSend?: (method: string, params?: Record<string, unknown>, sessionId?: string) => unknown;
  }
) {
  const sent: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const guest = {
    id,
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
    getURL: () => options?.url?.() ?? "https://example.com",
    getTitle: () => options?.title?.() ?? "Example",
    loadURL: async () => undefined,
    once: () => undefined,
    removeListener: () => undefined,
    capturePage: async () => ({
      toPNG: () => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      getSize: () => ({ width: 100, height: 80 }),
    }),
    debugger: {
      isAttached: () => false,
      attach: () => undefined,
      detach: () => undefined,
      on: (ev: string, fn: (...args: unknown[]) => void) => {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
      },
      removeListener: (ev: string, fn: (...args: unknown[]) => void) => {
        const list = listeners.get(ev) ?? [];
        listeners.set(ev, list.filter((x) => x !== fn));
      },
      sendCommand: async (method: string, params?: Record<string, unknown>, sessionId?: string) => {
        sent.push({ method, params, ...(sessionId ? { sessionId } : {}) });
        if (options?.onSend) {
          const custom = options.onSend(method, params, sessionId);
          if (custom !== undefined) return custom;
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              {
                nodeId: "1",
                role: { value: "button" },
                name: { value: "Submit" },
                backendDOMNodeId: 42,
              },
            ],
          };
        }
        if (method === "DOM.getBoxModel") {
          return { model: { content: [10, 10, 60, 10, 60, 40, 10, 40] } };
        }
        if (method === "DOM.resolveNode") {
          return { object: { objectId: "obj_1" } };
        }
        return {};
      },
    },
  };
  return {
    guest: guest as unknown as WebContents,
    sent,
    emitDebugger: (ev: string, ...args: unknown[]) => {
      for (const fn of listeners.get(ev) ?? []) fn(...args);
    },
  };
}

describe("executeBrowserAgentOp takeover guard", () => {
  it("rejects snapshot, click, and screenshot immediately when human takeover is active", async () => {
    const unusedGuest = {
      isDestroyed: () => {
        throw new Error("guest must not be accessed during human takeover");
      },
    } as unknown as WebContents;

    const snap = await executeBrowserAgentOp(
      unusedGuest,
      { action: "snapshot" },
      { isTakenOver: true }
    );
    expect(snap.ok).toBe(false);
    expect(snap.code).toBe("human_takeover");

    const click = await executeBrowserAgentOp(
      unusedGuest,
      { action: "click", target: "@e1" },
      { isTakenOver: () => true }
    );
    expect(click.ok).toBe(false);
    expect(click.code).toBe("human_takeover");

    const shot = await executeBrowserAgentOp(
      unusedGuest,
      { action: "screenshot" },
      { isTakenOver: true }
    );
    expect(shot.ok).toBe(false);
    expect(shot.code).toBe("human_takeover");
  });

  it("allows snapshot, click, and screenshot normally when not taken over", async () => {
    const { guest, sent } = createMockGuest(9001);

    // Omitted options (default production path from browser-bridge.ts)
    const snap = await executeBrowserAgentOp(guest, { action: "snapshot" });
    expect(snap.ok).toBe(true);
    expect(String((snap.data as { snapshot?: string })?.snapshot)).toContain("Submit");

    // Explicit false
    const click = await executeBrowserAgentOp(
      guest,
      { action: "click", target: "@e1" },
      { isTakenOver: false }
    );
    expect(click.ok).toBe(true);
    expect(sent.some((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mousePressed")).toBe(true);

    // Callback returning false
    const shot = await executeBrowserAgentOp(
      guest,
      { action: "screenshot" },
      { isTakenOver: () => false }
    );
    expect(shot.ok).toBe(true);
    expect(shot.screenshotPath).toBeTruthy();
    if (shot.screenshotPath && fs.existsSync(shot.screenshotPath)) {
      fs.rmSync(shot.screenshotPath, { force: true });
    }
  });
});

describe("P1-4 lazy Runtime.enable", () => {
  it("does not send Runtime.enable during normal snapshot/click/eval, only when explicitly requested", async () => {
    const { guest, sent } = createMockGuest(9010);
    const snap = await executeBrowserAgentOp(guest, { action: "snapshot" });
    expect(snap.ok).toBe(true);
    const evalRes = await executeBrowserAgentOp(guest, { action: "eval", expression: "1 + 1" });
    expect(evalRes.ok).toBe(true);
    expect(sent.some((c) => c.method === "Runtime.enable")).toBe(false);

    const session = getOrCreateCdpSession(guest);
    expect(session.isRuntimeEnabled()).toBe(false);
    await session.enableRuntime();
    expect(session.isRuntimeEnabled()).toBe(true);
    expect(sent.filter((c) => c.method === "Runtime.enable")).toHaveLength(1);
  });
});

describe("P0-1 browser_batch", () => {
  it("executes steps sequentially and returns trace plus final snapshot", async () => {
    const { guest, sent } = createMockGuest(9020, {
      onSend: (method) => {
        if (method === "Runtime.callFunctionOn") return { result: { value: { ok: true } } };
        return undefined;
      },
    });
    const res = await executeBrowserAgentOp(guest, {
      action: "batch",
      steps: [
        { op: "snapshot" },
        { op: "click", target: "@e1" },
        { op: "wait", ms: 10 },
      ],
      finalSnapshot: true,
    });
    expect(res.ok).toBe(true);
    const data = res.data as { executedCount: number; totalCount: number; stoppedEarly: boolean; snapshot?: string };
    expect(data.executedCount).toBe(3);
    expect(data.totalCount).toBe(3);
    expect(data.stoppedEarly).toBe(false);
    expect(data.snapshot).toContain("Submit");
    expect(sent.some((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mousePressed")).toBe(true);
  });

  it("rejects batches exceeding 20 steps", async () => {
    const { guest } = createMockGuest(9021);
    const steps = Array.from({ length: 21 }, () => ({ op: "wait" as const, ms: 5 }));
    const res = await executeBrowserAgentOp(guest, { action: "batch", steps });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("batch_step_limit");
  });

  it("stops early when a JS dialog opens or human takeover begins mid-batch", async () => {
    let takenOver = false;
    const { guest } = createMockGuest(9022, {
      onSend: (method) => {
        if (method === "Runtime.evaluate") {
          // Trigger takeover right after step 1 runs so step 2 must abort
          takenOver = true;
          return { result: { value: 1 } };
        }
        return undefined;
      },
    });
    const res = await executeBrowserAgentOp(
      guest,
      {
        action: "batch",
        steps: [
          { op: "eval", expression: "1" },
          { op: "wait", ms: 5 },
          { op: "wait", ms: 5 },
        ],
      },
      {
        isTakenOver: () => takenOver,
      }
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe("human_takeover");
    expect((res.data as { stoppedEarly: boolean; executedCount: number }).stoppedEarly).toBe(true);
    expect((res.data as { executedCount: number }).executedCount).toBe(1);

    const dialogMock = createMockGuest(9023, {
      onSend: (method) => {
        if (method === "Runtime.evaluate") {
          dialogMock.emitDebugger("message", {}, "Page.javascriptDialogOpening", {
            type: "alert",
            message: "Boom",
          });
        }
        return undefined;
      },
    });
    const dRes = await executeBrowserAgentOp(dialogMock.guest, {
      action: "batch",
      steps: [
        { op: "eval", expression: "alert('Boom')" },
        { op: "wait", ms: 5 },
      ],
    });
    expect(dRes.ok).toBe(false);
    expect(dRes.code).toBe("dialog_opened");
    expect((dRes.data as { executedCount: number }).executedCount).toBe(1);
  });

  it("blocks unapproved eval on a sensitive domain mid-batch", async () => {
    const { guest } = createMockGuest(9024, { url: () => "https://stripe.com/dashboard" });
    const res = await executeBrowserAgentOp(guest, {
      action: "batch",
      sensitiveDomains: ["stripe.com"],
      steps: [{ op: "eval", expression: "document.title" }],
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("eval_approval_required");
  });
});

describe("P0-2 stale ref & iframe offset click", () => {
  it("returns STALE_REF after navigation and applies iframe offset for child-frame refs", async () => {
    const { guest, emitDebugger } = createMockGuest(9030, {
      onSend: (method, params) => {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "main", url: "https://example.com" },
              childFrames: [{ frame: { id: "f_child", parentId: "main", url: "https://example.com/inner" } }],
            },
          };
        }
        if (method === "DOM.getFrameOwner" && params?.frameId === "f_child") {
          return { backendNodeId: 500 };
        }
        if (method === "Accessibility.getFullAXTree" && params?.frameId === "f_child") {
          return {
            nodes: [
              { nodeId: "child_btn", role: { value: "button" }, name: { value: "InnerBtn" }, backendDOMNodeId: 77 },
            ],
          };
        }
        if (method === "Accessibility.getFullAXTree" && !params?.frameId) {
          return {
            nodes: [
              { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["ifr"] },
              { nodeId: "ifr", role: { value: "iframe" }, backendDOMNodeId: 500 },
            ],
          };
        }
        if (method === "DOM.getBoxModel" && params?.backendNodeId === 500) {
          // Iframe starts at (100, 200)
          return { model: { content: [100, 200, 500, 200, 500, 400, 100, 400] } };
        }
        if (method === "DOM.getContentQuads" && params?.backendNodeId === 77) {
          // Button center inside iframe is (30, 20) -> viewport (130, 220)
          return { quads: [[10, 10, 50, 10, 50, 30, 10, 30]] };
        }
        return undefined;
      },
    });

    const snap = await executeBrowserAgentOp(guest, { action: "snapshot" });
    expect(snap.ok).toBe(true);
    expect(String((snap.data as { snapshot?: string })?.snapshot)).toContain('InnerBtn');

    const click = await executeBrowserAgentOp(guest, { action: "click", target: "@e1" });
    expect(click.ok).toBe(true);
    expect((click.data as { x: number; y: number }).x).toBe(130);
    expect((click.data as { x: number; y: number }).y).toBe(220);

    // Simulate top-level navigation -> old @e1 becomes STALE_REF
    emitDebugger("message", {}, "Page.frameNavigated", { frame: { id: "main" } });
    const staleClick = await executeBrowserAgentOp(guest, { action: "click", target: "@e1" });
    expect(staleClick.ok).toBe(false);
    expect(staleClick.code).toBe("STALE_REF");
  });
});

describe("Review regression guards", () => {
  it("keeps batch-level approvedByUser scoped to eval and does not bypass LAN guard on navigate", async () => {
    const { guest } = createMockGuest(9040);
    const res = await executeBrowserAgentOp(guest, {
      action: "batch",
      approvedByUser: true,
      steps: [
        { op: "navigate", url: "http://192.168.1.25/admin" },
        { op: "eval", expression: "1 + 1" },
      ],
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("security_blocked");
    const data = res.data as { steps: Array<{ code?: string }> };
    expect(data.steps[0]?.code).toBe("lan_approval_required");
  });

  it("summarizes intermediate snapshot and oversized eval traces inside browser_batch", async () => {
    const { guest } = createMockGuest(9041, {
      onSend: (method) => {
        if (method === "Runtime.evaluate") {
          return { result: { value: "x".repeat(5000) } };
        }
        return undefined;
      },
    });
    const res = await executeBrowserAgentOp(guest, {
      action: "batch",
      steps: [
        { op: "snapshot" },
        { op: "eval", expression: "'x'.repeat(5000)" },
      ],
      finalSnapshot: true,
    });
    expect(res.ok).toBe(true);
    const data = res.data as { steps: Array<{ data?: Record<string, unknown> }>; snapshot?: string };
    expect(data.steps[0]?.data).toHaveProperty("snapshotChars");
    expect(data.steps[0]?.data).not.toHaveProperty("snapshot");
    expect(data.steps[1]?.data).toMatchObject({ truncated: true });
    expect(data.snapshot).toContain("Submit");
  });

  it("preserves out-of-scope active refs on subtree snapshot and keeps selector-only fallback refs stable", async () => {
    const { guest } = createMockGuest(9042, {
      onSend: (method, params) => {
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["btn1", "btn2"] },
              { nodeId: "btn1", role: { value: "button" }, name: { value: "Outside" }, backendDOMNodeId: 11 },
              { nodeId: "btn2", role: { value: "button" }, name: { value: "Inside" }, backendDOMNodeId: 22 },
            ],
          };
        }
        if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
        if (method === "DOM.querySelector") return { nodeId: 2 };
        if (method === "DOM.describeNode") return { node: { backendNodeId: 22 } };
        if (method === "Runtime.evaluate" && String(params?.expression ?? "").includes("cursor")) {
          return { result: { value: [{ selector: ".custom-cta", text: "CTA" }] } };
        }
        return undefined;
      },
    });
    const s1 = await executeBrowserAgentOp(guest, { action: "snapshot" });
    const text1 = String((s1.data as { snapshot?: string }).snapshot);
    const ctaRef1 = /\[(@e\d+)\] clickable "CTA"/.exec(text1)?.[1];
    expect(ctaRef1).toBeTruthy();

    // Scoped subtree snapshot must NOT tombstone @e1 ("Outside")
    const sub = await executeBrowserAgentOp(guest, { action: "snapshot", scope: "subtree", root: "@e2" });
    expect(sub.ok).toBe(true);
    const clickOutside = await executeBrowserAgentOp(guest, { action: "click", target: "@e1" });
    expect(clickOutside.ok).toBe(true);

    // Repeating full snapshot keeps selector-only fallback ref stable
    const s2 = await executeBrowserAgentOp(guest, { action: "snapshot" });
    const text2 = String((s2.data as { snapshot?: string }).snapshot);
    const ctaRef2 = /\[(@e\d+)\] clickable "CTA"/.exec(text2)?.[1];
    expect(ctaRef2).toBe(ctaRef1);
  });

  it("does not mark empty same-origin iframes as unattached while keeping cross-origin frames unattached", async () => {
    const { guest } = createMockGuest(9043, {
      onSend: (method, params) => {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "main", url: "https://example.com" },
              childFrames: [
                { frame: { id: "f_same_empty", parentId: "main", url: "about:blank" } },
                { frame: { id: "f_cross", parentId: "main", url: "https://other.example/pay" } },
              ],
            },
          };
        }
        if (method === "Accessibility.getFullAXTree" && params?.frameId === "f_same_empty") {
          return { nodes: [] };
        }
        if (method === "Accessibility.getFullAXTree" && params?.frameId === "f_cross") {
          return { nodes: [] };
        }
        return undefined;
      },
    });
    const snap = await executeBrowserAgentOp(guest, { action: "snapshot" });
    const text = String((snap.data as { snapshot?: string }).snapshot);
    expect(text).toContain('frameId="f_same_empty"');
    expect(text).not.toMatch(/frameId="f_same_empty"[^\n]*unattached="true"/);
    expect(text).toMatch(/frameId="f_cross"[^\n]*unattached="true"/);
  });
});
