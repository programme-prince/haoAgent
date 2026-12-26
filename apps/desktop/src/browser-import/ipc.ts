import { dtCurrent } from "../desktop-locale.js";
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
import { classifyBrowserImportStatus } from "./import-status.js";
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
import { detectAllBrowserProfiles, getBrowserImportCapabilities, resolveProfilePath } from "./profile-detector.js";

export function registerBrowserImportIpc(
  win: BrowserWindow,
  verifySender: (event: Electron.IpcMainInvokeEvent) => void
): void {
  win.webContents.ipc.handle("haoagent:browser-import-detect", async (event) => {
    verifySender(event);
    return { profiles: detectAllBrowserProfiles(), capabilities: getBrowserImportCapabilities() };
  });

  win.webContents.ipc.handle(
    "haoagent:browser-import-list-sites",
    async (event, params: { browserId?: BrowserImportSourceId; profileDir?: string }) => {
      verifySender(event);
      if (!params?.browserId || !params?.profileDir) {
        return { sites: [], error: dtCurrent("browserImport.missingParams") };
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
          status: "failed",
          browserName: req.browserId,
          profileName: req.profileDir,
          error: dtCurrent("browserImport.profileNotFound"),
          messages: [dtCurrent("browserImport.profileNotFound")],
        };
      }

      const partition = sanitizeWebviewPartition(req.partition);
      const messages: string[] = [];
      let locked = false;

      let cookies: BrowserImportResult["cookies"];
      if (req.categories?.cookies) {
        if (!Array.isArray(req.cookieSites) || req.cookieSites.length === 0) {
          // Fail closed at the IPC boundary so omitted/empty cookieSites never falls back to all sites.
          cookies = { imported: 0, created: 0, updated: 0, skipped: 0, failed: 0, v20SkippedCount: 0 };
        } else {
          cookies = await importCookiesFromProfile({
            browserId: req.browserId,
            profileDir: req.profileDir,
            partition,
            cookieSites: req.cookieSites,
          });
        }
        if (cookies.locked) locked = true;
        if (cookies.imported > 0) messages.push(dtCurrent("browserImport.cookiesImported", { count: cookies.imported }));
        if (cookies.v20SkippedCount && cookies.v20SkippedCount > 0) {
          messages.push(
            dtCurrent("browserImport.cookiesV20Skipped", { count: cookies.v20SkippedCount })
          );
        }
        if (cookies.error) messages.push(cookies.error);
      }

      let history: BrowserImportResult["history"];
      if (req.categories?.history) {
        history = importHistoryFromProfile(req.browserId, req.profileDir);
        if (history.locked) locked = true;
        if (history.imported > 0) messages.push(dtCurrent("browserImport.historyImported", { count: history.imported }));
        if (history.error) messages.push(history.error);
      }

      let passwords: BrowserImportResult["passwords"];
      if (req.categories?.passwords) {
        passwords = await importPasswordsFromProfile(req.browserId, req.profileDir);
        if (passwords.locked) locked = true;
        if (passwords.imported > 0) messages.push(dtCurrent("browserImport.passwordsImported", { count: passwords.imported }));
        if (passwords.v20SkippedCount && passwords.v20SkippedCount > 0) {
          messages.push(
            dtCurrent("browserImport.passwordsV20Skipped", { count: passwords.v20SkippedCount })
          );
        }
        if (passwords.error) messages.push(passwords.error);
      }

      const totalImported =
        (cookies?.imported ?? 0) +
        (history?.imported ?? 0) +
        (passwords?.imported ?? 0);
      const totalSkipped =
        (cookies?.skipped ?? 0) +
        (cookies?.v20SkippedCount ?? 0) +
        (history?.skipped ?? 0) +
        (passwords?.skipped ?? 0) +
        (passwords?.v20SkippedCount ?? 0);
      const totalFailed =
        (cookies?.failed ?? 0) +
        (history?.failed ?? 0) +
        (passwords?.failed ?? 0);
      const hasError = Boolean(cookies?.error || history?.error || passwords?.error);
      const status = classifyBrowserImportStatus({
        locked,
        hasError,
        imported: totalImported,
        skipped: totalSkipped,
        failed: totalFailed,
      });
      if (status === "none") {
        messages.push(dtCurrent("browserImport.noneWritten"));
      }

      return {
        ok: status === "success" || status === "partial",
        status,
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
        title: dtCurrent("browserImport.pickCookieTitle"),
        properties: ["openFile"],
        filters: [
          { name: dtCurrent("browserImport.cookieFilterLabel"), extensions: ["json", "txt"] },
          { name: dtCurrent("browserImport.allFilesFilter"), extensions: ["*"] },
        ],
      });
      if (pick.canceled || !pick.filePaths[0]) {
        return { ok: false, cancelled: true, imported: 0, created: 0, updated: 0, skipped: 0, failed: 0 };
      }
      return importCookieFileToPartition(pick.filePaths[0], partition);
    }
  );

  win.webContents.ipc.handle("haoagent:browser-import-password-csv", async (event) => {
    verifySender(event);
    const pick = await dialog.showOpenDialog(win, {
      title: dtCurrent("browserImport.pickCsvTitle"),
      properties: ["openFile"],
      filters: [{ name: dtCurrent("browserImport.csvFilterLabel"), extensions: ["csv"] }],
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
