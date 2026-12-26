import { describe, expect, it } from "vitest";
import type { MemoryExperience, MemoryFact, MemorySearchHit } from "@haoagent/shared";
import { assembleMemoryInjection } from "./injection.js";

const HAN_RE = /[\u4e00-\u9fff]/;

const sampleFact: MemoryFact = {
  id: "fact_1",
  scope: "user",
  category: "identity",
  text: "User is a software engineer",
  importance: 0.9,
  confidence: 1,
  source: "user",
  tags: [],
  proactive: true,
  alwaysInject: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  lastConfirmedAt: "2026-01-01T00:00:00.000Z",
};

const sampleExp: MemoryExperience = {
  id: "exp_1",
  scope: "bot",
  title: "Migration Project",
  summary: "Migrated service to SQLite",
  details: ["Zero downtime cutover"],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const sampleHits: MemorySearchHit[] = [
  {
    type: "experience",
    id: "exp_1",
    scope: "bot",
    text: "Migration Project",
    title: "Migration Project",
    summary: "Migrated service to SQLite",
    matchedDetail: "Zero downtime cutover",
    score: 0.92,
    matchedBy: "keyword",
  },
];

describe("assembleMemoryInjection bilingual templates", () => {
  it("renders Chinese recall and inventory templates by default", () => {
    const recall = assembleMemoryInjection({
      query: "tell me about my email and migration",
      allInjectableFacts: [sampleFact],
      allExperiences: [sampleExp],
      searchHits: sampleHits,
      lockedPrivateLabels: ["email"],
    });
    expect(recall.text).toContain("[长期记忆（自动召回");
    expect(recall.text).toContain("概述:");
    expect(recall.text).toContain("隐私保险库");

    const inv = assembleMemoryInjection({
      query: "what do you know about me?",
      allInjectableFacts: [sampleFact],
      allExperiences: [sampleExp],
      searchHits: [],
    });
    expect(inv.inventoryMode).toBe(true);
    expect(inv.text).toContain("[长期记忆索引");
    expect(inv.text).toContain("核心身份");

    const invWithPrivacy = assembleMemoryInjection({
      query: "what do you know about me?",
      allInjectableFacts: [sampleFact],
      allExperiences: [sampleExp],
      searchHits: [],
      lockedPrivateLabels: ["phone"],
    });
    expect(invWithPrivacy.text).toContain("已锁定隐私信息");
  });

  it("renders pure English recall and inventory templates for en-US", () => {
    const recall = assembleMemoryInjection({
      query: "tell me about my email and migration",
      allInjectableFacts: [sampleFact],
      allExperiences: [sampleExp],
      searchHits: sampleHits,
      lockedPrivateLabels: ["email"],
      locale: "en-US",
    });
    expect(recall.text).not.toMatch(HAN_RE);
    expect(recall.text).toContain("[Long-Term Memory (auto-recalled");
    expect(recall.text).toContain("[Personal/identity]");
    expect(recall.text).toContain("[Bot/experience]");
    expect(recall.text).toContain("Summary:");
    expect(recall.text).toContain("Relevant details:");
    expect(recall.text).toContain("[Privacy Vault]");

    const inv = assembleMemoryInjection({
      query: "what do you know about me?",
      allInjectableFacts: [sampleFact],
      allExperiences: [sampleExp],
      searchHits: [],
      locale: "en-US",
    });
    expect(inv.inventoryMode).toBe(true);
    expect(inv.text).not.toMatch(HAN_RE);
    expect(inv.text).toContain("[Long-Term Memory Index");
    expect(inv.text).toContain("[Core Identity]");
    expect(inv.text).toContain("1 long-term fact and 1 experience recorded");
    expect(inv.text).toContain("call list_facts and list_experiences first");

    const invWithPrivacy = assembleMemoryInjection({
      query: "what do you know about me?",
      allInjectableFacts: [sampleFact],
      allExperiences: [sampleExp],
      searchHits: [],
      lockedPrivateLabels: ["phone"],
      locale: "en-US",
    });
    expect(invWithPrivacy.text).not.toMatch(HAN_RE);
    expect(invWithPrivacy.text).toContain("1 locked private memory item is stored");
  });
});
