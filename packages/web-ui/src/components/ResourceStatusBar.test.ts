import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "i18next";
import { afterEach, describe, expect, it } from "vitest";
import type { SystemMetricsSnapshot, TerminalDaemonSessionInfo } from "@haoagent/shared";
import {
  ResourcePopoverContent,
  ResourceStatusBar,
  computeBreakdownSegments,
  computeMemoryUsagePercent,
  formatCpuPercent,
  groupWorkspaceResources,
} from "./ResourceStatusBar.js";
import { buildPtyRowModels } from "./ResourcePtyPanel.js";

const SAMPLE_SNAPSHOT: SystemMetricsSnapshot = {
  sampledAt: "2027-01-02T00:00:00.000Z",
  host: {
    cpuPercent: 34.5,
    cpuCoreCount: 8,
    loadAverage1m: 1.42,
    usedMemoryBytes: 8 * 1024 ** 3,
    totalMemoryBytes: 16 * 1024 ** 3,
    availableMemorySource: "win32_os",
  },
  haoagent: {
    main: 120 * 1024 ** 2,
    daemon: 90 * 1024 ** 2,
    renderers: [{ pid: 200, memoryBytes: 210 * 1024 ** 2 }],
    utility: 80 * 1024 ** 2,
    totalMemoryBytes: 500 * 1024 ** 2,
    desktopMetricsAvailable: true,
  },
  agents: [
    {
      sessionId: "ch_1:jiejie",
      label: "jiejie",
      workspaceId: "project:main",
      workspaceName: "haoAgent",
      workspacePath: "D:\\haoAgent",
      pid: 800,
      cpuPercent: 14.2,
      memoryBytes: 320 * 1024 ** 2,
    },
  ],
  terminals: [
    {
      sessionId: "term-1",
      label: "PowerShell",
      shell: "powershell",
      workspaceId: "project:main",
      workspaceName: "haoAgent",
      workspacePath: "D:\\haoAgent",
      pid: 900,
      cpuPercent: 2.1,
      memoryBytes: 64 * 1024 ** 2,
    },
    {
      sessionId: "term-2",
      label: "CMD",
      shell: "cmd",
      workspaceId: "worktree:wt-1",
      workspaceName: "haohao-resource-panel-b1",
      cpuPercent: null,
      memoryBytes: null,
    },
  ],
  browsers: [
    { label: "localhost:5173", webContentsId: 5, pid: 1100, memoryBytes: 110 * 1024 ** 2 },
  ],
  breakdown: {
    haoagentBytes: 500 * 1024 ** 2,
    agentsBytes: 320 * 1024 ** 2,
    terminalsBytes: 64 * 1024 ** 2,
    browsersBytes: 110 * 1024 ** 2,
    trackedBytes: 994 * 1024 ** 2,
    otherBytes: 8 * 1024 ** 3 - 994 * 1024 ** 2,
  },
  unmeasuredTerminalCount: 1,
};

afterEach(async () => {
  await i18n.changeLanguage("zh-CN");
});

describe("ResourceStatusBar helpers", () => {
  it("formats CPU percentages and memory usage percentages safely", () => {
    expect(formatCpuPercent(null, "zh-CN")).toBe("–");
    expect(formatCpuPercent(3.46, "en-US")).toBe("3.5%");
    expect(formatCpuPercent(42, "zh-CN")).toBe("42%");
    expect(computeMemoryUsagePercent(8, 16)).toBe(50);
    expect(computeMemoryUsagePercent(10, 0)).toBe(0);
  });

  it("computes 5 breakdown segments and groups workspace sessions", () => {
    const segs = computeBreakdownSegments(SAMPLE_SNAPSHOT);
    expect(segs.map((s) => s.key)).toEqual(["haoagent", "agents", "terminals", "browsers", "other"]);
    const sumPct = segs.reduce((acc, s) => acc + s.percent, 0);
    expect(sumPct).toBeCloseTo(50, 1);

    const groups = groupWorkspaceResources(SAMPLE_SNAPSHOT, "未归属工作区");
    expect(groups.map((g) => [g.name, g.items.length])).toEqual([
      ["haoAgent", 2],
      ["haohao-resource-panel-b1", 1],
    ]);

    // When trackedBytes exceeds host.totalMemoryBytes due to RSS overlap, percentages still stay <= 100%.
    const overlapped = computeBreakdownSegments({
      ...SAMPLE_SNAPSHOT,
      host: { ...SAMPLE_SNAPSHOT.host, totalMemoryBytes: 500 },
      breakdown: {
        haoagentBytes: 400,
        agentsBytes: 300,
        terminalsBytes: 100,
        browsersBytes: 100,
        otherBytes: 0,
        trackedBytes: 900,
      },
    });
    const overlappedSum = overlapped.reduce((acc, s) => acc + s.percent, 0);
    expect(overlappedSum).toBeCloseTo(100, 1);
  });
});

describe("ResourceStatusBar & ResourcePopoverContent rendering", () => {
  it("renders trigger chip in initial and loaded states", () => {
    const initialHtml = renderToStaticMarkup(React.createElement(ResourceStatusBar));
    expect(initialHtml).toContain("data-resource-trigger=\"true\"");
    expect(initialHtml).toContain("资源");

    const loadedHtml = renderToStaticMarkup(
      React.createElement(ResourceStatusBar, { initialData: SAMPLE_SNAPSHOT })
    );
    expect(loadedHtml).toContain("34.5%");
    expect(loadedHtml).toContain("50%");
  });

  it("renders host meters, 5-segment breakdown, workspace groups, and unmeasured indicator (zh-CN)", () => {
    const html = renderToStaticMarkup(
      React.createElement(ResourcePopoverContent, {
        data: SAMPLE_SNAPSHOT,
        loading: false,
        fetchError: null,
        onRefresh: () => {},
        onClose: () => {},
      })
    );
    expect(html).toContain("资源管理器");
    expect(html).toContain("仅本机");
    expect(html).toContain("34.5%");
    expect(html).toContain("8 核");
    expect(html).toContain("data-segment=\"haoagent\"");
    expect(html).toContain("data-segment=\"agents\"");
    expect(html).toContain("data-segment=\"terminals\"");
    expect(html).toContain("data-segment=\"browsers\"");
    expect(html).toContain("data-segment=\"other\"");
    expect(html).toContain("haoAgent");
    expect(html).toContain("haohao-resource-panel-b1");
    expect(html).toContain("jiejie");
    expect(html).toContain("PowerShell");
    expect(html).toContain("localhost:5173");
    expect(html).toContain("未测量");
    expect(html).toContain("1 个终端未测量");
  });

  it("renders en-US copy and first-sample CPU / headless daemon notices cleanly", async () => {
    await i18n.changeLanguage("en-US");
    const headlessFirstSample: SystemMetricsSnapshot = {
      ...SAMPLE_SNAPSHOT,
      host: { ...SAMPLE_SNAPSHOT.host, cpuPercent: null, loadAverage1m: null },
      haoagent: { daemon: 50 * 1024 ** 2, renderers: [], totalMemoryBytes: 50 * 1024 ** 2, desktopMetricsAvailable: false },
      agents: [],
      terminals: [],
      browsers: [],
      unmeasuredTerminalCount: 0,
    };
    const html = renderToStaticMarkup(
      React.createElement(ResourcePopoverContent, {
        data: headlessFirstSample,
        loading: false,
        fetchError: null,
        onRefresh: () => {},
        onClose: () => {},
      })
    );
    expect(html).toContain("Resource Manager");
    expect(html).toContain("Local only");
    expect(html).toContain("Sampling…");
    expect(html).toContain("8 cores");
    expect(html).toContain("headless daemon mode");
    expect(html).toContain("No active workspace agents or terminal sessions");
  });

  it("renders loading, error, and unsupported platform states with role=alert", () => {
    const loadingHtml = renderToStaticMarkup(
      React.createElement(ResourcePopoverContent, {
        data: null,
        loading: true,
        fetchError: null,
        onRefresh: () => {},
        onClose: () => {},
      })
    );
    expect(loadingHtml).toContain("正在采集本机资源指标");

    const errorHtml = renderToStaticMarkup(
      React.createElement(ResourcePopoverContent, {
        data: null,
        loading: false,
        fetchError: "network unavailable",
        onRefresh: () => {},
        onClose: () => {},
      })
    );
    expect(errorHtml).toContain("role=\"alert\"");
    expect(errorHtml).toContain("资源采集失败: network unavailable");

    const unsupportedHtml = renderToStaticMarkup(
      React.createElement(ResourcePopoverContent, {
        data: {
          ...SAMPLE_SNAPSHOT,
          error: "Unsupported platform: aix",
          errorCode: "unsupported_platform",
        },
        loading: false,
        fetchError: null,
        onRefresh: () => {},
        onClose: () => {},
      })
    );
    expect(unsupportedHtml).toContain("role=\"alert\"");
    expect(unsupportedHtml).toContain("data-resource-state=\"unsupported\"");
    expect(unsupportedHtml).toContain("当前操作系统平台暂不支持系统资源采集");
  });

  it("renders PTY tab states, orphan badge, and PromptCard confirmation markup", () => {
    const samplePtys: TerminalDaemonSessionInfo[] = [
      {
        id: "11111111-1111-1111-1111-111111111111",
        cwd: "D:/repo",
        shell: "powershell",
        cols: 80,
        rows: 24,
        pid: 4001,
        status: "running",
        bufferTruncated: false,
        updatedAt: Date.now(),
        attachedClientCount: 0,
        boundTabCount: 0,
        agentOwnership: "absent",
        isOrphan: true,
      },
      {
        id: "22222222-2222-2222-2222-222222222222",
        cwd: "D:/repo",
        shell: "shell",
        cols: 80,
        rows: 24,
        pid: 4002,
        status: "running",
        bufferTruncated: false,
        updatedAt: Date.now(),
        attachedClientCount: 1,
        boundTabCount: 1,
        agentOwnership: "present",
        agentLaunch: { agent: "codex", mode: "new" },
        isOrphan: false,
      },
    ];
    const models = buildPtyRowModels(samplePtys, {
      [samplePtys[0].id]: { tabOpen: false, attached: false },
      [samplePtys[1].id]: { tabOpen: true, attached: true },
    });
    expect(models.map((m) => [m.session.id, m.isOrphan, m.isBusy])).toEqual([
      [samplePtys[0].id, true, false],
      [samplePtys[1].id, false, true],
    ]);

    const ptyHtml = renderToStaticMarkup(
      React.createElement(ResourcePopoverContent, {
        data: SAMPLE_SNAPSHOT,
        loading: false,
        fetchError: null,
        activeTab: "ptys",
        ptyState: {
          available: true,
          persistent: true,
          sessions: samplePtys,
          bindings: {
            [samplePtys[0].id]: { tabOpen: false, attached: false },
            [samplePtys[1].id]: { tabOpen: true, attached: true },
          },
          loading: false,
          fetchError: null,
        },
        ptyPendingConfirm: { kind: "end_all", armedBusy: true, busyCountAtOpen: 1 },
        onRefresh: () => {},
        onClose: () => {},
      })
    );
    expect(ptyHtml).toContain("data-pty-orphan-banner=\"true\"");
    expect(ptyHtml).toContain("data-pty-orphan-badge=\"true\"");
    expect(ptyHtml).toContain("class=\"user-question-form\"");
    expect(ptyHtml).toContain("data-pty-work-started=\"true\"");

    const unavailableHtml = renderToStaticMarkup(
      React.createElement(ResourcePopoverContent, {
        data: SAMPLE_SNAPSHOT,
        loading: false,
        fetchError: null,
        activeTab: "ptys",
        ptyState: {
          available: false,
          persistent: false,
          sessions: [],
          bindings: null,
          loading: false,
          fetchError: null,
        },
        onRefresh: () => {},
        onClose: () => {},
      })
    );
    expect(unavailableHtml).toContain("data-pty-state=\"unavailable\"");
  });
});
