import fs from "node:fs";
import { describe, expect, it } from "vitest";
import type { WebContents } from "electron";
import { executeBrowserAgentOp } from "./action-executor.js";

function createMockGuest(id: number) {
  const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const guest = {
    id,
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
    getURL: () => "https://example.com",
    getTitle: () => "Example",
    once: () => undefined,
    capturePage: async () => ({
      toPNG: () => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      getSize: () => ({ width: 100, height: 80 }),
    }),
    debugger: {
      isAttached: () => false,
      attach: () => undefined,
      on: () => undefined,
      removeListener: () => undefined,
      sendCommand: async (method: string, params?: Record<string, unknown>) => {
        sent.push({ method, params });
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
        return {};
      },
    },
  };
  return { guest: guest as unknown as WebContents, sent };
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
