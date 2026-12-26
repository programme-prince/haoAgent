import { dtCurrent } from "../desktop-locale.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { safeStorage } from "electron";
import type {
  BrowserImportSourceId,
  BrowserPasswordCsvImportResult,
  BrowserPasswordSummary,
} from "@haoagent/shared";
import { getDataDir } from "@haoagent/shared";
import { decryptChromiumValue, readChromiumMasterKey } from "./chromium-decrypt.js";
import { findLoginDataPaths, resolveProfilePath } from "./profile-detector.js";
import { BrowserDbLockedError, withReadOnlySqliteSnapshot } from "./sqlite-snapshot.js";

interface VaultEntry {
  id: string;
  origin: string;
  username: string;
  passwordEnc: string; // Electron safeStorage base64
  createdAt: number;
  updatedAt: number;
}

function getVaultPath(): string {
  const dir = getDataDir();
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "browser-passwords.vault.json");
}

function normalizeOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function readVault(): VaultEntry[] {
  const filePath = getVaultPath();
  if (!fs.existsSync(filePath)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function writeVault(entries: VaultEntry[]): void {
  fs.writeFileSync(getVaultPath(), JSON.stringify(entries), { encoding: "utf8", mode: 0o600 });
}

function upsertVaultEntries(items: Array<{ origin: string; username: string; password: string }>): {
  imported: number;
  skipped: number;
} {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error(dtCurrent("browserImport.safeStorageUnavailable"));
  }
  const vault = readVault();
  const byKey = new Map<string, VaultEntry>();
  for (const e of vault) byKey.set(`${e.origin}|${e.username}`, e);

  let imported = 0;
  let skipped = 0;
  const now = Date.now();
  for (const item of items) {
    const origin = normalizeOrigin(item.origin);
    if (!origin || !item.password) {
      skipped += 1;
      continue;
    }
    const key = `${origin}|${item.username}`;
    const enc = safeStorage.encryptString(item.password).toString("base64");
    const existing = byKey.get(key);
    byKey.set(key, {
      id: existing?.id ?? `pwd_${crypto.randomBytes(6).toString("hex")}`,
      origin,
      username: item.username,
      passwordEnc: enc,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
    imported += 1;
  }
  writeVault(Array.from(byKey.values()));
  return { imported, skipped };
}

export function listSavedPasswordSummaries(): BrowserPasswordSummary[] {
  return readVault().map(({ id, origin, username, createdAt, updatedAt }) => ({
    id,
    origin,
    username,
    createdAt,
    updatedAt,
  }));
}

export function matchPasswordsForOrigin(rawUrl: string): Array<{ id: string; username: string }> {
  const origin = normalizeOrigin(rawUrl);
  if (!origin) return [];
  return readVault()
    .filter((e) => e.origin === origin)
    .map(({ id, username }) => ({ id, username }));
}

export function unsealPasswordEntry(entryId: string): { origin: string; username: string; password: string } | null {
  if (!safeStorage.isEncryptionAvailable()) return null;
  const entry = readVault().find((e) => e.id === entryId);
  if (!entry) return null;
  try {
    const password = safeStorage.decryptString(Buffer.from(entry.passwordEnc, "base64"));
    return { origin: entry.origin, username: entry.username, password };
  } catch {
    return null;
  }
}

export function deleteSavedPassword(entryId: string): boolean {
  const vault = readVault();
  const next = vault.filter((e) => e.id !== entryId);
  if (next.length === vault.length) return false;
  writeVault(next);
  return true;
}

export function addSavedPassword(
  originRaw: string,
  username: string,
  password: string
): { ok: boolean; id?: string; error?: string } {
  const origin = normalizeOrigin(originRaw);
  if (!origin) return { ok: false, error: dtCurrent("browser.passwordVaultInvalidOrigin") };
  if (!password) return { ok: false, error: dtCurrent("browser.passwordVaultEmptyPassword") };
  try {
    upsertVaultEntries([{ origin, username: username.trim(), password }]);
    const saved = readVault().find((e) => e.origin === origin && e.username === username.trim());
    return { ok: true, id: saved?.id };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : dtCurrent("browser.passwordVaultSaveFailed") };
  }
}

export function clearAllSavedPasswords(): { removed: number } {
  const vault = readVault();
  const count = vault.length;
  writeVault([]);
  return { removed: count };
}

export async function importPasswordsFromProfile(
  browserId: BrowserImportSourceId,
  profileDir: string
): Promise<{ imported: number; skipped: number; failed: number; v20SkippedCount: number; locked?: boolean; error?: string }> {
  const resolved = resolveProfilePath(browserId, profileDir);
  if (!resolved) {
    return { imported: 0, skipped: 0, failed: 0, v20SkippedCount: 0, error: dtCurrent("browserImport.profileNotFound") };
  }
  if (resolved.kind !== "chromium") {
    return { imported: 0, skipped: 0, failed: 0, v20SkippedCount: 0 };
  }
  const dbPaths = findLoginDataPaths(resolved.profilePath);
  if (dbPaths.length === 0) {
    return { imported: 0, skipped: 0, failed: 0, v20SkippedCount: 0 };
  }

  try {
    const masterKey = await readChromiumMasterKey(resolved.userDataDir);
    if (!masterKey) {
      return { imported: 0, skipped: 0, failed: 0, v20SkippedCount: 0, error: dtCurrent("browserImport.keyUnreadable") };
    }

    const collected: Array<{ origin: string; username: string; password: string }> = [];
    let v20SkippedCount = 0;
    let skipped = 0;

    for (const dbPath of dbPaths) {
      withReadOnlySqliteSnapshot(dbPath, resolved.browserName, (db) => {
        const rows = db
          .prepare(
            "SELECT origin_url, username_value, password_value FROM logins WHERE blacklisted_by_user = 0 AND scheme = 0"
          )
          .all() as Array<Record<string, unknown>>;
        for (const row of rows) {
          const origin = String(row.origin_url || "");
          const username = String(row.username_value || "");
          const enc = row.password_value;
          if (!(enc instanceof Uint8Array) || enc.byteLength === 0) {
            skipped += 1;
            continue;
          }
          const dec = decryptChromiumValue(enc, masterKey);
          if (!dec.ok) {
            if (dec.reason === "v20_app_bound") v20SkippedCount += 1;
            else skipped += 1;
            continue;
          }
          collected.push({ origin, username, password: dec.value });
        }
      });
    }

    const saved = upsertVaultEntries(collected);
    return {
      imported: saved.imported,
      skipped: saved.skipped + skipped,
      failed: 0,
      v20SkippedCount,
    };
  } catch (err) {
    if (err instanceof BrowserDbLockedError) {
      return { imported: 0, skipped: 0, failed: 0, v20SkippedCount: 0, locked: true, error: err.message };
    }
    return {
      imported: 0,
      skipped: 0,
      failed: 0,
      v20SkippedCount: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

export function importPasswordsFromCsvFile(filePath: string): BrowserPasswordCsvImportResult {
  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) {
      return { ok: false, imported: 0, skipped: 0, error: dtCurrent("browserImport.csvEmpty") };
    }
    const header = parseCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
    const urlIdx = header.indexOf("url");
    const userIdx = header.indexOf("username");
    const passIdx = header.indexOf("password");
    if (urlIdx < 0 || passIdx < 0) {
      return { ok: false, imported: 0, skipped: 0, error: dtCurrent("browserImport.csvMissingCols") };
    }
    const items: Array<{ origin: string; username: string; password: string }> = [];
    for (const line of lines.slice(1)) {
      const cols = parseCsvLine(line);
      items.push({
        origin: cols[urlIdx] || "",
        username: userIdx >= 0 ? cols[userIdx] || "" : "",
        password: cols[passIdx] || "",
      });
    }
    const saved = upsertVaultEntries(items);
    return { ok: true, imported: saved.imported, skipped: saved.skipped };
  } catch (err) {
    return { ok: false, imported: 0, skipped: 0, error: err instanceof Error ? err.message : String(err) };
  }
}
