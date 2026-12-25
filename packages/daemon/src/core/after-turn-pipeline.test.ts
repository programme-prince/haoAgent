import { describe, expect, it, vi } from "vitest";
import { AfterTurnPipeline } from "./after-turn-pipeline.js";

describe("AfterTurnPipeline", () => {
  it("updates incremental thread briefs and proposes SkillCandidate drafts only across threshold", async () => {
    const extractSkill = vi.fn(async () => ({
      name: "debug-oauth",
      description: "Reusable OAuth callback checklist",
      markdown: "# debug-oauth\nSteps...",
    }));
    const pipeline = new AfterTurnPipeline({
      toolCallThreshold: 4,
      summarize: async ({ userPrompt }) => `Brief: ${userPrompt}`,
      extractSkill,
    });

    const r1 = await pipeline.processTurn({
      channelId: "ch_1",
      userPrompt: "check logs",
      reply: "done",
      toolCallsInTurn: 2,
    });
    expect(r1.brief?.summary).toBe("Brief: check logs");
    expect(r1.candidate).toBeUndefined();
    expect(extractSkill).not.toHaveBeenCalled();

    const r2 = await pipeline.processTurn({
      channelId: "ch_1",
      userPrompt: "fix oauth callback",
      reply: "fixed",
      toolCallsInTurn: 3,
    });
    expect(r2.candidate?.name).toBe("debug-oauth");
    expect(r2.candidate?.status).toBe("pending");
    expect(pipeline.listCandidates("pending")).toHaveLength(1);

    const accepted = pipeline.resolveCandidate(r2.candidate!.id, "accepted");
    expect(accepted?.status).toBe("accepted");
  });
});
