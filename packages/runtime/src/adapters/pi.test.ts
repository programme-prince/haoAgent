import { expect, it } from "vitest";
import { PiAdapter } from "./pi.js";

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
