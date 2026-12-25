import { describe, expect, it } from "vitest";
import { evaluateBudgetBreaker, FORMATION_TEMPLATES, SwarmStallSentinel } from "./swarm-guard.js";

describe("swarm-guard", () => {
  it("wakes coordinator after stall threshold with cooldown and maxWakes cap", () => {
    const sentinel = new SwarmStallSentinel({
      stallThresholdMs: 180_000,
      cooldownMs: 600_000,
      maxWakes: 2,
    });
    const stalled = { anyBusy: false, pendingDeliveries: 0, hasOpenWork: true };

    expect(sentinel.evaluate("g1", stalled, 0).shouldWake).toBe(false);
    expect(sentinel.evaluate("g1", stalled, 179_000).shouldWake).toBe(false);
    expect(sentinel.evaluate("g1", stalled, 180_000)).toEqual({ shouldWake: true, wakeCount: 1 });

    // Cooldown prevents immediate re-wake
    expect(sentinel.evaluate("g1", stalled, 200_000).shouldWake).toBe(false);
    expect(sentinel.evaluate("g1", stalled, 500_000).shouldWake).toBe(false);
    expect(sentinel.evaluate("g1", stalled, 800_000)).toEqual({ shouldWake: true, wakeCount: 2 });

    // Capped at maxWakes = 2
    expect(sentinel.evaluate("g1", stalled, 2_000_000).shouldWake).toBe(false);
    expect(sentinel.evaluate("g1", stalled, 3_000_000).shouldWake).toBe(false);
  });

  it("exposes formation templates and budget circuit breaker", () => {
    expect(FORMATION_TEMPLATES.race.usesMultipleWorktrees).toBe(true);
    expect(FORMATION_TEMPLATES.pincer.requiresHeterogeneousReview).toBe(true);
    expect(evaluateBudgetBreaker(4.5, 5).tripped).toBe(false);
    expect(evaluateBudgetBreaker(5.0, 5).tripped).toBe(true);
  });
});
