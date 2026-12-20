import { expect, it } from "vitest";
import { PiAdapter } from "./pi.js";

it("assigns each Pi assistant message its own usage key and timing boundary", async () => {
  const message = { role: "assistant", usage: { input: 10, output: 20 } };
  const events = [
    { type: "message_start" }, { type: "message_end", message: { ...message, id: "a" } },
    { type: "message_start" }, { type: "message_end", message: { ...message, id: "b" } },
    { type: "message_end", message: { ...message, id: "b" } },
  ];
  const session = await new PiAdapter().createSession({
    botId: "test", botName: "test", channelId: "test", cwd: process.cwd(),
    systemPrompt: "", mcpServers: [], approvalPolicy: "ask-all",
    runtimeConfig: { binary: process.execPath,
      args: ["-e", `for(const event of ${JSON.stringify(events)}) console.log(JSON.stringify(event))`, "--"] },
  });
  const keys = [];
  for await (const e of session.sendTurn("test")) if (e.type === "usage") keys.push([e.key, e.requests?.[0]?.genMs]);
  expect(keys).toEqual([["a", undefined], ["b", undefined], ["b", undefined]]);
});

it("sends a private Pi question through stdin with tools, extensions and persistence disabled", async () => {
  const session = await new PiAdapter().createSession({
    botId: "test", botName: "test", channelId: "side", cwd: process.cwd(),
    systemPrompt: "readonly", mcpServers: [], approvalPolicy: "ask-all", reviewOnly: true,
    resumeExternalSessionId: "main", runtimeConfig: {
      binary: process.execPath,
      args: ["-e", `const input = require("node:fs").readFileSync(0, "utf8");
        const delta = JSON.stringify({args: process.argv, input});
        console.log(JSON.stringify({type: "message_update", assistantMessageEvent: {type:"text_delta",delta}}));`, "--"],
    },
  });
  const events = [];
  for await (const event of session.sendTurn("a & b")) events.push(event);
  const last = events.at(-1);
  if (last?.type !== "turn_complete") throw new Error("missing result");
  const { input, args } = JSON.parse(last.finalText);
  expect(input).toBe("readonly\n\na & b");
  expect(args).toEqual(expect.arrayContaining(["--no-tools", "--no-session", "--no-extensions", "--no-mcp", "--no-context-files"]));
  expect(args).not.toContain("--session");
  expect(args).not.toContain("a & b");
});

const id = "019c1234-5678-7abc-def0-1234567890ab";
const sessionFile = `D:\\Pi Sessions\\2026-12-15T10-23-30-000Z_${id}.jsonl`;

it("prefers explicit Pi session IDs and never replaces them with ambiguous file names or message IDs", async () => {
  const records = [
    { type: "session", id: "header-id", sessionFile },
    { session_id: "snake-id", sessionFile },
    { sessionId: "camel-id", sessionFile },
    { sessionFile },
    { type: "message_end", id: "irrelevant" },
    { sessionFile: "D:\\Pi Sessions\\custom.jsonl" },
  ];
  const session = await new PiAdapter().createSession({
    botId: "alpha", botName: "Alpha", channelId: "ch_dm_alpha", cwd: process.cwd(),
    systemPrompt: "", mcpServers: [], approvalPolicy: "ask-all",
    runtimeConfig: {
      binary: process.execPath,
      args: ["-e", `for (const event of ${JSON.stringify(records)}) console.log(JSON.stringify(event))`, "--"],
    },
  });
  const ids = [];
  for await (const event of session.sendTurn("test")) {
    if (event.type === "session_ready") ids.push(event.externalSessionId);
  }
  expect(ids).toEqual(["header-id", "snake-id", "camel-id", id]);
  expect(session.externalSessionId).toBe(id);
});
