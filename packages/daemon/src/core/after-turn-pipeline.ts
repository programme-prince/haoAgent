import crypto from "node:crypto";

export interface SkillCandidateDraft {
  id: string;
  channelId: string;
  name: string;
  description: string;
  markdown: string;
  toolCallCount: number;
  createdAt: string;
  status: "pending" | "accepted" | "dismissed";
}

export interface ThreadBrief {
  channelId: string;
  summary: string;
  updatedAt: string;
}

export interface AfterTurnPipelineDeps {
  toolCallThreshold?: number;
  summarize?: (input: { channelId: string; userPrompt: string; reply: string }) => Promise<string | null>;
  extractSkill?: (input: {
    channelId: string;
    userPrompt: string;
    reply: string;
    toolCallCount: number;
  }) => Promise<{ name: string; description: string; markdown: string } | null>;
}

/**
 * Non-blocking after-turn self-evolution pipeline:
 * - maintains compact incremental thread briefs for list previews & context recall
 * - proposes `SkillCandidate` drafts once a thread crosses the tool-call threshold
 *   (never silently writes or overwrites user skills on disk)
 */
export class AfterTurnPipeline {
  private readonly toolCallCounts = new Map<string, number>();
  private readonly lastExtractedAtCount = new Map<string, number>();
  private readonly briefs = new Map<string, ThreadBrief>();
  private readonly candidates = new Map<string, SkillCandidateDraft>();
  private readonly threshold: number;

  constructor(private readonly deps: AfterTurnPipelineDeps = {}) {
    this.threshold = Math.max(1, deps.toolCallThreshold ?? 8);
  }

  getBrief(channelId: string): ThreadBrief | null {
    return this.briefs.get(channelId) ?? null;
  }

  listCandidates(status?: SkillCandidateDraft["status"]): SkillCandidateDraft[] {
    const all = [...this.candidates.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return status ? all.filter((c) => c.status === status) : all;
  }

  resolveCandidate(id: string, status: "accepted" | "dismissed"): SkillCandidateDraft | null {
    const existing = this.candidates.get(id);
    if (!existing) return null;
    existing.status = status;
    return { ...existing };
  }

  async processTurn(input: {
    channelId: string;
    userPrompt: string;
    reply: string;
    toolCallsInTurn: number;
  }): Promise<{ brief?: ThreadBrief; candidate?: SkillCandidateDraft }> {
    const result: { brief?: ThreadBrief; candidate?: SkillCandidateDraft } = {};

    const nextCount = (this.toolCallCounts.get(input.channelId) ?? 0) + Math.max(0, input.toolCallsInTurn);
    this.toolCallCounts.set(input.channelId, nextCount);

    if (this.deps.summarize) {
      const summary = await this.deps.summarize({
        channelId: input.channelId,
        userPrompt: input.userPrompt,
        reply: input.reply,
      });
      if (summary?.trim()) {
        const brief: ThreadBrief = {
          channelId: input.channelId,
          summary: summary.trim().slice(0, 240),
          updatedAt: new Date().toISOString(),
        };
        this.briefs.set(input.channelId, brief);
        result.brief = brief;
      }
    }

    const lastAt = this.lastExtractedAtCount.get(input.channelId) ?? 0;
    if (this.deps.extractSkill && nextCount - lastAt >= this.threshold) {
      this.lastExtractedAtCount.set(input.channelId, nextCount);
      const draft = await this.deps.extractSkill({
        channelId: input.channelId,
        userPrompt: input.userPrompt,
        reply: input.reply,
        toolCallCount: nextCount,
      });
      if (draft?.name?.trim() && draft.markdown?.trim()) {
        const candidate: SkillCandidateDraft = {
          id: `skc_${crypto.randomBytes(5).toString("hex")}`,
          channelId: input.channelId,
          name: draft.name.trim(),
          description: draft.description.trim(),
          markdown: draft.markdown,
          toolCallCount: nextCount,
          createdAt: new Date().toISOString(),
          status: "pending",
        };
        this.candidates.set(candidate.id, candidate);
        result.candidate = candidate;
      }
    }

    return result;
  }
}
