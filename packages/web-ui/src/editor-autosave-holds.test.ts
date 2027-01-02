import { describe, expect, it, vi } from "vitest";
import { autoSaveHolds } from "./editor-autosave-holds.js";

describe("autoSaveHolds", () => {
  it("tracks holds, notifies subscribers, and expires after TTL", () => {
    vi.useFakeTimers();
    try {
      autoSaveHolds.clear();
      const listener = vi.fn();
      const unsub = autoSaveHolds.subscribe(listener);

      const release = autoSaveHolds.acquire("ch_1:src/a.ts", "bot-1", 500);
      expect(autoSaveHolds.isHeld("ch_1:src/a.ts")).toBe(true);
      expect(listener).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(600);
      expect(autoSaveHolds.isHeld("ch_1:src/a.ts")).toBe(false);

      const release2 = autoSaveHolds.acquire("ch_1:src/b.ts", "bot-2", 5000);
      release2();
      expect(autoSaveHolds.isHeld("ch_1:src/b.ts")).toBe(false);

      release();
      unsub();
    } finally {
      vi.useRealTimers();
    }
  });
});
