import fs from "node:fs";
import path from "node:path";
import { formatMessage, type ResolvedUiLocale } from "@haoagent/shared";

export interface WorkspaceIpcFrame {
  url: string;
}

export interface WorkspaceIpcEvent {
  senderFrame: WorkspaceIpcFrame | null;
}

export interface WorkspaceIpcRegistrar {
  handle(channel: string, listener: (event: WorkspaceIpcEvent, ...args: unknown[]) => Promise<unknown>): void;
}

export interface WorkspaceIpcDeps {
  mainFrame: WorkspaceIpcFrame;
  entryUrl: string;
  getLocale: () => ResolvedUiLocale;
  showItemInFolder: (fullPath: string) => void;
  openPath: (fullPath: string) => Promise<string>;
  trashItem?: (fullPath: string) => Promise<void>;
  openInEditor?: (fullPath: string) => Promise<string>;
  stat?: (targetPath: string) => Promise<{ isFile(): boolean; isDirectory(): boolean } | null>;
  platform?: NodeJS.Platform;
}

export function isValidAbsoluteLocalPath(file: unknown, platform: NodeJS.Platform = process.platform): file is string {
  if (typeof file !== "string" || !file.trim() || file.includes("\0")) return false;
  const platformPath = platform === "win32" ? path.win32 : path.posix;
  if (!platformPath.isAbsolute(file)) return false;
  if (platform === "win32" && !/^[a-z]:[\\/][^:]*$/i.test(file)) return false;
  return true;
}

function defaultStat(targetPath: string): Promise<{ isFile(): boolean; isDirectory(): boolean } | null> {
  return fs.promises.stat(targetPath).catch(() => null);
}

/**
 * Registers controlled desktop IPC handlers for revealing log files and opening
 * workspace directories. Strictly enforces main-frame origin equality, absolute
 * local path validation, and existence checks before delegating to OS shell.
 */
export function registerWorkspaceFileIpc(ipc: WorkspaceIpcRegistrar, deps: WorkspaceIpcDeps): void {
  const statFn = deps.stat ?? defaultStat;
  const platform = deps.platform ?? process.platform;

  const assertTrusted = (event: WorkspaceIpcEvent): void => {
    if (event.senderFrame !== deps.mainFrame || event.senderFrame?.url !== deps.entryUrl) {
      throw new Error(formatMessage("file.invalidPath", deps.getLocale()));
    }
  };

  ipc.handle("haoagent:reveal-file", async (event, file: unknown) => {
    assertTrusted(event);
    if (!isValidAbsoluteLocalPath(file, platform)) {
      throw new Error(formatMessage("file.invalidPath", deps.getLocale()));
    }
    const stat = await statFn(file);
    if (!stat || (!stat.isFile() && !stat.isDirectory())) {
      throw new Error(formatMessage("file.notFound", deps.getLocale()));
    }
    deps.showItemInFolder(path.normalize(file));
  });

  ipc.handle("haoagent:open-workspace", async (event, dir: unknown) => {
    assertTrusted(event);
    if (!isValidAbsoluteLocalPath(dir, platform)) {
      throw new Error(formatMessage("file.invalidPath", deps.getLocale()));
    }
    const stat = await statFn(dir);
    if (!stat || !stat.isDirectory()) {
      throw new Error(formatMessage("file.notFound", deps.getLocale()));
    }
    const openError = await deps.openPath(path.normalize(dir));
    if (openError) {
      throw new Error(openError);
    }
  });

  ipc.handle("haoagent:trash-file", async (event, file: unknown) => {
    assertTrusted(event);
    if (!deps.trashItem) {
      throw new Error(formatMessage("file.invalidPath", deps.getLocale()));
    }
    if (!isValidAbsoluteLocalPath(file, platform)) {
      throw new Error(formatMessage("file.invalidPath", deps.getLocale()));
    }
    const stat = await statFn(file);
    if (!stat || (!stat.isFile() && !stat.isDirectory())) {
      throw new Error(formatMessage("file.notFound", deps.getLocale()));
    }
    await deps.trashItem(path.normalize(file));
  });

  ipc.handle("haoagent:open-in-editor", async (event, target: unknown) => {
    assertTrusted(event);
    if (!isValidAbsoluteLocalPath(target, platform)) {
      throw new Error(formatMessage("file.invalidPath", deps.getLocale()));
    }
    const stat = await statFn(target);
    if (!stat || (!stat.isFile() && !stat.isDirectory())) {
      throw new Error(formatMessage("file.notFound", deps.getLocale()));
    }
    const normalized = path.normalize(target);
    if (deps.openInEditor) {
      const err = await deps.openInEditor(normalized);
      if (!err) return;
    }
    const openError = await deps.openPath(normalized);
    if (openError) {
      throw new Error(openError);
    }
  });
}
