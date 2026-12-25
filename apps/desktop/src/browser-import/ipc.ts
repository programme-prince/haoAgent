import { dialog, type BrowserWindow } from "electron";
import type {
  BrowserHistoryEntry,
  BrowserImportResult,
  BrowserImportRunRequest,
  BrowserImportSourceId,
} from "@haoagent/shared";
import { sanitizeWebviewPartition } from "../browser-bridge.js";
import { importCookieFileToPartition } from "./cookie-file-importer.js";
import { importCookiesFromProfile, scanCookieSitesForProfile } from "./cookie-sites-scanner.js";
import {
  importHistoryFromProfile,
  loadPersistedBrowserHistory,
  mergePersistedHistory,
} from "./history-importer.js";
import {
  addSavedPassword,
  clearAllSavedPasswords,
  deleteSavedPassword,
  importPasswordsFromCsvFile,
  importPasswordsFromProfile,
  listSavedPasswordSummaries,
} from "./password-vault.js";
import { detectAllBrowserProfiles, resolveProfilePath } from "./profile-detector.js";

export function registerBrowserImportIpc(
  win: BrowserWindow,
  verifySender: (event: Electron.IpcMainInvokeEvent) => void
): void {
  win.webContents.ipc.handle("haoagent:browser-import-detect", async (event) => {
    verifySender(event);
    return { profiles: detectAllBrowserProfiles() };
  });

  win.webContents.ipc.handle(
    "haoagent:browser-import-list-sites",
    async (event, params: { browserId?: BrowserImportSourceId; profileDir?: string }) => {
      verifySender(event);
      if (!params?.browserId || !params?.profileDir) {
        return { sites: [], error: "缺少浏览器参数" };
      }
      return scanCookieSitesForProfile(params.browserId, params.profileDir);
    }
  );

  win.webContents.ipc.handle(
    "haoagent:browser-import-run",
    async (event, req: BrowserImportRunRequest): Promise<BrowserImportResult> => {
      verifySender(event);
      const resolved = resolveProfilePath(req.browserId, req.profileDir);
      if (!resolved) {
        return {
          ok: false,
          browserName: req.browserId,
          profileName: req.profileDir,
          error: "未找到指定的本地浏览器配置",
          messages: ["未找到指定的本地浏览器配置"],
        };
      }

      const partition = sanitizeWebviewPartition(req.partition);
      const messages: string[] = [];
      let locked = false;

      let cookies: BrowserImportResult["cookies"];
      if (req.categories?.cookies) {
        cookies = await importCookiesFromProfile({
          browserId: req.browserId,
          profileDir: req.profileDir,
          partition,
          cookieSites: req.cookieSites,
        });
        if (cookies.locked) locked = true;
        if (cookies.imported > 0) messages.push(`已导入 ${cookies.imported} 条 Cookie`);
        if (cookies.v20SkippedCount && cookies.v20SkippedCount > 0) {
          messages.push(
            `有 ${cookies.v20SkippedCount} 条 Cookie 受应用绑定加密（v20）保护无法直接读取，建议改用左下角「Cookie 文件...」导入`
          );
        }
        if (cookies.error) messages.push(cookies.error);
      }

      let history: BrowserImportResult["history"];
      if (req.categories?.history) {
        history = importHistoryFromProfile(req.browserId, req.profileDir);
        if (history.locked) locked = true;
        if (history.imported > 0) messages.push(`已导入 ${history.imported} 条浏览记录`);
        if (history.error) messages.push(history.error);
      }

      let passwords: BrowserImportResult["passwords"];
      if (req.categories?.passwords) {
        passwords = await importPasswordsFromProfile(req.browserId, req.profileDir);
        if (passwords.locked) locked = true;
        if (passwords.imported > 0) messages.push(`已安全导入 ${passwords.imported} 条密码`);
        if (passwords.v20SkippedCount && passwords.v20SkippedCount > 0) {
          messages.push(
            `有 ${passwords.v20SkippedCount} 条密码受应用绑定加密（v20）保护无法直接读取，可在密码项中使用 CSV 文件导入`
          );
        }
        if (passwords.error) messages.push(passwords.error);
      }

      return {
        ok: !locked && (
          Boolean(cookies?.imported) ||
          Boolean(history?.imported) ||
          Boolean(passwords?.imported) ||
          Boolean(cookies?.v20SkippedCount) ||
          Boolean(passwords?.v20SkippedCount)
        ),
        browserName: resolved.browserName,
        profileName: req.profileDir,
        locked,
        cookies,
        history,
        passwords,
        messages,
      };
    }
  );

  win.webContents.ipc.handle(
    "haoagent:browser-import-cookie-file",
    async (event, partitionRaw: unknown) => {
      verifySender(event);
      const partition = sanitizeWebviewPartition(partitionRaw);
      const pick = await dialog.showOpenDialog(win, {
        title: "选择 Cookie 文件",
        properties: ["openFile"],
        filters: [
          { name: "Cookie 文件 (JSON / Netscape TXT)", extensions: ["json", "txt"] },
          { name: "所有文件", extensions: ["*"] },
        ],
      });
      if (pick.canceled || !pick.filePaths[0]) {
        return { ok: false, cancelled: true, imported: 0, skipped: 0, failed: 0 };
      }
      return importCookieFileToPartition(pick.filePaths[0], partition);
    }
  );

  win.webContents.ipc.handle("haoagent:browser-import-password-csv", async (event) => {
    verifySender(event);
    const pick = await dialog.showOpenDialog(win, {
      title: "选择浏览器导出的密码 CSV 文件",
      properties: ["openFile"],
      filters: [{ name: "CSV 文件", extensions: ["csv"] }],
    });
    if (pick.canceled || !pick.filePaths[0]) {
      return { ok: false, cancelled: true, imported: 0, skipped: 0 };
    }
    return importPasswordsFromCsvFile(pick.filePaths[0]);
  });

  win.webContents.ipc.handle("haoagent:browser-history-list", async (event) => {
    verifySender(event);
    return loadPersistedBrowserHistory();
  });

  win.webContents.ipc.handle(
    "haoagent:browser-history-save",
    async (event, entries: unknown) => {
      verifySender(event);
      if (Array.isArray(entries)) {
        mergePersistedHistory(entries as BrowserHistoryEntry[]);
      }
    }
  );

  win.webContents.ipc.handle("haoagent:browser-passwords-list", async (event) => {
    verifySender(event);
    return listSavedPasswordSummaries();
  });

  win.webContents.ipc.handle("haoagent:browser-passwords-delete", async (event, id: unknown) => {
    verifySender(event);
    return typeof id === "string" ? deleteSavedPassword(id) : false;
  });

  win.webContents.ipc.handle(
    "haoagent:browser-passwords-add",
    async (event, entry: { origin?: unknown; username?: unknown; password?: unknown } | undefined) => {
      verifySender(event);
      return addSavedPassword(
        String(entry?.origin ?? ""),
        String(entry?.username ?? ""),
        String(entry?.password ?? "")
      );
    }
  );

  win.webContents.ipc.handle("haoagent:browser-passwords-clear-all", async (event) => {
    verifySender(event);
    return clearAllSavedPasswords();
  });
}
