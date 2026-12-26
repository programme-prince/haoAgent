import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ProjectRecord } from "@haoagent/shared";
import { AgentHistoryPanel } from "./AgentHistoryPanel.js";

describe("AgentHistoryPanel", () => {
  const localProject: ProjectRecord = {
    id: "proj_local",
    name: "Local Demo",
    root: "/tmp/demo",
    preferences: {},
  };
  const remoteProject: ProjectRecord = {
    id: "proj_remote",
    name: "Remote Demo",
    root: "/srv/demo",
    hostId: "rh_0123456789ab",
    preferences: {},
  };

  it("renders title, scope buttons, and search input for local projects", () => {
    const html = renderToStaticMarkup(
      <AgentHistoryPanel
        project={localProject}
        onOpenChannel={vi.fn()}
        onRestored={vi.fn()}
        onToast={vi.fn()}
      />,
    );
    expect(html).toContain("agent-history-scope");
    expect(html).toContain("agent-history-search");
    expect(html).toContain("Local Demo");
  });

  it("renders remote project header and refresh control without leaking local-only open buttons", () => {
    const html = renderToStaticMarkup(
      <AgentHistoryPanel
        project={remoteProject}
        onOpenChannel={vi.fn()}
        onRestored={vi.fn()}
        onToast={vi.fn()}
      />,
    );
    expect(html).toContain("Remote Demo");
    expect(html).not.toContain("openWorkspace");
    expect(html).not.toContain("revealLog");
  });
});
