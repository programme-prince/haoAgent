import { describe, expect, it } from "vitest";
import { resolveInspectorTab } from "./components/Inspector.js";

describe("resolveInspectorTab", () => {
  it("非项目会话保持请求的 tab", () => {
    expect(resolveInspectorTab("overview", { isDm: true, projectSession: false, homeRequested: false }))
      .toBe("overview");
    expect(resolveInspectorTab("files", { isDm: true, projectSession: false, homeRequested: false }))
      .toBe("files");
  });

  it("agent history follows the project session or a project opened from the sidebar", () => {
    expect(resolveInspectorTab("agent-history", { isDm: false, projectSession: true, homeRequested: false }))
      .toBe("agent-history");
    expect(resolveInspectorTab("agent-history", { isDm: true, projectSession: false, homeRequested: false }))
      .toBe("overview");
    expect(resolveInspectorTab("agent-history", { isDm: false, projectSession: false, homeRequested: false, historyProject: true }))
      .toBe("agent-history");
  });

  it("项目会话默认落在文件", () => {
    expect(resolveInspectorTab("overview", { isDm: true, projectSession: true, homeRequested: false }))
      .toBe("files");
  });

  it("项目会话里用户显式点主页后显示主页", () => {
    expect(resolveInspectorTab("overview", { isDm: true, projectSession: true, homeRequested: true }))
      .toBe("overview");
  });

  it("项目会话里其他 tab 不受影响", () => {
    expect(resolveInspectorTab("timeline", { isDm: true, projectSession: true, homeRequested: false }))
      .toBe("timeline");
    expect(resolveInspectorTab("git", { isDm: true, projectSession: true, homeRequested: false }))
      .toBe("git");
  });

  it("未绑定项目的群聊没有 Git/PR tab，回退到主页", () => {
    expect(resolveInspectorTab("git", { isDm: false, projectSession: false, homeRequested: false }))
      .toBe("overview");
    expect(resolveInspectorTab("pr", { isDm: false, projectSession: false, homeRequested: false }))
      .toBe("overview");
  });

  it("绑定项目的群聊支持 Git 与 PR tab", () => {
    expect(resolveInspectorTab("git", { isDm: false, projectSession: true, homeRequested: false }))
      .toBe("git");
    expect(resolveInspectorTab("pr", { isDm: false, projectSession: true, homeRequested: false }))
      .toBe("pr");
  });
});
