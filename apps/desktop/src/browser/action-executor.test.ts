import { describe, expect, it } from "vitest";
import type { WebContents } from "electron";
import { executeBrowserAgentOp } from "./action-executor.js";

describe("executeBrowserAgentOp takeover guard", () => {
  it("rejects snapshot and click immediately when human takeover is active", async () => {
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
  });
});
