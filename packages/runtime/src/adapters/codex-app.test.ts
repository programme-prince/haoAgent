import { afterEach, expect, it, vi } from "vitest";
import { StdioJsonRpcClient } from "../jsonrpc/stdio-client.js";
import { CodexAppServerAdapter, sanitizeCodexToolArgs } from "./codex-app.js";

afterEach(() => vi.restoreAllMocks());

it.each(["thread/start", "thread/resume"])("passes configured MCP servers and protects Hub auth on %s", async method => {
  vi.spyOn(StdioJsonRpcClient.prototype, "start").mockImplementation(() => {});
  const request = vi.spyOn(StdioJsonRpcClient.prototype, "request").mockResolvedValue({
    thread: { id: "thread" }, approvalPolicy: "on-request", sandbox: { type: "workspaceWrite" },
  });
  const args = ["-y", "-p", "sculta-3d", "sculta-mcp"];
  const session = await new CodexAppServerAdapter().createSession({
    botId: "bot", botName: "bot", channelId: "channel", cwd: process.cwd(), systemPrompt: "",
    runtimeConfig: {}, approvalPolicy: "ask-all",
    resumeExternalSessionId: method === "thread/resume" ? "thread" : undefined,
    mcpServers: [
      { name: "haoagent-hub", transport: "http", url: "http://localhost/mcp", headers: { Authorization: "Bearer secret" } },
      { name: "sculta", transport: "stdio", command: "npx", args },
      { name: "local", transport: "stdio", command: "C:\\My Tools\\server.exe", env: { MODE: "test" } },
      { name: "docs", transport: "http", url: "https://example.test/mcp", headers: { "X-Client": "test" } },
      { name: "incomplete", transport: "stdio" },
      { name: "missing", transport: "http" },
    ],
  });
  await session.close();
  expect(request).toHaveBeenCalledWith(method, expect.objectContaining({ config: { mcp_servers: {
    "haoagent-hub": { url: "http://localhost/mcp", bearer_token_env_var: "HAOAGENT_HUB_TOKEN" },
    sculta: { command: "npx", args },
    local: { command: "C:\\My Tools\\server.exe", env: { MODE: "test" } },
    docs: { url: "https://example.test/mcp", http_headers: { "X-Client": "test" } },
  } } }));
  expect(JSON.stringify(request.mock.calls)).not.toContain("secret");
});

it("strips aggregatedOutput from Codex toolCall args while preserving command and file changes", () => {
  const cmdItem = {
    id: "cmd_1",
    type: "commandExecution",
    command: "git diff",
    cwd: "/repo",
    exitCode: 0,
    aggregatedOutput: "x".repeat(50_000),
  };
  expect(sanitizeCodexToolArgs(cmdItem)).toEqual({
    id: "cmd_1",
    type: "commandExecution",
    command: "git diff",
    cwd: "/repo",
    exitCode: 0,
  });

  const fileItem = {
    id: "fc_1",
    type: "fileChange",
    changes: [{ path: "src/a.ts", diff: "+ok" }],
  };
  expect(sanitizeCodexToolArgs(fileItem)).toBe(fileItem);
});
