import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  isValidAbsoluteLocalPath,
  registerWorkspaceFileIpc,
  resolveExternalEditorCommand,
  resolveWindowsCmdEditorShim,
  type WorkspaceIpcEvent,
} from "./workspace-ipc.js";

function setupIpc(platform: NodeJS.Platform = "linux") {
  const handlers = new Map<string, (event: WorkspaceIpcEvent, ...args: unknown[]) => Promise<unknown>>();
  const mainFrame = { url: "file:///app/index.html" };
  const showItemInFolder = vi.fn();
  const openPath = vi.fn(async () => "");
  const trashItem = vi.fn(async () => {});
  const openInEditor = vi.fn(async () => "");
  const stat = vi.fn(async (target: string) => {
    if (target.includes("missing")) return null;
    if (target.endsWith(".jsonl") || target.endsWith(".log")) {
      return { isFile: () => true, isDirectory: () => false };
    }
    return { isFile: () => false, isDirectory: () => true };
  });
  registerWorkspaceFileIpc(
    {
      handle(channel, listener) {
        handlers.set(channel, listener);
      },
    },
    {
      mainFrame,
      entryUrl: mainFrame.url,
      getLocale: () => "en-US",
      showItemInFolder,
      openPath,
      trashItem,
      openInEditor,
      stat,
      platform,
    },
  );
  return { handlers, mainFrame, showItemInFolder, openPath, trashItem, openInEditor, stat };
}

describe("workspace IPC handlers", () => {
  it("validates absolute paths cross-platform", () => {
    expect(isValidAbsoluteLocalPath("C:\\repo\\project", "win32")).toBe(true);
    expect(isValidAbsoluteLocalPath("C:relative", "win32")).toBe(false);
    expect(isValidAbsoluteLocalPath("C:\\bad:stream", "win32")).toBe(false);
    expect(isValidAbsoluteLocalPath("/srv/project", "win32")).toBe(false);
    expect(isValidAbsoluteLocalPath("C:\\repo\\project", "linux")).toBe(false);
    expect(isValidAbsoluteLocalPath("/srv/project", "linux")).toBe(true);
    expect(isValidAbsoluteLocalPath("relative/path", "linux")).toBe(false);
    expect(isValidAbsoluteLocalPath("/bad\0path", "linux")).toBe(false);
    expect(isValidAbsoluteLocalPath(123, "linux")).toBe(false);
    expect(isValidAbsoluteLocalPath("/srv/project", "darwin")).toBe(true);
  });

  it("rejects cross-frame calls for both reveal-file and open-workspace", async () => {
    const { handlers, showItemInFolder, openPath } = setupIpc("linux");
    const badEvent = { senderFrame: { url: "https://evil.example" } };
    await expect(handlers.get("haoagent:reveal-file")!(badEvent, "/tmp/a.jsonl")).rejects.toThrow();
    await expect(handlers.get("haoagent:open-workspace")!(badEvent, "/tmp/proj")).rejects.toThrow();
    expect(showItemInFolder).not.toHaveBeenCalled();
    expect(openPath).not.toHaveBeenCalled();
  });

  it("rejects invalid or missing paths and opens valid ones", async () => {
    const { handlers, mainFrame, showItemInFolder, openPath, trashItem, openInEditor } = setupIpc("linux");
    const okEvent = { senderFrame: mainFrame };

    await expect(handlers.get("haoagent:open-workspace")!(okEvent, "relative")).rejects.toThrow();
    await expect(handlers.get("haoagent:open-workspace")!(okEvent, "/tmp/missing")).rejects.toThrow(/does not exist/i);
    await expect(handlers.get("haoagent:open-workspace")!(okEvent, "/tmp/session.jsonl")).rejects.toThrow(/does not exist/i);
    await expect(handlers.get("haoagent:reveal-file")!(okEvent, "/tmp/missing.jsonl")).rejects.toThrow(/does not exist/i);

    await handlers.get("haoagent:open-workspace")!(okEvent, "/tmp/proj");
    expect(openPath).toHaveBeenCalledWith(path.normalize("/tmp/proj"));

    await handlers.get("haoagent:reveal-file")!(okEvent, "/tmp/session.jsonl");
    expect(showItemInFolder).toHaveBeenCalledWith(path.normalize("/tmp/session.jsonl"));

    await handlers.get("haoagent:trash-file")!(okEvent, "/tmp/session.jsonl");
    expect(trashItem).toHaveBeenCalledWith(path.normalize("/tmp/session.jsonl"));

    await handlers.get("haoagent:open-in-editor")!(okEvent, "/tmp/proj");
    expect(openInEditor).toHaveBeenCalledWith(path.normalize("/tmp/proj"));
  });

  it("unwraps Windows .cmd editor shims without shell execution and preserves special characters", () => {
    const shimPath = "C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd";
    const shimBody = [
      "@echo off",
      "setlocal",
      "set VSCODE_DEV=",
      "set ELECTRON_RUN_AS_NODE=1",
      '"%~dp0\\..\\Code.exe" "%~dp0\\..\\resources\\app\\out\\cli.js" %*',
      "endlocal",
    ].join("\r\n");
    const target = "C:\\Users\\Alice Bob\\repo & demo\\file%1.ts";
    const resolved = resolveWindowsCmdEditorShim(
      shimPath,
      target,
      { PATH: "C:\\Windows" },
      (p) => p.endsWith("Code.exe") || p.endsWith("cli.js"),
      () => shimBody,
    );
    expect(resolved).toEqual({
      file: "C:\\Program Files\\Microsoft VS Code\\Code.exe",
      args: ["C:\\Program Files\\Microsoft VS Code\\resources\\app\\out\\cli.js", target],
      env: { PATH: "C:\\Windows", ELECTRON_RUN_AS_NODE: "1" },
    });

    // Unparseable .cmd shim must be skipped instead of falling back to cmd.exe shell invocation.
    const skipped = resolveExternalEditorCommand(target, ["code"], {
      platform: "win32",
      env: {},
      locate: () => [shimPath],
      fileExists: () => true,
      readFile: () => "@echo off\r\necho custom %*\r\n",
    });
    expect(skipped).toBeNull();

    // Control characters / newlines in target path are rejected.
    expect(resolveExternalEditorCommand("/tmp/foo\nbar", ["code"], {
      platform: "linux",
      locate: () => ["/usr/bin/code"],
    })).toBeNull();
  });
});
