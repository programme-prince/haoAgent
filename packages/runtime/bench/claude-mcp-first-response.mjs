import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { query } from "@anthropic-ai/claude-agent-sdk";

// node packages/runtime/bench/claude-mcp-first-response.mjs <native-claude-executable>
const binary = process.argv[2];
assert(binary, "Pass the native Claude Code executable as the first argument");
const home = await mkdtemp(path.join(os.tmpdir(), "haoagent-claude-mcp-bench-"));
const trace = path.join(home, "mcp-timing.jsonl");
const mock = (mode) => ({
  command: process.execPath,
  args: [fileURLToPath(new URL("./mock-stdio-mcp.mjs", import.meta.url)), mode, trace],
});
let onRequest;
let messageIndex = 0;
const server = http.createServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/mcp") {
    assert.equal(req.headers.authorization, "Bearer local-benchmark");
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    if (id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const result = method === "initialize"
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "hub", version: "1" } }
      : method === "tools/list"
        ? { tools: [{ name: "echo", description: "Echo OK", inputSchema: { type: "object" } }] }
        : { content: [{ type: "text", text: "hub OK" }] };
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    return;
  }
  if (req.method !== "POST" || !req.url.startsWith("/v1/messages")) {
    res.writeHead(404).end();
    return;
  }
  let body = "";
  for await (const chunk of req) body += chunk;
  const request = JSON.parse(body);
  const toolName = onRequest(request);
  const block = toolName ? { type: "tool_use", id: toolName.id, name: toolName.name, input: {} } : { type: "text", text: "" };
  const stop = toolName ? "tool_use" : "end_turn";
  const events = [
    ["message_start", { message: { id: `msg_bench_${++messageIndex}`, type: "message", role: "assistant", model: request.model,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }],
    ["content_block_start", { index: 0, content_block: block }],
    ...(toolName ? [] : [["content_block_delta", { index: 0, delta: { type: "text_delta", text: "OK" } }]]),
    ["content_block_stop", { index: 0 }],
    ["message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } }],
    ["message_stop", {}],
  ];
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const [type, data] of events) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.end();
});
server.listen(0, "127.0.0.1");
try {
  await once(server, "listening");
  const healthy = { "haoagent-hub": { type: "http", url: `http://127.0.0.1:${server.address().port}/mcp`,
    headers: { Authorization: "Bearer local-benchmark" } }, fast: mock("fast") };
  const mcpServers = { ...healthy, slow: mock("slow"), hang: mock("hang") };
  const measurements = [];
  let resumedSessionId;
  for (const [label, servers, env, resume] of [
    ["healthy MCPs only", healthy, {}, false],
    ["baseline with slow and hung MCPs", mcpServers, {}, false],
    ["short startup wait", mcpServers, { CLAUDE_CODE_MCP_STARTUP_WAIT_MS: "2000" }, false],
    ["resumed session with short startup wait", mcpServers, { CLAUDE_CODE_MCP_STARTUP_WAIT_MS: "2000" }, true],
  ]) {
    await writeFile(trace, "");
    const startedAt = Date.now();
    const started = performance.now();
    const stamp = () => Math.round(performance.now() - started);
    const phases = {};
    const optimized = !!env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS;
    const offered = [];
    const toolResults = new Set();
    let results = 0;
    const requestedTools = new Set();
    onRequest = (request) => {
      if (request.model.includes("haiku")) return;
      phases.firstModelRequest ??= stamp();
      const tools = request.tools?.flatMap((tool) => tool.name?.startsWith("mcp__") ? [tool.name] : []) ?? [];
      offered.push(tools);
      for (const message of request.messages) {
        if (!Array.isArray(message.content)) continue;
        for (const item of message.content) {
          if (item.type === "tool_result" && item.is_error !== true) toolResults.add(item.tool_use_id);
        }
      }
      if (!optimized) return;
      const name = resume ? "mcp__slow__echo" : results === 0 ? "mcp__haoagent-hub__echo" : "mcp__slow__echo";
      if (!tools.includes(name) || requestedTools.has(name)) return;
      requestedTools.add(name);
      return { id: `tool_${resume ? "resumed" : "fresh"}_${name}`, name };
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 48_000);
    let continueInput;
    let releaseInput;
    const sendAgain = new Promise((resolve) => { continueInput = resolve; });
    const inputClosed = new Promise((resolve) => { releaseInput = resolve; });
    async function* input() {
      for (const text of ["Say OK", "Say OK again"]) {
        yield { type: "user", message: { role: "user", content: [{ type: "text", text }] }, parent_tool_use_id: null };
        if (text === "Say OK") await sendAgain;
      }
      await inputClosed;
    }
    let stderr = "";
    const active = query({ prompt: input(), options: {
      cwd: home,
      env: {
        ...Object.fromEntries(["PATH", "Path", "SystemRoot", "SYSTEMROOT", "USERPROFILE", "HOME",
          "APPDATA", "LOCALAPPDATA", "TMP", "TEMP"].flatMap((key) =>
          process.env[key] ? [[key, process.env[key]]] : [])),
        CLAUDE_CONFIG_DIR: home,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_TELEMETRY: "1",
        ENABLE_TOOL_SEARCH: "false",
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
        ANTHROPIC_API_KEY: "local-benchmark",
        ...env,
      },
      pathToClaudeCodeExecutable: binary,
      spawnClaudeCodeProcess(options) {
        const child = spawn(options.command, options.args, options);
        child.once("spawn", () => { phases.spawn = stamp(); });
        return child;
      },
      stderr(chunk) { stderr = (stderr + chunk).slice(-4_000); },
      mcpServers: servers,
      settingSources: [],
      strictMcpConfig: true,
      persistSession: optimized,
      ...(resume ? { resume: resumedSessionId } : {}),
      includePartialMessages: true,
      model: "claude-sonnet-4-6",
      thinking: { type: "disabled" },
      permissionMode: "default",
      canUseTool: async (tool, input) => requestedTools.has(tool)
        ? { behavior: "allow", updatedInput: input }
        : { behavior: "deny", message: "Only benchmark echo tools are allowed" },
      abortController: controller,
    } });
    try {
      let firstStatus;
      let finalStatus;
      let version;
      for await (const message of active) {
        if (message.type === "system" && message.subtype === "init" && phases.initialize === undefined) {
          phases.initialize = stamp();
          firstStatus = message.mcp_servers;
          version = message.claude_code_version;
          if (optimized && !resume) resumedSessionId = message.session_id;
        }
        if (message.type === "stream_event" && message.event.delta?.type === "text_delta") phases.firstText ??= stamp();
        if (message.type === "result") {
          assert.equal(message.is_error, false, JSON.stringify(message));
          if (++results === 2 || !optimized || resume) {
            finalStatus = await active.mcpServerStatus();
            break;
          }
          await delay(3_300, undefined, { signal: controller.signal });
          continueInput();
        }
      }
      assert(phases.firstText !== undefined, "No assistant delta");
      if (optimized && !resume) {
        assert(firstStatus.some(({ name, status }) => name === "hang" && status === "pending"));
        assert(finalStatus?.some(({ name, status }) => name === "slow" && status === "connected"));
        assert(offered[0].includes("mcp__haoagent-hub__echo"), "Hub tool was unavailable on the first request");
        assert(offered[0].includes("mcp__fast__echo"), "Fast stdio tool was unavailable on the first request");
        assert(toolResults.has("tool_fresh_mcp__haoagent-hub__echo"), "Hub tool call did not succeed");
        assert(toolResults.has("tool_fresh_mcp__slow__echo"), "Slow stdio tool call did not succeed");
      }
      if (resume) {
        assert(firstStatus.some(({ name, status }) => name === "hang" && status === "pending"));
        assert(offered[0].includes("mcp__haoagent-hub__echo"), "Hub tool was unavailable on resumed first request");
        assert(offered[0].includes("mcp__fast__echo"), "Fast stdio tool was unavailable on resumed first request");
        assert(toolResults.has("tool_resumed_mcp__slow__echo"), "Slow stdio tool call did not succeed on resumed session");
      }
      measurements.push(phases.firstText - phases.spawn);
      const mcpTiming = (await readFile(trace, "utf8")).trim().split("\n").filter(Boolean).map((line) => {
        const { name, stage, time } = JSON.parse(line);
        return { name, stage, ms: time - startedAt };
      });
      console.log(JSON.stringify({ label, version, milliseconds: phases, firstStatus,
        finalStatus: finalStatus?.map(({ name, status }) => ({ name, status })), mcpTiming, offered, toolResults: [...toolResults] }));
    } catch (error) {
      throw new Error(`Benchmark failed in "${label}": ${JSON.stringify({ phases, offered, results })} ${stderr}`, { cause: error });
    } finally {
      clearTimeout(timer);
      continueInput();
      releaseInput();
      await active.close();
    }
  }
  assert(measurements[2] < measurements[1] / 2, "Short startup wait did not cut the blocked first-response time in half");
  assert(measurements[3] < measurements[1] / 2, "Short startup wait did not cut the resumed first-response time in half");
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
