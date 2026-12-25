import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PlanWeaveStore, validatePlanDag } from "./plan-weave.js";

describe("PlanWeaveStore", () => {
  it("rejects cyclic DAGs", () => {
    const err = validatePlanDag({
      title: "Bad",
      maxReviewCycles: 2,
      blocks: [
        { id: "a", taskId: "t1", kind: "implementation", title: "A", dependsOn: ["b"] },
        { id: "b", taskId: "t1", kind: "review", title: "B", dependsOn: ["a"] },
      ],
    });
    expect(err).toContain("Cycle");
  });

  it("enforces single claim lock and prioritizes rework after review gate rejection", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-plan-"));
    try {
      const store = new PlanWeaveStore(tmp);
      store.setPlan({
        title: "Feature X",
        maxReviewCycles: 2,
        blocks: [
          { id: "impl_1", taskId: "t1", kind: "implementation", title: "Impl 1", dependsOn: [] },
          { id: "rev_1", taskId: "t1", kind: "review", title: "Rev 1", dependsOn: ["impl_1"] },
          { id: "impl_2", taskId: "t2", kind: "implementation", title: "Impl 2", dependsOn: ["rev_1"] },
        ],
      });

      const first = store.claimNext("bot_a");
      expect(first?.id).toBe("impl_1");
      // Single active lock
      expect(store.claimNext("bot_b")).toBeNull();

      store.submit("impl_1", "Implemented v1");
      const rev = store.claimNext("reviewer");
      expect(rev?.id).toBe("rev_1");

      const rejected = store.review("rev_1", "impl_1", "needs_changes", "Missing edge case");
      expect(rejected.cycleLimitReached).toBe(false);

      // Rework takes priority on next claim
      const next = store.claimNext("bot_a");
      expect(next?.id).toBe("impl_1");

      store.submit("impl_1", "Implemented v2");
      const rev2 = store.claimNext("reviewer");
      expect(rev2?.id).toBe("rev_1");
      store.review("rev_1", "impl_1", "passed");

      expect(store.claimNext("bot_a")?.id).toBe("impl_2");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
