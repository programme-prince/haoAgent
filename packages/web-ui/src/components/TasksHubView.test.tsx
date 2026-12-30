import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import "../test-setup.js";
import { i18n } from "../i18n/index.js";
import { PlanWeaveView } from "./PlanWeaveView.js";
import { TASKS_TABS, TasksHubView, type TasksTab } from "./TasksHubView.js";

const HAN_RE = /[\u4e00-\u9fff]/;

function renderTasksHub(activeTab: TasksTab) {
  return renderToStaticMarkup(
    React.createElement(TasksHubView, {
      activeTab,
      onTabChange: () => {},
      activeChannelId: "ch-1",
      activeChannel: null,
      bots: [],
      channels: [],
      onOpenChannel: () => {},
      workspaceRoot: undefined,
      onOpenSession: () => {},
      onToast: () => {},
    })
  );
}

describe("TasksHubView", () => {
  it("renders accessible tablist and active tabpanel for each tab in zh-CN and en-US", async () => {
    const prevLang = i18n.language;
    try {
      for (const locale of ["zh-CN", "en-US"] as const) {
        await i18n.changeLanguage(locale);
        for (const tab of TASKS_TABS) {
          const html = renderTasksHub(tab);
          expect(html).toContain('role="tablist"');
          expect(html.match(/role="tab"/g)?.length).toBe(3);
          expect(html.match(/aria-selected="true"/g)?.length).toBe(1);
          expect(html.match(/aria-selected="false"/g)?.length).toBe(2);
          expect(html).toContain(`id="tasks-tab-${tab}"`);
          expect(html).toContain(`aria-controls="tasks-panel-${tab}"`);
          expect(html).toContain(`id="tasks-panel-${tab}"`);
          expect(html).toContain('role="tabpanel"');
          expect(html).toContain(`aria-labelledby="tasks-tab-${tab}"`);
          if (locale === "zh-CN") {
            expect(html).toContain("<h2>任务</h2>");
            expect(html).toContain("工作事项");
            expect(html).toContain("项目看板");
            expect(html).toContain("计划编排");
          } else {
            expect(html).toContain("<h2>Tasks</h2>");
            expect(html).toContain("Work Items");
            expect(html).toContain("Project Boards");
            expect(html).toContain("Plan-Weave");
            expect(HAN_RE.test(html), `Unexpected Chinese text in en-US ${tab} tab`).toBe(false);
          }
        }
      }
    } finally {
      await i18n.changeLanguage(prevLang || "zh-CN");
    }
  });

  it("uses a single embedded PlanWeaveView container without nested hub-view and exposes accessible toolbar", async () => {
    const prevLang = i18n.language;
    try {
      for (const locale of ["zh-CN", "en-US"] as const) {
        await i18n.changeLanguage(locale);
        const expectedRefresh = locale === "zh-CN" ? "刷新" : "Refresh";
        const embeddedHtml = renderTasksHub("plan");
        expect(embeddedHtml).toContain("plan-weave-embedded");
        expect(embeddedHtml).toContain("plan-weave-embedded-bar");
        expect(embeddedHtml).toContain("plan-weave-head-info");
        expect(embeddedHtml).toContain("plan-weave-actions");
        expect(embeddedHtml).toContain("plan-weave-refresh-btn");
        expect(embeddedHtml).toContain(`aria-label="${expectedRefresh}"`);
        expect(embeddedHtml).toContain(`title="${expectedRefresh}"`);
        expect(embeddedHtml).not.toContain('class="hub-view"');

        const standaloneHtml = renderToStaticMarkup(
          React.createElement(PlanWeaveView, {
            initialWorkspaceRoot: "/repo/demo",
            onToast: () => {},
          })
        );
        expect(standaloneHtml).toContain("hub-view-head plan-weave-head");
        expect(standaloneHtml).toContain("plan-weave-head-info");
        expect(standaloneHtml).toContain("plan-weave-actions");
        expect(standaloneHtml).toContain("plan-weave-refresh-btn");
        expect(standaloneHtml).toContain(`aria-label="${expectedRefresh}"`);
        expect(standaloneHtml).toContain(`title="${expectedRefresh}"`);
      }
    } finally {
      await i18n.changeLanguage(prevLang || "zh-CN");
    }
  });

  it("consolidates App.tsx left rail into a single tasks entry", () => {
    const srcDir = fileURLToPath(new URL("../", import.meta.url));
    const appSource = readFileSync(join(srcDir, "App.tsx"), "utf8");
    expect(appSource).toContain('type WorkspaceView = "chat" | "tasks" | "automations" | "skills" | "onboarding";');
    expect(appSource).toContain('title={tc("topbar.viewTasks")}');
    expect(appSource).not.toContain('topbar.viewItems');
    expect(appSource).not.toContain('topbar.viewBoards');
    expect(appSource).not.toContain('topbar.viewPlan');
    expect(appSource).toContain('setTasksTab("items");');
    expect(appSource).toContain('setWorkspaceView("tasks");');
  });
});
