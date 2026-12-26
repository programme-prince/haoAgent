import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isValidAbsoluteLocalPath, registerWorkspaceFileIpc, type WorkspaceIpcEvent } from "./workspace-ipc.js";

function setupIpc(platform: NodeJS.Platform = "linux") {
  const handlers = new Map<string, (event: WorkspaceIpcEvent, ...args: unknown[]) => Promise<unknown>>();
  const mainFrame = { url: "file:///app/index.html" };
  const showItemInFolder = vi.fn();
  const openPath = vi.fn(async () => "");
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
      stat,
      platform,
    },
  );
  return { handlers, mainFrame, showItemInFolder, openPath, stat };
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
    const { handlers, mainFrame, showItemInFolder, openPath } = setupIpc("linux");
    const okEvent = { senderFrame: mainFrame };

    await expect(handlers.get("haoagent:open-workspace")!(okEvent, "relative")).rejects.toThrow();
    await expect(handlers.get("haoagent:open-workspace")!(okEvent, "/tmp/missing")).rejects.toThrow(/does not exist/i);
    await expect(handlers.get("haoagent:open-workspace")!(okEvent, "/tmp/session.jsonl")).rejects.toThrow(/does not exist/i);
    await expect(handlers.get("haoagent:reveal-file")!(okEvent, "/tmp/missing.jsonl")).rejects.toThrow(/does not exist/i);

    await handlers.get("haoagent:open-workspace")!(okEvent, "/tmp/proj");
    expect(openPath).toHaveBeenCalledWith(path.normalize("/tmp/proj"));

    await handlers.get("haoagent:reveal-file")!(okEvent, "/tmp/session.jsonl");
    expect(showItemInFolder).toHaveBeenCalledWith(path.normalize("/tmp/session.jsonl"));
  });
});
