import fs from "node:fs";
import path from "node:path";
import { formatMessage, type ResolvedUiLocale } from "@haoagent/shared";
import { locateLocalExecutables } from "@haoagent/shared/local-executable";

export interface ResolvedEditorCommand {
  file: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

/**
 * Unwraps a Windows `.cmd`/`.bat` editor shim (e.g. VS Code / Cursor `code.cmd`) into a direct
 * `shell: false` invocation so arbitrary file paths with spaces or shell metacharacters (`&`, `|`,
 * `^`, `%`) can never be interpreted by `cmd.exe`.
 */
export function resolveWindowsCmdEditorShim(
  shimPath: string,
  targetPath: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  fileExists: (p: string) => boolean = (p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  },
  readFile: (p: string) => string = (p) => fs.readFileSync(p, "utf8"),
): ResolvedEditorCommand | null {
  let content: string;
  try {
    content = readFile(shimPath);
  } catch {
    return null;
  }
  const dir = path.win32.dirname(shimPath);
  const needsElectronRunAsNode = /\bELECTRON_RUN_AS_NODE=1\b/i.test(content);
  const env = needsElectronRunAsNode ? { ...baseEnv, ELECTRON_RUN_AS_NODE: "1" } : baseEnv;

  // Match VS Code / Cursor style: `"%~dp0\..\Code.exe" "%~dp0\..\resources\app\out\cli.js" %*`
  const exeWithScript = content.match(
    /"(?:%~dp0|%dp0%)[\\/]([^"\r\n]+\.exe)"[ \t]+"(?:%~dp0|%dp0%)[\\/]([^"\r\n]+\.(?:js|mjs|cjs))"[ \t]+%\*/i,
  );
  if (exeWithScript) {
    const exe = path.win32.resolve(dir, exeWithScript[1]);
    const script = path.win32.resolve(dir, exeWithScript[2]);
    if (fileExists(exe) && fileExists(script)) {
      return { file: exe, args: [script, targetPath], env };
    }
  }

  // Match direct native executable shim: `"%~dp0\..\Cursor.exe" %*`
  const directExe = content.match(/"(?:%~dp0|%dp0%)[\\/]([^"\r\n]+\.exe)"[ \t]+%\*/i);
  if (directExe) {
    const exe = path.win32.resolve(dir, directExe[1]);
    if (fileExists(exe)) {
      return { file: exe, args: [targetPath], env };
    }
  }

  return null;
}

export function resolveExternalEditorCommand(
  targetPath: string,
  candidates: readonly string[] = ["cursor", "code"],
  options?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    locate?: (name: string) => string[];
    fileExists?: (p: string) => boolean;
    readFile?: (p: string) => string;
  },
): ResolvedEditorCommand | null {
  if (!targetPath || /[\0\r\n]/.test(targetPath)) return null;
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const locate = options?.locate ?? ((name: string) => locateLocalExecutables(name, { env }));
  for (const name of candidates) {
    const found = locate(name);
    for (const candidate of found) {
      if (platform === "win32" && /\.(cmd|bat)$/i.test(candidate)) {
        const unwrapped = resolveWindowsCmdEditorShim(
          candidate,
          targetPath,
          env,
          options?.fileExists,
          options?.readFile,
        );
        if (unwrapped) return unwrapped;
        continue;
      }
      return { file: candidate, args: [targetPath], env };
    }
  }
  return null;
}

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
