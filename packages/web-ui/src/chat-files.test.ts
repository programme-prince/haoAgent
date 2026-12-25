import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { BotFileNode, ToolCallSnapshot } from "@haoagent/shared";
import {
  findExpandedLazyDirs,
  hydrateExpandedLazyDirs,
  indexProject,
  planChatFileOpen,
  resolveChatFile,
  toolFilePaths,
} from "./chat-files.js";
import { fileChangeRows, fileChanges } from "./file-changes.js";
import { MarkdownContent } from "./components/MarkdownContent.js";
import { MessageTimeline } from "./components/ActivityTrace.js";

const files = { root: "D:\\bot", paths: ["D:\\论文集\\gcl_scan\\GCL论文清单.md"], open() {} };
const tool: ToolCallSnapshot = { callId: "write", toolName: "Write", args: {}, status: "completed" };

describe("chat file references", () => {
  it("resolves review shorthand from the project tree, never guessing missing or duplicate files", () => {
    const root = "D:\\Desktop\\Agent\\haoAgent";
    const paths = ["packages/web-ui/src/components/NotificationCenter.tsx", "a/App.tsx", "b/App.tsx"];
    const project = { ...files, root, index: indexProject(root, paths.map(path => ({ type: "file", path, name: path.split("/").pop()! }))) };
    expect(resolveChatFile("NotificationCenter.tsx:159", project)).toBe(root + "\\" + paths[0].replaceAll("/", "\\"));
    expect(resolveChatFile("App.tsx:3", project)).toBeUndefined();
    expect(resolveChatFile("a/App.tsx:4", project)).toBe(root + "\\a\\App.tsx");
    expect(resolveChatFile("Missing.tsx", files)).toBeUndefined();
  });
  it.each(["streaming", "done"] as const)("shows compaction outside the %s process trace", status => {
    const html = renderToStaticMarkup(React.createElement(MessageTimeline, {
      messageId: "test", status, content: "ok", thought: "", toolCalls: [], mentionTokens: [],
      blocks: [{ type: "compaction", before: 275700, after: 19600 }, { type: "thought", text: "step" }, { type: "text", text: "ok" }],
    }));
    expect(html).toContain("275.7k → 19.6k 个 token");
  });
  it("does not treat a compaction notice as the final reply", () => {
    const html = renderToStaticMarkup(React.createElement(MessageTimeline, {
      messageId: "test", status: "done", content: "", thought: "", toolCalls: [], mentionTokens: [],
      blocks: [{ type: "thought", text: "step" }, { type: "compaction", before: 10, after: 2 }],
    }));
    expect(html).toContain("未生成回复");
  });
  it("keeps relative paths that the depth-limited project index has not seen", () => {
    const root = "D:\\Desktop\\Agent\\haoAgent";
    const index = indexProject(root, [{ type: "file", name: "App.tsx", path: "src/App.tsx" }]);
    const project = { ...files, root, index };
    expect(resolveChatFile("a/b/c/d/e/f/deep.ts:3", project)).toBe(root + "\\a\\b\\c\\d\\e\\f\\deep.ts");
  });
  it("prefers an exact project path over a tool suffix match", () => {
    const root = "D:\\repo";
    const project = {
      ...files, root, paths: ["D:\\repo\\lib\\src\\A.ts"],
      index: indexProject(root, [{ type: "file", name: "A.ts", path: "src/A.ts" }]),
    };
    expect(resolveChatFile("src/A.ts:23", project)).toBe(root + "\\src\\A.ts");
  });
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

  it("opens workspace text/code files in a center tab by default on desktop, falling back to reveal outside workspace or for binary formats", () => {
    const workspace = "D:\\Desktop\\Agent\\haoAgent";
    expect(planChatFileOpen({
      absolutePath: "D:\\Desktop\\Agent\\haoAgent\\start-desktop.bat",
      workspace,
      hasActiveChannel: true,
      hasDesktopReveal: true,
    })).toEqual({ action: "center", relPath: "start-desktop.bat", line: undefined });

    expect(planChatFileOpen({
      absolutePath: "d:\\desktop\\agent\\haoagent\\apps\\desktop\\src\\main.ts",
      workspace,
      hasActiveChannel: true,
      hasDesktopReveal: true,
      line: 184,
    })).toEqual({ action: "center", relPath: "apps/desktop/src/main.ts", line: 184 });

    for (const ext of ["pdf", "docx", "XLSX", "xls", "pptx"]) {
      const absolutePath = `${workspace}\\docs\\report.${ext}`;
      const options = { absolutePath, workspace, hasActiveChannel: true, hasDesktopReveal: true };
      expect(planChatFileOpen(options)).toEqual({ action: "center", relPath: `docs/report.${ext}` });
      expect(planChatFileOpen({ ...options, mode: "reveal" })).toEqual({ action: "reveal", path: absolutePath });
    }
    expect(planChatFileOpen({
      absolutePath: `${workspace}\\archive.zip`, workspace, hasActiveChannel: true, hasDesktopReveal: true,
    })).toMatchObject({ action: "reveal" });

    expect(planChatFileOpen({
      absolutePath: "D:\\论文集\\gcl_scan\\GCL论文清单.md",
      workspace,
      hasActiveChannel: true,
      hasDesktopReveal: true,
    })).toEqual({ action: "reveal", path: "D:\\论文集\\gcl_scan\\GCL论文清单.md" });

    expect(planChatFileOpen({
      absolutePath: "D:\\论文集\\gcl_scan\\GCL论文清单.md",
      workspace,
      hasActiveChannel: true,
      hasDesktopReveal: false,
    })).toEqual({
      action: "toast",
      message: "此文件位于工作区外，可在桌面端定位：D:\\论文集\\gcl_scan\\GCL论文清单.md",
    });

    expect(planChatFileOpen({
      absolutePath: "D:\\Desktop\\Agent\\haoAgent\\README.md",
      workspace,
      hasActiveChannel: true,
      hasDesktopReveal: true,
      mode: "reveal",
    })).toEqual({ action: "reveal", path: "D:\\Desktop\\Agent\\haoAgent\\README.md" });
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

  it("extracts Antigravity PascalCase Path labels and renders synthesized filePatch diffs", () => {
    const readTool: ToolCallSnapshot = {
      callId: "agy-read",
      toolName: "read_file",
      args: { Path: "D:\\Desktop\\Agent\\haoAgent\\packages\\runtime\\src\\manager.test.ts" },
      status: "completed",
    };
    const editToolRunning: ToolCallSnapshot = {
      callId: "agy-edit-running",
      toolName: "edit_file",
      args: { Path: "D:\\Desktop\\Agent\\haoAgent\\packages\\runtime\\src\\manager.test.ts" },
      status: "running",
    };
    const editToolPatched: ToolCallSnapshot = {
      callId: "agy-edit-done",
      toolName: "edit_file",
      args: { Path: "D:\\Desktop\\Agent\\haoAgent\\packages\\runtime\\src\\manager.test.ts" },
      status: "completed",
      filePatch: {
        path: "D:\\Desktop\\Agent\\haoAgent\\packages\\runtime\\src\\manager.test.ts",
        kind: "update",
        lines: ["@@ -1,2 +1,2 @@", "-const a = 1;", "+const a = 2;", " const b = 3;"],
      },
    };

    expect(toolFilePaths(readTool)).toEqual([
      "D:\\Desktop\\Agent\\haoAgent\\packages\\runtime\\src\\manager.test.ts",
    ]);

    const html = renderToStaticMarkup(React.createElement(MessageTimeline, {
      messageId: "agy-1",
      status: "streaming",
      content: "",
      thought: "",
      toolCalls: [readTool, editToolRunning, editToolPatched],
      mentionTokens: [],
      workspace: "D:\\Desktop\\Agent\\haoAgent",
      onOpenFile: files.open,
    }));

    expect(html).toContain("src/manager.test.ts");
    expect(html).not.toContain(">文件<");
    expect(html).toContain('class="file-add-count">+1');
    expect(html).toContain('class="file-remove-count">−1');
  });
});

describe("lazy directory hydration", () => {
  it("finds and hydrates nested expanded lazy directories in shallow-first order", async () => {
    const rootTree: BotFileNode[] = [
      { name: "docs", path: "docs", type: "dir", lazy: true },
      { name: "reports", path: "reports", type: "dir", lazy: true },
      { name: "other", path: "other", type: "dir", lazy: true },
    ];
    const expanded = { docs: true, "docs/sub": true, reports: true };
    expect(findExpandedLazyDirs(rootTree, expanded)).toEqual(["docs", "reports"]);

    const fetched: string[] = [];
    const hydrated = await hydrateExpandedLazyDirs(rootTree, expanded, async (dirPath) => {
      fetched.push(dirPath);
      if (dirPath === "docs") {
        return {
          dirPath,
          tree: [{ name: "sub", path: "docs/sub", type: "dir" as const, lazy: true }],
        };
      }
      if (dirPath === "docs/sub") {
        return {
          dirPath,
          tree: [{ name: "a.md", path: "docs/sub/a.md", type: "file" as const }],
        };
      }
      return {
        dirPath,
        tree: [{ name: "r.md", path: "reports/r.md", type: "file" as const }],
      };
    });

    expect(fetched).toEqual(["docs", "reports", "docs/sub"]);
    expect(hydrated.failed).toEqual({});
    expect(hydrated.tree[0]).toMatchObject({
      path: "docs",
      children: [
        {
          path: "docs/sub",
          children: [{ path: "docs/sub/a.md", type: "file" }],
        },
      ],
    });
    expect(hydrated.tree[0].lazy).toBeUndefined();
    expect(hydrated.tree[1].lazy).toBeUndefined();
    expect(hydrated.tree[2]).toMatchObject({ path: "other", lazy: true });
  });

  it("records failed directories once without blocking healthy siblings or looping", async () => {
    const rootTree: BotFileNode[] = [
      { name: "broken", path: "broken", type: "dir", lazy: true },
      { name: "healthy", path: "healthy", type: "dir", lazy: true },
    ];
    const calls: string[] = [];
    const hydrated = await hydrateExpandedLazyDirs(
      rootTree,
      { broken: true, healthy: true },
      async (dirPath) => {
        calls.push(dirPath);
        if (dirPath === "broken") throw new Error("permission denied");
        return {
          dirPath,
          tree: [{ name: "ok.txt", path: "healthy/ok.txt", type: "file" as const }],
        };
      }
    );

    expect(calls).toEqual(["broken", "healthy"]);
    expect(hydrated.failed).toEqual({ broken: "permission denied" });
    expect(hydrated.tree[0]).toMatchObject({ path: "broken", lazy: true });
    expect(hydrated.tree[1]).toMatchObject({
      path: "healthy",
      children: [{ path: "healthy/ok.txt", type: "file" }],
    });
  });

  it("stops fetching when cancelled", async () => {
    let cancelled = false;
    const fetched: string[] = [];
    const hydrated = await hydrateExpandedLazyDirs(
      [
        { name: "a", path: "a", type: "dir" as const, lazy: true },
        { name: "b", path: "b", type: "dir" as const, lazy: true },
      ],
      { a: true, b: true },
      async (dirPath) => {
        fetched.push(dirPath);
        cancelled = true;
        return { dirPath, tree: [] };
      },
      { concurrency: 1, isCancelled: () => cancelled }
    );
    expect(fetched).toEqual(["a"]);
    expect(hydrated.tree[0].lazy).toBe(true);
  });
});
