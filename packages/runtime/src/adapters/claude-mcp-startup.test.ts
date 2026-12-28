import { afterEach, expect, it, vi } from "vitest";
import { query, type Query } from "@anthropic-ai/claude-agent-sdk";
import type { StartSessionOptions } from "../interface.js";
import { ClaudeSdkAdapter } from "./claude-sdk.js";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn() }));

const waitKey = "CLAUDE_CODE_MCP_STARTUP_WAIT_MS";
const hub = { name: "haoagent-hub", transport: "http", url: "http://127.0.0.1/mcp", headers: { Authorization: "Bearer test" } } as const;
const stdio = { name: "slow", transport: "stdio", command: "mcp-test", args: ["serve"], env: { MODE: "slow" } } as const;
const servers = [hub, { ...stdio, args: [...stdio.args] }];
const nativeServers = {
  "haoagent-hub": { type: "http", url: hub.url, headers: hub.headers },
  slow: { command: stdio.command, args: stdio.args, env: stdio.env },
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

async function runTurn(overrides: Partial<StartSessionOptions> = {}) {
  vi.mocked(query).mockReturnValue({
    async *[Symbol.asyncIterator]() {
      yield { type: "result", subtype: "success", is_error: false, result: "ok" };
    },
    close() {},
  } as unknown as Query);
  const session = await new ClaudeSdkAdapter().createSession({
    botId: "bot", botName: "bot", channelId: "ch", cwd: process.cwd(), systemPrompt: "",
    mcpServers: servers, runtimeConfig: { binary: process.execPath }, approvalPolicy: "ask-all",
    ...overrides,
  });
  try {
    for await (const _event of session.sendTurn("hello")) { /* drain */ }
    return vi.mocked(query).mock.lastCall?.[0].options;
  } finally {
    await session.close();
  }
}

it("shortens the initial MCP wait while still registering both stdio and Hub tools", async () => {
  vi.stubEnv(waitKey, undefined);
  const options = await runTurn();
  expect(options?.env?.[waitKey]).toBe("2000");
  expect(options?.mcpServers).toEqual(nativeServers);
});

it("also bounds MCP startup wait on resumed local sessions since each turn spawns a new CLI", async () => {
  vi.stubEnv(waitKey, undefined);
  const options = await runTurn({ resumeExternalSessionId: "previous" });
  expect(options?.env?.[waitKey]).toBe("2000");
  expect(options?.mcpServers).toEqual(nativeServers);
});

it("honors explicit process, empty-string, case-insensitive, or runtime startup wait overrides", async () => {
  vi.stubEnv(waitKey, "1800");
  expect((await runTurn())?.env?.[waitKey]).toBe("1800");
  expect((await runTurn({ runtimeConfig: { binary: process.execPath, env: { [waitKey]: "2200" } } }))?.env?.[waitKey])
    .toBe("2200");
  vi.stubEnv(waitKey, "");
  expect((await runTurn())?.env?.[waitKey]).toBe("");
  vi.stubEnv(waitKey, undefined);
  const lower = waitKey.toLowerCase();
  const options = await runTurn({ runtimeConfig: { binary: process.execPath, env: { [lower]: "1500" } } });
  expect(options?.env?.[lower]).toBe("1500");
  expect(options?.env?.[waitKey]).toBeUndefined();
});

it.each<{ name: string; overrides: Partial<StartSessionOptions>; expectedServers: unknown }>([
  { name: "a local session with no MCP servers", overrides: { mcpServers: [] }, expectedServers: {} },
  { name: "an SSH local-proxy session", overrides: { hostId: "host" }, expectedServers: nativeServers },
  { name: "an SSH remote CLI session", overrides: {
    hostId: "host", transport: { spawn: vi.fn() }, mcpServers: [hub],
  }, expectedServers: { "haoagent-hub": nativeServers["haoagent-hub"] } },
  { name: "an HTTP-only local session", overrides: { mcpServers: [hub] }, expectedServers: {
    "haoagent-hub": nativeServers["haoagent-hub"],
  } },
  { name: "an isolated review", overrides: { reviewOnly: true }, expectedServers: {} },
])("preserves the startup environment for $name", async ({ overrides, expectedServers }) => {
  vi.stubEnv(waitKey, undefined);
  const options = await runTurn(overrides);
  expect(options).toBeDefined();
  expect(options?.env?.[waitKey]).toBeUndefined();
  expect(options?.mcpServers).toEqual(expectedServers);
});
