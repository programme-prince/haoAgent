import { appendFileSync } from "node:fs";
import readline from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const [, , name, trace] = process.argv;
function record(stage) {
  appendFileSync(trace, JSON.stringify({ name, stage, time: Date.now() }) + "\n");
}
record("spawned");
for await (const line of readline.createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  if (request.method === "initialize") {
    record("initialize");
    if (name === "hang") continue;
    if (name === "slow") await delay(3_000);
    record("initialized");
  }
  process.stdout.write(JSON.stringify(mockMcpReply(request, name)) + "\n");
}

function mockMcpReply({ id, method, params }, name) {
  const base = { jsonrpc: "2.0", id };
  switch (method) {
    case "initialize":
      return { ...base, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name, version: "1.0.0" } } };
    case "tools/list":
      return { ...base, result: { tools: [{ name: "echo", description: "Echo OK", inputSchema: { type: "object" } }] } };
    case "tools/call":
      return { ...base, result: { content: [{ type: "text", text: `${name} OK` }] } };
    default:
      return { ...base, error: { code: -32601, message: "Method not found" } };
  }
}
