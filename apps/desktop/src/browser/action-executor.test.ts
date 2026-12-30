import fs from "node:fs";
import { describe, expect, it } from "vitest";
import type { WebContents } from "electron";
import { computeFrameViewportOffset, executeBrowserAgentOp } from "./action-executor.js";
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
  it("returns STALE_REF after navigation and does NOT double-offset same-origin 1-layer iframe clicks", async () => {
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
          // Iframe starts at (20, 141) in main viewport
          return { model: { content: [20, 141, 420, 141, 420, 341, 20, 341] } };
        }
        if (method === "DOM.getContentQuads" && params?.backendNodeId === 77) {
          // Chromium CDP returns root-viewport coords directly for same-origin iframes: center (80, 239)
          return { quads: [[50, 224, 110, 224, 110, 254, 50, 254]] };
        }
        if (method === "Runtime.evaluate" && String(params?.expression ?? "").includes("elementFromPoint")) {
          return { result: { value: { w: 635, h: 800, hitInBounds: true, hitTag: "iframe" } } };
        }
        return undefined;
      },
    });

    const snap = await executeBrowserAgentOp(guest, { action: "snapshot" });
    expect(snap.ok).toBe(true);
    expect(String((snap.data as { snapshot?: string })?.snapshot)).toContain("InnerBtn");

    const click = await executeBrowserAgentOp(guest, { action: "click", target: "@e1" });
    expect(click.ok).toBe(true);
    // Must click (80, 239) directly, NOT (100, 380)
    expect((click.data as { x: number; y: number }).x).toBe(80);
    expect((click.data as { x: number; y: number }).y).toBe(239);
    expect((click.data as { hitTest?: { inBounds: boolean; tag: string; warning?: string } }).hitTest).toEqual({
      inBounds: true,
      viewport: { width: 635, height: 800 },
      tag: "iframe",
    });

    // Simulate top-level navigation -> old @e1 becomes STALE_REF
    emitDebugger("message", {}, "Page.frameNavigated", { frame: { id: "main" } });
    const staleClick = await executeBrowserAgentOp(guest, { action: "click", target: "@e1" });
    expect(staleClick.ok).toBe(false);
    expect(staleClick.code).toBe("STALE_REF");
  });

  it("does NOT double-offset 2-layer nested same-origin iframe clicks (including scrolled iframe)", async () => {
    const { guest } = createMockGuest(9031, {
      onSend: (method, params) => {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "main", url: "https://example.com" },
              childFrames: [
                {
                  frame: { id: "f_outer", parentId: "main", url: "https://example.com/outer" },
                  childFrames: [
                    { frame: { id: "f_inner", parentId: "f_outer", url: "https://example.com/inner" } },
                  ],
                },
              ],
            },
          };
        }
        if (method === "DOM.getFrameOwner" && params?.frameId === "f_outer") return { backendNodeId: 501 };
        if (method === "DOM.getFrameOwner" && params?.frameId === "f_inner") return { backendNodeId: 502 };
        if (method === "Accessibility.getFullAXTree" && params?.frameId === "f_inner") {
          return {
            nodes: [
              { nodeId: "inner_btn", role: { value: "button" }, name: { value: "DeepBtn" }, backendDOMNodeId: 88 },
            ],
          };
        }
        if (method === "Accessibility.getFullAXTree" && params?.frameId === "f_outer") {
          return {
            nodes: [{ nodeId: "ifr_inner", role: { value: "iframe" }, backendDOMNodeId: 502 }],
          };
        }
        if (method === "Accessibility.getFullAXTree" && !params?.frameId) {
          return {
            nodes: [
              { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["ifr_outer"] },
              { nodeId: "ifr_outer", role: { value: "iframe" }, backendDOMNodeId: 501 },
            ],
          };
        }
        if (method === "DOM.getBoxModel" && params?.backendNodeId === 501) {
          return { model: { content: [200, 120, 600, 120, 600, 500, 200, 500] } };
        }
        if (method === "DOM.getBoxModel" && params?.backendNodeId === 502) {
          // Root-viewport coords of inner iframe (already includes outer iframe & scroll)
          return { model: { content: [320, 260, 580, 260, 580, 480, 320, 480] } };
        }
        if (method === "DOM.getContentQuads" && params?.backendNodeId === 88) {
          // Button already reported in main viewport coords: center (383, 341)
          return { quads: [[353, 326, 413, 326, 413, 356, 353, 356]] };
        }
        if (method === "Runtime.evaluate" && String(params?.expression ?? "").includes("elementFromPoint")) {
          return { result: { value: { w: 635, h: 720, hitInBounds: true, hitTag: "iframe" } } };
        }
        return undefined;
      },
    });

    const snap = await executeBrowserAgentOp(guest, { action: "snapshot" });
    expect(snap.ok).toBe(true);
    const click = await executeBrowserAgentOp(guest, { action: "click", target: "@e1" });
    expect(click.ok).toBe(true);
    expect((click.data as { x: number; y: number }).x).toBe(383);
    expect((click.data as { x: number; y: number }).y).toBe(341);
  });

  it("adds only OOPIF session-boundary owner offsets for cross-origin and mixed nested frames", async () => {
    const { guest } = createMockGuest(9032, {
      onSend: (method, params, sessionId) => {
        if (method === "DOM.getFrameOwner" && params?.frameId === "f_oopif1" && !sessionId) {
          return { backendNodeId: 601 };
        }
        if (method === "DOM.getBoxModel" && params?.backendNodeId === 601 && !sessionId) {
          // Root-viewport origin of oopif1 (already includes same1 offset)
          return { model: { content: [120, 150, 520, 150, 520, 450, 120, 450] } };
        }
        if (method === "DOM.getFrameOwner" && params?.frameId === "f_oopif2" && sessionId === "sess_1") {
          return { backendNodeId: 602 };
        }
        if (method === "DOM.getBoxModel" && params?.backendNodeId === 602 && sessionId === "sess_1") {
          // oopif1-viewport origin of oopif2 (already includes same2 offset)
          return { model: { content: [40, 30, 240, 30, 240, 180, 40, 180] } };
        }
        if (method === "DOM.getFrameOwner" && (params?.frameId === "f_same1" || params?.frameId === "f_same2")) {
          throw new Error("same-session ancestor owner must not be queried");
        }
        return undefined;
      },
    });
    const session = getOrCreateCdpSession(guest);
    const parentByFrameId = new Map([
      ["f_same1", "main"],
      ["f_oopif1", "f_same1"],
      ["f_same2", "f_oopif1"],
      ["f_oopif2", "f_same2"],
    ]);
    const sessionByFrameId = new Map([
      ["f_oopif1", "sess_1"],
      ["f_same2", "sess_1"],
      ["f_oopif2", "sess_2"],
    ]);

    const sameOff = await computeFrameViewportOffset(session, "f_same1", "main", parentByFrameId, sessionByFrameId);
    expect(sameOff).toEqual({ ox: 0, oy: 0 });

    const singleOopif = await computeFrameViewportOffset(
      session,
      "f_oopif1",
      "main",
      parentByFrameId,
      sessionByFrameId,
      "sess_1"
    );
    expect(singleOopif).toEqual({ ox: 120, oy: 150 });

    const mixedNested = await computeFrameViewportOffset(
      session,
      "f_oopif2",
      "main",
      parentByFrameId,
      sessionByFrameId,
      "sess_2"
    );
    expect(mixedNested).toEqual({ ox: 160, oy: 180 });
  });

  it("aborts out-of-viewport clicks instead of returning fake ok:true and warns when iframe hitTest misses", async () => {
    const outMock = createMockGuest(9033, {
      onSend: (method, params) => {
        if (method === "DOM.getBoxModel" && params?.backendNodeId === 42) {
          return { model: { content: [1010, 745, 1070, 745, 1070, 775, 1010, 775] } };
        }
        if (method === "Runtime.evaluate" && String(params?.expression ?? "").includes("elementFromPoint")) {
          return { result: { value: { w: 635, h: 720, hitInBounds: false, hitTag: null } } };
        }
        return undefined;
      },
    });
    await executeBrowserAgentOp(outMock.guest, { action: "snapshot" });
    const badClick = await executeBrowserAgentOp(outMock.guest, { action: "click", target: "@e1" });
    expect(badClick.ok).toBe(false);
    expect(badClick.code).toBe("click_out_of_viewport");
    expect(outMock.sent.some((c) => c.method === "Input.dispatchMouseEvent")).toBe(false);

    const warnMock = createMockGuest(9034, {
      onSend: (method, params) => {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "main", url: "https://example.com" },
              childFrames: [{ frame: { id: "f_child", parentId: "main", url: "https://example.com/inner" } }],
            },
          };
        }
        if (method === "Accessibility.getFullAXTree" && params?.frameId === "f_child") {
          return {
            nodes: [
              { nodeId: "child_btn", role: { value: "button" }, name: { value: "CoveredBtn" }, backendDOMNodeId: 77 },
            ],
          };
        }
        if (method === "Accessibility.getFullAXTree" && !params?.frameId) {
          return {
            nodes: [{ nodeId: "root", role: { value: "RootWebArea" }, childIds: [] }],
          };
        }
        if (method === "DOM.getContentQuads" && params?.backendNodeId === 77) {
          return { quads: [[50, 50, 110, 50, 110, 80, 50, 80]] };
        }
        if (method === "Runtime.evaluate" && String(params?.expression ?? "").includes("elementFromPoint")) {
          return { result: { value: { w: 635, h: 720, hitInBounds: true, hitTag: "div" } } };
        }
        return undefined;
      },
    });
    await executeBrowserAgentOp(warnMock.guest, { action: "snapshot" });
    const warnClick = await executeBrowserAgentOp(warnMock.guest, { action: "click", target: "@e1" });
    expect(warnClick.ok).toBe(true);
    expect((warnClick.data as { hitTest?: { warning?: string } }).hitTest?.warning).toContain("<div>");
  });
});

describe("P2 viewport snapshot at deep scroll positions", () => {
  it("finds visible buttons deep down a long page via fast getBoundingClientRect scan and releases handles", async () => {
    const { guest, sent } = createMockGuest(9050, {
      onSend: (method, params) => {
        if (method === "Accessibility.getFullAXTree") {
          const nodes = [];
          for (let i = 1; i <= 400; i += 1) {
            nodes.push({ nodeId: `t_${i}`, role: { value: "StaticText" }, name: { value: `Paper ${i}` }, backendDOMNodeId: i });
          }
          nodes.push({ nodeId: "vis_btn", role: { value: "button" }, name: { value: "VisibleAt4024" }, backendDOMNodeId: 999 });
          return { nodes };
        }
        if (method === "Runtime.evaluate" && String(params?.expression ?? "").includes("getBoundingClientRect")) {
          return { result: { type: "object", subtype: "array", objectId: "arr_1" } };
        }
        if (method === "Runtime.getProperties" && params?.objectId === "arr_1") {
          return {
            result: [
              { name: "0", value: { type: "object", subtype: "node", objectId: "node_999" } },
              { name: "length", value: { type: "number", value: 1 } },
            ],
          };
        }
        if (method === "DOM.describeNode" && params?.objectId === "node_999") {
          return { node: { backendNodeId: 999 } };
        }
        return undefined;
      },
    });
    const snap = await executeBrowserAgentOp(guest, { action: "snapshot", scope: "viewport" });
    expect(snap.ok).toBe(true);
    expect((snap.data as { refCount: number }).refCount).toBe(1);
    expect(String((snap.data as { snapshot?: string }).snapshot)).toContain("VisibleAt4024");
    const evalCall = sent.find((c) => c.method === "Runtime.evaluate" && String(c.params?.expression ?? "").includes("getBoundingClientRect"));
    expect(evalCall?.params?.objectGroup).toBe("hao_viewport_scan");
    expect(String(evalCall?.params?.expression ?? "")).not.toContain("table,tr,td,th");
    expect(sent.some((c) => c.method === "Runtime.releaseObjectGroup" && c.params?.objectGroup === "hao_viewport_scan")).toBe(true);
  });

  it("prioritizes interactive nodes over offscreen text in DOM.getContentQuads fallback past 300 nodes", async () => {
    const { guest } = createMockGuest(9051, {
      onSend: (method, params) => {
        if (method === "Accessibility.getFullAXTree") {
          const nodes = [];
          for (let i = 1; i <= 350; i += 1) {
            nodes.push({ nodeId: `t_${i}`, role: { value: "StaticText" }, name: { value: `Header ${i}` }, backendDOMNodeId: i });
          }
          for (let i = 351; i <= 700; i += 1) {
            nodes.push({ nodeId: `b_${i}`, role: { value: "button" }, name: { value: `Offscreen ${i}` }, backendDOMNodeId: i });
          }
          nodes.push({ nodeId: "deep_btn", role: { value: "button" }, name: { value: "DeepVisible" }, backendDOMNodeId: 1200 });
          return { nodes };
        }
        if (method === "Runtime.evaluate" && String(params?.expression ?? "").includes("visualViewport")) {
          if (params?.returnByValue === true) {
            return { result: { value: { w: 1280, h: 720, ox: 0, oy: 0 } } };
          }
          return {};
        }
        if (method === "DOM.getContentQuads") {
          // Simulate scrollY=4024: earlier nodes have negative viewport Y, deep_btn is inside [0..720]
          if (params?.backendNodeId === 1200) {
            return { quads: [[100, 200, 220, 200, 220, 240, 100, 240]] };
          }
          return { quads: [[100, -3500, 220, -3500, 220, -3460, 100, -3460]] };
        }
        return undefined;
      },
    });
    const snap = await executeBrowserAgentOp(guest, { action: "snapshot", scope: "viewport" });
    expect(snap.ok).toBe(true);
    expect((snap.data as { refCount: number }).refCount).toBe(1);
    expect(String((snap.data as { snapshot?: string }).snapshot)).toContain("DeepVisible");
  });

  it("supports selector alias in click and search-textarea Enter requestSubmit in type", async () => {
    const calledFns: string[] = [];
    const { guest } = createMockGuest(9052, {
      onSend: (method, params) => {
        if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
        if (method === "DOM.querySelector") return { nodeId: 2 };
        if (method === "DOM.describeNode") return { node: { backendNodeId: 42 } };
        if (method === "Runtime.callFunctionOn") {
          calledFns.push(String(params?.functionDeclaration ?? ""));
          return { result: { value: { ok: true } } };
        }
        return undefined;
      },
    });
    const click = await executeBrowserAgentOp(guest, { action: "click", selector: "#search_icon" });
    expect(click.ok).toBe(true);
    expect((click.data as { clicked: string }).clicked).toBe("#search_icon");

    const typeRes = await executeBrowserAgentOp(guest, {
      action: "type",
      selector: "#sb_form_q",
      text: "haoAgent",
      pressKey: "Enter",
    });
    expect(typeRes.ok).toBe(true);
    const enterFn = calledFns.find((fn) => fn.includes("requestSubmit")) ?? "";
    expect(enterFn).toContain("TEXTAREA");
    expect(enterFn).toContain("enterkeyhint");
    expect(enterFn).toContain("requestSubmit(submitBtn)");
    expect(enterFn).not.toContain("button:not([type])");
    expect(enterFn).toContain("!init.ctrlKey && !init.altKey && !init.metaKey");

    const scrollRes = await executeBrowserAgentOp(guest, { action: "scroll", selector: "#target" });
    expect(scrollRes.ok).toBe(true);
    expect((scrollRes.data as { scrolledTo: string }).scrolledTo).toBe("#target");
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
