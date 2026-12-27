import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BotConfig, TokenMilestonesResponse } from "@haoagent/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TokenBadgeModal } from "./TokenBadgeModal.js";
import {
  buildUsageFilterOptions,
  buildUsageQueryParams,
  computeUsageLastPage,
  resolveCompactSessionMetric,
  UsageFilterChips,
  UsageMilestoneCard,
  UsagePanel,
} from "./UsagePanel.js";

const sampleBots: BotConfig[] = [
  {
    id: "maomao",
    name: "毛毛",
    role: "dev",
    persona: "",
    personaPath: "",
    memoryPath: "",
    avatar: "",
    runtimeType: "mock",
    runtimeConfig: {},
    workspaceRoot: "",
    isMaster: false,
    extraMcpServers: [],
    approvalPolicy: "ask-all",
    enabled: true,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
  },
];

const sampleMilestones: TokenMilestonesResponse = {
  totalTokens: 12_500_000,
  totalInput: 10_000_000,
  totalOutput: 2_500_000,
  highestUnlockedId: "10m",
  celebratedId: "10m",
  recentDailyAverage: 1_000_000,
  platforms: [
    {
      runtime: "claude-sdk",
      label: "Claude",
      tokens: 12_500_000,
      input: 10_000_000,
      output: 2_500_000,
      share: 1,
    },
  ],
  milestones: [
    { id: "1m", threshold: 1_000_000, unlocked: true, achievedAt: "2026-12-01T00:00:00Z" },
    { id: "10m", threshold: 10_000_000, unlocked: true, achievedAt: "2026-12-10T00:00:00Z" },
    { id: "100m", threshold: 100_000_000, unlocked: false, achievedAt: null },
  ],
};

describe("UsagePanel helpers", () => {
  it("builds server query params with botId and model only in non-compact mode", () => {
    const full = buildUsageQueryParams({
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-08T00:00:00.000Z",
      compact: false,
      page: 2,
      botFilter: "maomao",
      modelFilter: "claude-sonnet-4-5",
    });
    expect(full.get("from")).toBe("2026-12-01T00:00:00.000Z");
    expect(full.get("to")).toBe("2026-12-08T00:00:00.000Z");
    expect(full.get("page")).toBe("2");
    expect(full.get("botId")).toBe("maomao");
    expect(full.get("model")).toBe("claude-sonnet-4-5");

    const empty = buildUsageQueryParams({ compact: false, page: 0, botFilter: "", modelFilter: "" });
    expect(empty.get("page")).toBe("0");
    expect(empty.has("botId")).toBe(false);
    expect(empty.has("model")).toBe(false);

    const compact = buildUsageQueryParams({
      from: "2026-12-01T00:00:00.000Z",
      compact: true,
      page: 3,
      botFilter: "maomao",
      modelFilter: "claude-sonnet-4-5",
      scope: "all",
      sourceFilter: "dsh",
      projectFilter: "d:/proj",
    });
    expect(compact.get("from")).toBe("2026-12-01T00:00:00.000Z");
    expect(compact.get("scope")).toBe("all");
    expect(compact.has("page")).toBe(false);
    expect(compact.has("botId")).toBe(false);
    expect(compact.has("model")).toBe(false);
    expect(compact.has("source")).toBe(false);
    expect(compact.has("project")).toBe(false);

    const compactDefault = buildUsageQueryParams({ compact: true });
    expect(compactDefault.get("scope")).toBe("all");

    const global = buildUsageQueryParams({
      compact: false,
      page: 0,
      scope: "external",
      sourceFilter: "dsh",
      projectFilter: "d:/desktop/agent/haoagent",
    });
    expect(global.get("scope")).toBe("external");
    expect(global.get("source")).toBe("dsh");
    expect(global.get("project")).toBe("d:/desktop/agent/haoagent");
  });

  it("keeps facet dropdown options stable and retains active selection across time ranges", () => {
    const botOptions = buildUsageFilterOptions(
      ["maomao", "haohao"],
      "ghost",
      (id) => (id === "maomao" ? "毛毛" : id),
      "全部 Bot"
    );
    expect(botOptions.map((o) => o.value)).toEqual(["", "maomao", "haohao", "ghost"]);
    expect(botOptions[0].label).toBe("全部 Bot");
    expect(botOptions[1]).toMatchObject({ value: "maomao", label: "毛毛", keywords: "毛毛 maomao" });
    expect(botOptions[3]).toMatchObject({ value: "ghost", label: "ghost" });

    // Does not duplicate when active value is already present
    const modelOptions = buildUsageFilterOptions(
      ["gpt-5", "claude-sonnet-4-5"],
      "gpt-5",
      (m) => m,
      "全部模型"
    );
    expect(modelOptions.map((o) => o.value)).toEqual(["", "gpt-5", "claude-sonnet-4-5"]);
  });

  it("clamps last page using server total when available and falls back to rows.records", () => {
    expect(computeUsageLastPage({ rows: [], total: 0 })).toBe(0);
    expect(computeUsageLastPage({ rows: [], total: 20 })).toBe(0);
    expect(computeUsageLastPage({ rows: [], total: 21 })).toBe(1);
    expect(
      computeUsageLastPage({
        rows: [
          { botId: "a", channelId: "c", runtime: "mock", model: "m", at: "", input: 1, output: 1, cached: 0, records: 45 },
        ],
      })
    ).toBe(2);
  });

  it("resolves compact session counts accurately across internal, external, and daily-aggregate rows", () => {
    const t = (key: string, opts?: Record<string, string | number>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key;

    expect(
      resolveCompactSessionMetric(
        {
          rows: [],
          sessionCounts: { internal: 12, external: 34, sources: 4, hasDailyAggregates: true },
        },
        t,
        "zh-CN"
      )
    ).toEqual({
      value: "46",
      title: 'usage.metrics.sessionsTooltipAllNoDaily:{"internal":"12","external":"34","sources":"4"}',
    });

    expect(
      resolveCompactSessionMetric(
        {
          rows: [],
          sessionCounts: { internal: 5, external: 7, sources: 2 },
        },
        t,
        "en-US"
      )
    ).toEqual({
      value: "12",
      title: 'usage.metrics.sessionsTooltipAll:{"internal":"5","external":"7","sources":"2"}',
    });

    expect(
      resolveCompactSessionMetric(
        {
          rows: [],
          sessionCounts: { internal: 0, external: 0, sources: 1, hasDailyAggregates: true },
        },
        t,
        "zh-CN"
      )
    ).toEqual({
      value: "—",
      title: "usage.metrics.sessionsTooltipDailyOnly",
    });

    // Legacy fallback ignores external rows with empty channelId
    expect(
      resolveCompactSessionMetric(
        {
          rows: [
            { botId: "a", channelId: "c1", runtime: "claude-sdk", origin: "internal", model: "m", at: "", input: 1, output: 1, cached: 0, records: 1 },
            { botId: "", channelId: "", runtime: "claude", origin: "external", model: "m", at: "", input: 1, output: 1, cached: 0, records: 1 },
            { botId: "a", channelId: "c2", runtime: "codex-app", origin: "internal", model: "m", at: "", input: 1, output: 1, cached: 0, records: 1 },
          ],
        },
        t,
        "zh-CN"
      )
    ).toEqual({
      value: "2",
      title: 'usage.metrics.sessionsTooltipInternal:{"internal":"2"}',
    });
  });
});

describe("UsagePanel subcomponents", () => {
  it("renders collapsed milestone progress card by default and expands full badge wall on demand", () => {
    const collapsedHtml = renderToStaticMarkup(
      <UsageMilestoneCard
        data={sampleMilestones}
        expanded={false}
        onToggleExpanded={() => {}}
        onOpenBadge={() => {}}
      />
    );
    expect(collapsedHtml).toContain("usage-milestone-strip");
    expect(collapsedHtml).toContain('aria-expanded="false"');
    expect(collapsedHtml).toContain('role="progressbar"');
    expect(collapsedHtml).toContain("含 haoAgent 与外部 CLI 用量");
    expect(collapsedHtml).not.toContain("token-wall-grid");

    const expandedHtml = renderToStaticMarkup(
      <UsageMilestoneCard
        data={sampleMilestones}
        expanded
        onToggleExpanded={() => {}}
        onOpenBadge={() => {}}
      />
    );
    expect(expandedHtml).toContain('aria-expanded="true"');
    expect(expandedHtml).toContain("token-wall-grid");
    expect(expandedHtml).toContain("--wall-index:0");
    expect(expandedHtml).toContain("--wall-index:1");
    expect(expandedHtml).toContain("--wall-aura-secondary:");
    expect(expandedHtml).toContain("token-wall-medal-art");
    // Sheen overlay is rendered only for unlocked medals (2 unlocked in sampleMilestones).
    expect(expandedHtml.match(/class="token-wall-sheen"/g)).toHaveLength(2);
    expect(expandedHtml).toContain("is-current");
    expect(expandedHtml).toContain("is-next");
    expect(expandedHtml).toContain("is-locked");
  });

  it("defines badge wall entrance, ambient, interaction, and reduced-motion CSS rules", () => {
    const cssPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "token-badges.css");
    const css = fs.readFileSync(cssPath, "utf8");
    for (const keyframe of [
      "token-wall-container-enter",
      "token-wall-card-enter",
      "token-wall-medal-pop",
      "token-wall-check-pop",
      "token-wall-sheen-sweep",
      "token-wall-sheen-hover",
      "token-wall-aura-breathe",
      "token-wall-current-aura-breathe",
      "token-wall-current-rim",
      "token-wall-halo-spin",
      "token-wall-charge-breathe",
      "token-wall-charge-ripple",
    ]) {
      expect(css, keyframe).toContain(`@keyframes ${keyframe}`);
    }
    const reducedBlock = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reducedBlock).toContain(".token-wall");
    expect(reducedBlock).toContain(".token-wall-card");
    expect(reducedBlock).toContain(".token-wall-sheen::before");
    expect(reducedBlock).toContain(".token-wall-card.is-current .token-wall-medal::before");
    expect(reducedBlock).toContain(".token-wall-card.is-next .token-wall-medal::before");
    expect(reducedBlock).toContain("animation: none;");
  });

  it("renders celebratory effects for unlocked/current modal badges and stays restrained for preview", () => {
    const heroData: TokenMilestonesResponse = {
      ...sampleMilestones,
      totalTokens: 3_500_000_000,
      highestUnlockedId: "35y",
      celebratedId: "35y",
      milestones: [
        { id: "1m", threshold: 1_000_000, unlocked: true, achievedAt: "2026-12-01T00:00:00Z" },
        { id: "35y", threshold: 3_500_000_000, unlocked: true, achievedAt: "2026-12-26T00:00:00Z" },
        { id: "40y", threshold: 4_000_000_000, unlocked: false, achievedAt: null },
      ],
    };

    const currentHtml = renderToStaticMarkup(
      <TokenBadgeModal data={heroData} milestoneId="35y" onSelectMilestone={() => {}} onClose={() => {}} />
    );
    expect(currentHtml).toContain("token-badge-modal is-unlocked is-current is-hero");
    expect(currentHtml).toContain("has-shimmer");
    expect(currentHtml).toContain("token-badge-medal-enter");
    expect(currentHtml).toContain("token-badge-medal-glow");
    expect(currentHtml).toContain("token-badge-medal-rays");
    expect(currentHtml).toContain("token-badge-medal-halo");
    expect(currentHtml).toContain("token-badge-medal-sheen");
    expect(currentHtml.match(/class="token-badge-sparkle s\d+"/g)).toHaveLength(6);

    const unlockedHtml = renderToStaticMarkup(
      <TokenBadgeModal data={heroData} milestoneId="1m" onSelectMilestone={() => {}} onClose={() => {}} />
    );
    expect(unlockedHtml).toContain("token-badge-modal is-unlocked");
    expect(unlockedHtml).not.toContain("is-current");
    expect(unlockedHtml).not.toContain("token-badge-medal-rays");
    expect(unlockedHtml).toContain("token-badge-medal-halo");
    expect(unlockedHtml).toContain("token-badge-medal-sheen");
    // 1m has 3 forging stars at 3.5B tokens, so it renders the full 6-sparkle set.
    expect(unlockedHtml.match(/class="token-badge-sparkle s\d+"/g)).toHaveLength(6);

    const unlockedZeroStarData: TokenMilestonesResponse = {
      ...sampleMilestones,
      totalTokens: 1_100_000,
      highestUnlockedId: "10m",
      celebratedId: "10m",
      milestones: [
        { id: "1m", threshold: 1_000_000, unlocked: true, achievedAt: "2026-12-01T00:00:00Z" },
        { id: "10m", threshold: 10_000_000, unlocked: true, achievedAt: "2026-12-02T00:00:00Z" },
      ],
    };
    const unlockedZeroStarHtml = renderToStaticMarkup(
      <TokenBadgeModal data={unlockedZeroStarData} milestoneId="1m" onSelectMilestone={() => {}} onClose={() => {}} />
    );
    expect(unlockedZeroStarHtml).not.toContain("token-badge-medal-rays");
    expect(unlockedZeroStarHtml.match(/class="token-badge-sparkle s\d+"/g)).toHaveLength(4);

    const previewHtml = renderToStaticMarkup(
      <TokenBadgeModal data={heroData} milestoneId="40y" onSelectMilestone={() => {}} onClose={() => {}} />
    );
    expect(previewHtml).toContain("token-badge-modal is-preview");
    expect(previewHtml).not.toContain("token-badge-medal-rays");
    expect(previewHtml).not.toContain("token-badge-medal-halo");
    expect(previewHtml).not.toContain("token-badge-medal-sheen");
    expect(previewHtml).not.toContain("token-badge-sparkles");
  });

  it("defines badge modal ambient, medal, sheen, sparkle, and reduced-motion CSS rules", () => {
    const cssPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "token-badges.css");
    const css = fs.readFileSync(cssPath, "utf8");
    for (const keyframe of [
      "token-badge-aura-breathe",
      "token-badge-aura-drift",
      "token-badge-current-rim",
      "token-badge-card-sheen",
      "token-badge-medal-pop",
      "token-badge-medal-pop-subtle",
      "token-badge-medal-glow-breathe",
      "token-badge-rays-spin",
      "token-badge-sheen-sweep",
      "token-badge-sparkle-twinkle",
    ]) {
      expect(css, keyframe).toContain(`@keyframes ${keyframe}`);
    }
    const reducedBlock = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    for (const selector of [
      ".token-badge-modal.is-current::after",
      ".token-badge-aura",
      ".token-badge-aura::after",
      ".token-badge-sheen::before",
      ".token-badge-medal-enter",
      ".token-badge-medal-glow",
      ".token-badge-medal-rays",
      ".token-badge-medal-halo",
      ".token-badge-medal-sheen::before",
      ".token-badge-sparkle",
    ]) {
      expect(reducedBlock, selector).toContain(selector);
    }
    expect(reducedBlock).toContain(".token-badge-sparkles");
    expect(reducedBlock).toContain(".token-badge-medal-sheen");
  });

  it("renders dismissible active filter chips and clear action only when filters are active", () => {
    const noneHtml = renderToStaticMarkup(
      <UsageFilterChips
        botFilter=""
        modelFilter=""
        botLabel={(id) => id}
        onClearBot={() => {}}
        onClearModel={() => {}}
        onClearAll={() => {}}
      />
    );
    expect(noneHtml).toBe("");

    const activeHtml = renderToStaticMarkup(
      <UsageFilterChips
        botFilter="maomao"
        modelFilter="claude-sonnet-4-5"
        sourceFilter="dsh"
        projectFilter="d:/work/haoagent"
        botLabel={(id) => (id === "maomao" ? "毛毛" : id)}
        sourceLabel={(s) => (s === "dsh" ? "DeepSeek Harness" : s)}
        projectLabel={() => "haoAgent"}
        onClearBot={() => {}}
        onClearModel={() => {}}
        onClearSource={() => {}}
        onClearProject={() => {}}
        onClearAll={() => {}}
      />
    );
    expect(activeHtml).toContain("usage-active-filters");
    expect(activeHtml).toContain("毛毛");
    expect(activeHtml).toContain("claude-sonnet-4-5");
    expect(activeHtml).toContain("DeepSeek Harness");
    expect(activeHtml).toContain("haoAgent");
    expect(activeHtml).toContain("usage-filter-clear");
  });

  it("keeps compact mode free of settings-only milestone strip and uses no native select", () => {
    const compactHtml = renderToStaticMarkup(
      <UsagePanel compact bots={sampleBots} milestones={sampleMilestones} />
    );
    expect(compactHtml).toContain("usage-compact");
    expect(compactHtml).not.toContain("usage-milestone-strip");
    expect(compactHtml).not.toContain("usage-filter-select");

    const fullHtml = renderToStaticMarkup(
      <UsagePanel bots={sampleBots} milestones={sampleMilestones} />
    );
    expect(fullHtml).toContain("usage-milestone-strip");
    expect(fullHtml).toContain('aria-expanded="false"');
    expect(fullHtml).toContain("usage-currency-btn");
    expect(fullHtml).toContain("usage-rescan-btn");
    expect(fullHtml).toContain("usage-toolbar");
    expect(fullHtml).not.toContain("<select");
  });
});
