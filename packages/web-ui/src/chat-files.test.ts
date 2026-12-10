import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ToolCallSnapshot } from "@haoagent/shared";
import { resolveChatFile } from "./chat-files.js";
import { fileChangeRows, fileChanges } from "./file-changes.js";
import { MarkdownContent } from "./components/MarkdownContent.js";
import { MessageTimeline } from "./components/ActivityTrace.js";

const files = { root: "D:\\bot", paths: ["D:\\论文集\\gcl_scan\\GCL论文清单.md"], open() {} };
const tool: ToolCallSnapshot = { callId: "write", toolName: "Write", args: {}, status: "completed" };

describe("chat file references", () => {
  it("resolves the actual tool path, including when the file is outside the session workspace", () => {
    expect(resolveChatFile("gcl_scan/GCL论文清单.md", files)).toBe(files.paths[0]);
    expect(resolveChatFile("源文件/我的 文件.md", files)).toBe("D:\\bot\\源文件\\我的 文件.md");
    expect(resolveChatFile("/D:/源文件/我的 文件.md#L23", files)).toBe("D:\\源文件\\我的 文件.md");
    expect(resolveChatFile("README.md", { ...files, paths: ["a/README.md", "b/README.md"] })).toBeUndefined();
    expect(resolveChatFile("cat README.md", files)).toBeUndefined();
  });
  it("creates keyboard-operable references for inline code, plain paths and local markdown links only", () => {
    const content = ["已存到 " + "\x60gcl_scan/GCL论文清单.md\x60", "另见 docs/notes.md 和 [来源](docs/notes.md)。",
      "[网站](https://example.com/notes.md)", "\x60\x60\x60sh\ncat docs/notes.md\n\x60\x60\x60"].join("\n\n");
    const html = renderToStaticMarkup(React.createElement(MarkdownContent, { content, files }));
    expect(html.match(/class="chat-file-link"/g)).toHaveLength(3);
    expect(html).toContain('title="D:\\论文集\\gcl_scan\\GCL论文清单.md"');
    expect(html).toContain('href="https://example.com/notes.md"');
    const codeBlock = html.match(/<pre\b[\s\S]+?<\/pre>/)?.[0] ?? "";
    // Assert on the rendered code block directly: the fence keeps its language class,
    // the command text is present, and no chat-file-link was injected inside the block.
    expect(codeBlock).toContain('class="hljs language-sh"');
    expect(codeBlock).toContain("docs/notes.md");
    expect(codeBlock).not.toContain("chat-file-link");
  });
});

describe("file changes in the timeline", () => {
  it("keeps context neutral and prefers the actual patch to the requested text", () => {
    const edit = { ...tool, toolName: "Edit", args: { file_path: "a.py", old_string: "keep\nold\nend", new_string: "keep\nnew\nend" } };
    expect(fileChanges(edit)[0].lines).toEqual([" keep", "-old", "+new", " end"]);
    const actual = { ...edit, filePatch: { kind: "update" as const, path: "a.py", lines: ["-actual old", "+actual new"] } };
    expect(fileChanges(actual)[0].lines).toEqual(actual.filePatch.lines);
    expect(fileChanges({ ...actual, status: "error" })).toEqual([]);
  });
  it("renders each Codex file separately and excludes diff headers from the counts", () => {
    const item = { ...tool, toolName: "fileChange", args: { changes: [
      { path: "new.py", kind: { type: "add" }, diff: "first\nsecond\n" },
      { path: "old.py", kind: { type: "update" }, diff: "--- a/old.py\n+++ b/old.py\n@@ -1 +1 @@\n-old\n+new\n" },
    ] } };
    const html = renderToStaticMarkup(React.createElement(MessageTimeline, {
      messageId: "1", status: "streaming", content: "", thought: "", toolCalls: [item], mentionTokens: [],
      workspace: files.root, onOpenFile: files.open,
    }));
    expect(html.match(/class="trace-row clickable" aria-expanded="false"/g)).toHaveLength(2);
    expect(html).toContain('class="trace-row-label">写入文件');
    expect(html).toContain('class="trace-row-label">编辑文件');
    expect(html).toContain('class="file-add-count">+2');
    expect(html).toContain('class="file-remove-count">−1');
    expect(fileChangeRows(fileChanges(item)[1])).toMatchObject([
      { kind: "hunk", text: "@@ -1 +1 @@" },
      { kind: "remove", oldNumber: 1, text: "old" },
      { kind: "add", newNumber: 1, text: "new" },
    ]);
  });
});
