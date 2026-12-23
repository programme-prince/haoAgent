import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { ChannelSessionStats } from "@haoagent/shared";
import { ComposerWorkspace } from "./ComposerWorkspace.js";

const directory = "D:\\projects\\haoAgent";
const git = { directory, ahead: 0, behind: 0, changes: [], worktrees: [] };
const props = { directory, bot: "haohao", onCopy: () => {} };
const emptyStats: ChannelSessionStats = {
  channelId: "ch", totalDurationMs: 0, activeTurnStartedAtMs: null, activeTurnPaused: false,
  genMs: 0, toolMs: 0, approvalWaitMs: 0,
  avgTtftMs: null, outputTps: null, totalInputTokens: 0, totalOutputTokens: 0,
  totalCachedTokens: null, cacheHitRate: null, totalCostUsd: null, hasUnpricedModels: false,
  unpricedModels: [], usdToCnyRate: 7.2, byModel: [], usageRecords: 0,
};

it("identifies the current worktree independently of the branch name", () => {
  const main = renderToStaticMarkup(<ComposerWorkspace {...props} git={{ ...git, mainWorktree: true, branch: "dev" }} />);
  expect(main).toContain("主工作树");
  expect(main).toContain(">dev<");
  const linked = renderToStaticMarkup(<ComposerWorkspace {...props} git={{ ...git, mainWorktree: false, branch: "main" }} />);
  expect(linked).toContain("关联工作树");
  expect(linked).toContain(">main<");
});

it("keeps the full path available without inventing missing Git information", () => {
  const plain = renderToStaticMarkup(<ComposerWorkspace {...props} />);
  expect(plain).toContain(directory);
  expect(plain).toContain(">haoAgent<");
  expect(plain).not.toContain("工作树");
  expect(plain).not.toContain("mono");
  const detached = renderToStaticMarkup(<ComposerWorkspace {...props} git={{ ...git, branch: "(detached)" }} />);
  expect(detached).toContain("HEAD 已分离");
  expect(detached).not.toContain("工作树");
});

it("shows a pending meter while a fresh session runs and nothing once it is idle", () => {
  const busy = renderToStaticMarkup(<ComposerWorkspace {...props} stats={emptyStats} busy />);
  expect(busy).toContain("统计中");
  const idle = renderToStaticMarkup(<ComposerWorkspace {...props} stats={emptyStats} />);
  expect(idle).not.toContain("统计中");
  expect(idle).not.toContain("composer-session-stats");
});

it("renders real usage as soon as a streaming session reports it", () => {
  const stats: ChannelSessionStats = {
    ...emptyStats, totalInputTokens: 12_000, totalOutputTokens: 300, totalCachedTokens: 9_000,
    cacheHitRate: 0.75, usageRecords: 1,
  };
  const html = renderToStaticMarkup(<ComposerWorkspace {...props} stats={stats} busy />);
  expect(html).not.toContain("统计中");
  expect(html).toContain("12K");
  expect(html).toContain("75%");
});
