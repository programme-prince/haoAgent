import type { ChannelRecord, GitWorkspace } from "@haoagent/shared";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Inspector, resolveInspectorTab, type InspectorTab } from "./components/Inspector.js";

const group: ChannelRecord = {
  id: "group",
  type: "group",
  name: "Git group",
  masterBotId: null,
  memberBotIds: [],
  workspaceRoot: "/repo",
  maxHops: 4,
  archived: false,
  createdAt: "",
  updatedAt: "",
};

function renderInspector(channel: ChannelRecord, activeTab: InspectorTab, git?: GitWorkspace) {
  return renderToStaticMarkup(React.createElement(Inspector, {
    activeChannel: channel,
    activeTab,
    git: { git, marks: new Map(), refresh: vi.fn(), applyGit: vi.fn() },
    channels: [channel],
    bots: [],
    runtimes: [],
    mcpServers: [],
    systemInfo: null,
    onTabChange: vi.fn(),
    onWorktree: vi.fn(),
    onRefresh: vi.fn(),
    onOpenAgentHistoryChannel: vi.fn(),
    onAgentHistoryRestored: vi.fn(),
    onChannelDeleted: vi.fn(),
    onBotDeleted: vi.fn(),
    onToast: vi.fn(),
  }));
}

describe("resolveInspectorTab", () => {
  it("非项目会话保持请求的 tab", () => {
    expect(resolveInspectorTab("overview", { hasGitTabs: true, projectSession: false, homeRequested: false }))
      .toBe("overview");
    expect(resolveInspectorTab("files", { hasGitTabs: true, projectSession: false, homeRequested: false }))
      .toBe("files");
  });

  it("agent history follows the project session or a project opened from the sidebar", () => {
    expect(resolveInspectorTab("agent-history", { hasGitTabs: false, projectSession: true, homeRequested: false }))
      .toBe("agent-history");
    expect(resolveInspectorTab("agent-history", { hasGitTabs: true, projectSession: false, homeRequested: false }))
      .toBe("overview");
    expect(resolveInspectorTab("agent-history", { hasGitTabs: false, projectSession: false, homeRequested: false, historyProject: true }))
      .toBe("agent-history");
  });

  it("项目会话默认落在文件", () => {
    expect(resolveInspectorTab("overview", { hasGitTabs: true, projectSession: true, homeRequested: false }))
      .toBe("files");
  });

  it("项目会话里用户显式点主页后显示主页", () => {
    expect(resolveInspectorTab("overview", { hasGitTabs: true, projectSession: true, homeRequested: true }))
      .toBe("overview");
  });

  it("项目会话里其他 tab 不受影响", () => {
    expect(resolveInspectorTab("timeline", { hasGitTabs: true, projectSession: true, homeRequested: false }))
      .toBe("timeline");
    expect(resolveInspectorTab("git", { hasGitTabs: true, projectSession: true, homeRequested: false }))
      .toBe("git");
  });

  it("Git and PR fall back to overview when status is unavailable", () => {
    expect(resolveInspectorTab("git", { hasGitTabs: false, projectSession: false, homeRequested: false }))
      .toBe("overview");
    expect(resolveInspectorTab("pr", { hasGitTabs: false, projectSession: false, homeRequested: false }))
      .toBe("overview");
  });

  it("Git repositories support Git and PR tabs", () => {
    expect(resolveInspectorTab("git", { hasGitTabs: true, projectSession: true, homeRequested: false }))
      .toBe("git");
    expect(resolveInspectorTab("pr", { hasGitTabs: true, projectSession: true, homeRequested: false }))
      .toBe("pr");
  });
});

describe("Git tabs in the group inspector", () => {
  const remoteGroup = { ...group, projectId: "remote-project", hostId: "remote-host" };
  const workspace = { directory: "/repo", branch: "review-branch", ahead: 0, behind: 0, worktrees: [], changes: [] };

  beforeEach(() => vi.stubGlobal("window", {}));
  afterEach(() => vi.unstubAllGlobals());

  it.each([["local", group], ["remote", remoteGroup]] as const)("renders Git and PR tabs for %s Git groups", (_kind, channel) => {
    const git = { ...workspace, hasGit: true };
    const changes = renderInspector(channel, "git", git);
    expect(changes).toContain("<span>Git</span>");
    expect(changes).toContain("<span>PR</span>");
    expect(changes).toContain("review-branch");
    const pullRequests = renderInspector(channel, "pr", git);
    expect(pullRequests).toMatch(/aria-selected="true"[^>]*>(?:(?!<\/button>).)*<span>PR<\/span>/);
    expect(pullRequests).toContain('class="git-pane"');
  });

  it("hides Git and PR for non-repositories and remote groups without Git access", () => {
    for (const html of [
      renderInspector(group, "git", { ...workspace, hasGit: false }),
      renderInspector(remoteGroup, "pr", { ...workspace, hasGit: false, directory: "" }),
      renderInspector(remoteGroup, "git"),
    ]) {
      expect(html).not.toContain("<span>Git</span>");
      expect(html).not.toContain("<span>PR</span>");
      expect(html).not.toContain('class="git-pane"');
    }
  });
});
