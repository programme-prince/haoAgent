import { describe, expect, it } from "vitest";
import type { MessageRecord, ToolCallSnapshot } from "@haoagent/shared";
import { reviewTurns, reviewCoverage, collectSessionChanges } from "./session-changes.js";

const root = "D:\\repo";

function summary(changes: ReturnType<typeof collectSessionChanges>) {
  return changes.map(({ key, path, relPath, additions, deletions }) => ({ key, path, relPath, additions, deletions }));
}

function message(id: string, senderType: MessageRecord["senderType"], toolCalls: ToolCallSnapshot[] = []): MessageRecord {
  return {
    id,
    channelId: "ch",
    traceId: "trace",
    parentMessageId: null,
    senderType,
    senderBotId: senderType === "bot" ? "bot" : null,
    targetBotId: null,
    hopDepth: 0,
    content: "",
    thought: "",
    toolCalls,
    attachments: [],
    status: "done",
    sourceGateway: "desktop",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function edit(callId: string, filePath: string, oldText: string, newText: string): ToolCallSnapshot {
  return {
    callId,
    toolName: "Edit",
    args: { file_path: filePath, old_string: oldText, new_string: newText },
    status: "completed",
  };
}

function fileChange(callId: string, filePath: string, diff: string): ToolCallSnapshot {
  return {
    callId,
    toolName: "fileChange",
    args: { changes: [{ path: filePath, kind: { type: "update" }, diff }] },
    status: "completed",
  };
}

describe("collectSessionChanges", () => {
  it("summarizes file edits across the whole loaded session", () => {
    const changes = collectSessionChanges([
      message("u1", "user"),
      message("b1", "bot", [edit("first", "src/first.ts", "a", "b")]),
      message("u2", "user"),
      message("b2", "bot", [edit("second", "D:\\repo\\src\\second.ts", "a", "b")]),
    ], root);

    expect(summary(changes)).toEqual([
      { key: "src/first.ts", path: "src/first.ts", relPath: "src/first.ts", additions: 1, deletions: 1 },
      { key: "src/second.ts", path: "D:\\repo\\src\\second.ts", relPath: "src/second.ts", additions: 1, deletions: 1 },
    ]);
  });

  it("merges repeated edits to the same file and normalizes relative and absolute paths", () => {
    const changes = collectSessionChanges([
      message("u", "user"),
      message("b", "bot", [
        edit("a", "D:\\repo\\src\\a.ts", "one", "two"),
        edit("b", "src/a.ts", "keep\nleft", "keep\nright"),
        fileChange("c", "src/b.ts", "--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-lost\n+won\n"),
      ]),
    ], root);

    expect(summary(changes)).toEqual([
      { key: "src/a.ts", path: "D:\\repo\\src\\a.ts", relPath: "src/a.ts", additions: 2, deletions: 2 },
      { key: "src/b.ts", path: "src/b.ts", relPath: "src/b.ts", additions: 1, deletions: 1 },
    ]);
    // Both patches are retained so the card can expand the full change inline.
    expect(changes[0].changes).toHaveLength(2);
  });

  it("counts only applied changes", () => {
    const changes = collectSessionChanges([
      message("u", "user"),
      message("b", "bot", [
        { ...edit("failed", "src/failed.ts", "a", "b"), status: "error" },
        { ...edit("running", "src/running.ts", "a", "b"), status: "running" },
        {
          ...edit("staged", "src/staged.ts", "a", "b"),
          filePatch: { kind: "update", path: "src/staged.ts", lines: ["-a", "+b"], staged: true },
        },
        {
          callId: "written",
          toolName: "Write",
          args: { file_path: "src/created.ts", content: "one\ntwo\n" },
          status: "completed",
          resultPreview: "File created successfully at: src/created.ts",
        },
      ]),
    ], root);

    expect(summary(changes)).toEqual([
      { key: "src/created.ts", path: "src/created.ts", relPath: "src/created.ts", additions: 2, deletions: 0 },
    ]);
  });

  it("lists standalone writes without inventing line deltas when the previous contents are unknown", () => {
    const changes = collectSessionChanges([
      message("u", "user"),
      message("b", "bot", [{
        callId: "write",
        toolName: "Write",
        args: { file_path: "src/overwritten.ts", content: "one\ntwo\n" },
        status: "completed",
      }]),
    ], root);

    expect(summary(changes)).toEqual([
      { key: "src/overwritten.ts", path: "src/overwritten.ts", relPath: "src/overwritten.ts", additions: 0, deletions: 0 },
    ]);
  });
});

describe("review turns", () => {
  it("keeps parallel and late replies, nested retries and cancelled writes in their own turn", () => {
    const first = { ...message("a", "bot", [edit("add", "main.ts", "", "line")]), parentMessageId: "u1", status: "cancelled" as const };
    const retry = { ...message("retry", "bot"), parentMessageId: "a" };
    const parallel = { ...message("b", "bot"), senderBotId: "other", parentMessageId: "u1" };
    const second = { ...message("c", "bot", [edit("delete", "main.ts", "line", "")]), parentMessageId: "u2" };
    const all = [message("u1", "user"), first, message("u2", "user"), second, parallel, retry];
    const { turns } = reviewTurns(all);
    expect(turns[0].replies.map(m => m.id)).toEqual(["a", "b", "retry"]);
    expect(reviewCoverage(turns[0].replies)).toMatchObject({ bots: ["bot", "other"], interrupted: 1 });
    expect(collectSessionChanges(turns[0].replies)[0]).toMatchObject({ additions: 1, deletions: 0 });
    expect(collectSessionChanges(turns[1].replies)[0]).toMatchObject({ additions: 0, deletions: 1 });
    expect(collectSessionChanges(all)[0]).toMatchObject({ additions: 1, deletions: 1 });
  });

  it("does not attribute missing, cyclic, ambiguous or cross-channel parents to the last turn", () => {
    const user = message("u", "user");
    const reply = message("r", "bot");
    expect(reviewTurns([user, reply]).turns[0].replies).toEqual([reply]);
    const { detached } = reviewTurns([user, message("u2", "user"), reply,
      { ...reply, id: "cycle", parentMessageId: "cycle" },
      { ...reply, id: "missing", parentMessageId: "gone" },
      { ...reply, id: "foreign", parentMessageId: "u", channelId: "other" }]);
    expect(detached).toHaveLength(4);
  });

  it("counts missing and excluded patches", () => {
    const tool = edit("e", "demo.ts", "a", "b");
    expect(reviewCoverage([message("m", "bot", [
      { ...tool, args: {} },
      { ...tool, status: "error" },
      { callId: "agy-write", toolName: "write_to_file", args: { Path: "a.ts" }, status: "completed" },
      { callId: "agy-edit", toolName: "replace_file_content", args: { TargetFile: "b.ts" }, status: "completed" },
      { callId: "agy-multi", toolName: "multi_replace_file_content", args: { TargetFile: "c.ts" }, status: "completed" },
    ])])).toMatchObject({ missing: 4, skipped: 1 });
  });
});
