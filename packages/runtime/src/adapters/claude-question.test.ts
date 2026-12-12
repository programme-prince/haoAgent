import { expect, it, vi } from "vitest";
import { query, type Options, type PermissionResult, type Query } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeSdkAdapter } from "./claude-sdk.js";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn() }));

it("returns the actual answers in the SDK tool input and keeps ordinary permissions separate", async () => {
  const question = { questions: [
    { question: "Scope?", options: [{ label: "All" }, { label: "Some" }] },
    { question: "Formats?", multiSelect: true, options: [{ label: "PDF" }, { label: "SVG" }] },
  ], metadata: { source: "test" } };
  const answers = { "Scope?": "Custom scope", "Formats?": "PDF, SVG" };
  const results: PermissionResult[] = [];
  vi.mocked(query).mockImplementation(({ options }) => {
    const ask = options!.canUseTool as NonNullable<Options["canUseTool"]>;
    const context = { signal: new AbortController().signal, toolUseID: "test" } as Parameters<typeof ask>[2];
    return { async *[Symbol.asyncIterator]() {
      results.push(await ask("AskUserQuestion", question, context));
      results.push(await ask("AskUserQuestion", question, context));
      results.push(await ask("Bash", { command: "pwd" }, context));
      yield { type: "result", is_error: false, result: "done" };
    }, close() {} } as unknown as Query;
  });
  const session = await new ClaudeSdkAdapter().createSession({ botId: "bot", botName: "bot", channelId: "ch",
    cwd: process.cwd(), systemPrompt: "", mcpServers: [], runtimeConfig: { binary: process.execPath }, approvalPolicy: "ask-all" });
  let count = 0;
  for await (const event of session.sendTurn("ask")) {
    if (event.type !== "approval_request") continue;
    if (count < 2) expect(event).toMatchObject({ actionType: "human_input", summary: "Scope?", detail: { input: question } });
    else expect(event.actionType).toBe("command");
    await session.resolveApproval(event.approvalId, count === 1 ? "deny" : "allow", undefined, count === 0 ? answers : undefined);
    count++;
  }
  expect(results).toEqual([{ behavior: "allow", updatedInput: { ...question, answers } },
    { behavior: "deny", message: "用户跳过了提问" }, { behavior: "allow", updatedInput: { command: "pwd" } }]);
});
