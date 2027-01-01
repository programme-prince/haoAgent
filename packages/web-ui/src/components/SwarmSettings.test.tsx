import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "i18next";
import { afterEach, describe, expect, it } from "vitest";
import type { FormationSpec } from "@haoagent/shared";
import { FormationTemplatesCard } from "./SwarmSettings.js";

const templates: FormationSpec[] = [
  { id: "relay", description: "Sequential handoff chain", requiresHeterogeneousReview: false, usesMultipleWorktrees: false },
  { id: "pincer", description: "Parallel module implementation", requiresHeterogeneousReview: true, usesMultipleWorktrees: true },
  { id: "race", description: "Parallel race", requiresHeterogeneousReview: true, usesMultipleWorktrees: true },
  { id: "cover", description: "Lockstep pairs", requiresHeterogeneousReview: true, usesMultipleWorktrees: false },
];

afterEach(async () => {
  if (i18n.language !== "zh-CN") await i18n.changeLanguage("zh-CN");
});

describe("FormationTemplatesCard (MVP usage & copy)", () => {
  it("renders localized zh-CN descriptions, usage notes and pills without toggle controls", async () => {
    await i18n.changeLanguage("zh-CN");
    const html = renderToStaticMarkup(React.createElement(FormationTemplatesCard, { formations: templates }));
    expect(html).toContain("编队模板");
    expect(html).toContain("怎么用编队");
    expect(html).toContain("串行接力：后一步在前一步成果上继续。");
    expect(html).toContain("钳形：多个 Bot 并行实现不同模块");
    expect(html).toContain("需异构审查");
    expect(html).toContain("多 Worktree");
    expect(html).toContain("/formation pincer 实现设置页导出并补文档");
    expect(html).toContain("自动编排 vs 手动");
    expect(html).toContain("submit_formation_review");
    expect(html).not.toContain('type="checkbox"');
    expect(html).not.toContain("<input");
    expect(html).not.toContain("<select");
  });

  it("renders localized en-US descriptions", async () => {
    await i18n.changeLanguage("en-US");
    const html = renderToStaticMarkup(React.createElement(FormationTemplatesCard, { formations: templates }));
    expect(html).toContain("Formation templates");
    expect(html).toContain("How to use formations");
    expect(html).toContain("Sequential handoff: each step builds on the previous result.");
    expect(html).toContain("Pincer: parallel module implementation followed by a unified review pass.");
    expect(html).toContain("Auto vs manual");
    expect(html).toContain("/formation help");
    expect(html).not.toContain('type="checkbox"');
    expect(html).not.toContain("<input");
    expect(html).not.toContain("<select");
  });
});
