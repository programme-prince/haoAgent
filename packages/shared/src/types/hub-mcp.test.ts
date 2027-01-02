import { describe, expect, it } from "vitest";
import { classifyHubMcpToolCategory, HUB_MCP_TOOL_CATEGORY_ORDER } from "./hub-mcp.js";

describe("classifyHubMcpToolCategory", () => {
  it("classifies remote workspace tools regardless of name", () => {
    expect(classifyHubMcpToolCategory("custom_tool", "remote-workspace")).toBe("remoteWorkspace");
    expect(classifyHubMcpToolCategory("remote_read_file", "builtin")).toBe("remoteWorkspace");
  });

  it("classifies known built-in tools into expected categories", () => {
    expect(classifyHubMcpToolCategory("list_bots")).toBe("bots");
    expect(classifyHubMcpToolCategory("list_available_models")).toBe("bots");
    expect(classifyHubMcpToolCategory("send_to_bot")).toBe("collaboration");
    expect(classifyHubMcpToolCategory("report_task_progress")).toBe("collaboration");
    expect(classifyHubMcpToolCategory("create_formation")).toBe("formation");
    expect(classifyHubMcpToolCategory("plan_weave_review")).toBe("formation");
    expect(classifyHubMcpToolCategory("read_channel_messages")).toBe("channels");
    expect(classifyHubMcpToolCategory("search_memories")).toBe("memory");
    expect(classifyHubMcpToolCategory("list_items")).toBe("items");
    expect(classifyHubMcpToolCategory("create_automation")).toBe("automation");
    expect(classifyHubMcpToolCategory("create_worktree")).toBe("workspace");
    expect(classifyHubMcpToolCategory("execute_terminal_command")).toBe("workspace");
    expect(classifyHubMcpToolCategory("open_file")).toBe("workspace");
    expect(classifyHubMcpToolCategory("file_diff")).toBe("workspace");
    expect(classifyHubMcpToolCategory("open_changed_files")).toBe("workspace");
    expect(classifyHubMcpToolCategory("list_hooks")).toBe("hooks");
    expect(classifyHubMcpToolCategory("browser_snapshot")).toBe("browser");
    expect(classifyHubMcpToolCategory("code_host_pr_create")).toBe("codeHost");
    expect(classifyHubMcpToolCategory("completely_unknown_future_tool")).toBe("other");
  });

  it("keeps HUB_MCP_TOOL_CATEGORY_ORDER free of duplicates and ending with other", () => {
    expect(new Set(HUB_MCP_TOOL_CATEGORY_ORDER).size).toBe(HUB_MCP_TOOL_CATEGORY_ORDER.length);
    expect(HUB_MCP_TOOL_CATEGORY_ORDER.at(-1)).toBe("other");
  });
});
