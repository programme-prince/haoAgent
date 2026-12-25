import { dtCurrent } from "../desktop-locale.js";
import fs from "node:fs";
import path from "node:path";
import type { BrowserHistoryEntry, BrowserImportSourceId } from "@haoagent/shared";
import { getDataDir } from "@haoagent/shared";
import { chromiumTimeToUnixMs } from "./chromium-decrypt.js";
import { findHistoryDbPath, resolveProfilePath } from "./profile-detector.js";
import { BrowserDbLockedError, withReadOnlySqliteSnapshot } from "./sqlite-snapshot.js";

const MAX_HISTORY_ENTRIES = 5000;
const MAX_URL_LEN = 2048;

function getHistoryFilePath(): string {
  const dir = getDataDir();
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "browser-history.json");
}

export function sanitizeHistoryUrl(raw: string): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length > MAX_URL_LEN) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    parsed.username = "";
    parsed.password = "";
    return parsed.href.slice(0, MAX_URL_LEN);
  } catch {
    return null;
  }
}

export function loadPersistedBrowserHistory(): BrowserHistoryEntry[] {
  const filePath = getHistoryFilePath();
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function savePersistedBrowserHistory(entries: BrowserHistoryEntry[]): void {
  const filePath = getHistoryFilePath();
  const safe = entries.slice(0, MAX_HISTORY_ENTRIES);
  fs.writeFileSync(filePath, JSON.stringify(safe), "utf8");
}

export function mergePersistedHistory(incoming: BrowserHistoryEntry[]): BrowserHistoryEntry[] {
  const existing = loadPersistedBrowserHistory();
  const byUrl = new Map<string, BrowserHistoryEntry>();
  for (const item of [...existing, ...incoming]) {
    const cleanUrl = sanitizeHistoryUrl(item.url);
    if (!cleanUrl) continue;
    const prev = byUrl.get(cleanUrl);
    if (!prev) {
      byUrl.set(cleanUrl, {
        url: cleanUrl,
        title: (item.title || cleanUrl).slice(0, 240),
        visitedAt: Number.isFinite(item.visitedAt) ? item.visitedAt : Date.now(),
        visitCount: typeof item.visitCount === "number" && item.visitCount > 0 ? item.visitCount : 1,
        source: item.source ?? "local",
        favicon: item.favicon,
      });
    } else {
      byUrl.set(cleanUrl, {
        ...prev,
        title: item.title && item.title !== cleanUrl ? item.title.slice(0, 240) : prev.title,
        visitedAt: Math.max(prev.visitedAt, item.visitedAt || 0),
        visitCount: Math.max(prev.visitCount ?? 1, item.visitCount ?? 1),
        favicon: item.favicon || prev.favicon,
      });
    }
  }
  const merged = Array.from(byUrl.values())
    .sort((a, b) => b.visitedAt - a.visitedAt)
    .slice(0, MAX_HISTORY_ENTRIES);
  savePersistedBrowserHistory(merged);
  return merged;
}

export function importHistoryFromProfile(
  browserId: BrowserImportSourceId,
  profileDir: string
): { imported: number; skipped: number; failed: number; locked?: boolean; error?: string } {
  const resolved = resolveProfilePath(browserId, profileDir);
  if (!resolved) return { imported: 0, skipped: 0, failed: 0, error: dtCurrent("browserImport.profileNotFound") };
  const dbPath = findHistoryDbPath(resolved.profilePath, resolved.kind);
  if (!dbPath) return { imported: 0, skipped: 0, failed: 0 };

  try {
    const entries = withReadOnlySqliteSnapshot(dbPath, resolved.browserName, (db) => {
      const out: BrowserHistoryEntry[] = [];
      let skipped = 0;

      if (resolved.kind === "firefox") {
        const rows = db
          .prepare(
            "SELECT url, title, visit_count, last_visit_date FROM moz_places WHERE url IS NOT NULL ORDER BY last_visit_date DESC LIMIT 5000"
          )
          .all() as Array<Record<string, unknown>>;
        for (const row of rows) {
          const url = sanitizeHistoryUrl(String(row.url || ""));
          if (!url) {
            skipped += 1;
            continue;
          }
          const rawDate = Number(row.last_visit_date ?? 0);
          out.push({
            url,
            title: String(row.title || url).slice(0, 240),
            visitedAt: rawDate > 0 ? Math.floor(rawDate / 1000) : Date.now(),
            visitCount: Number(row.visit_count ?? 1) || 1,
            source: "imported",
          });
        }
      } else {
        const rows = db
          .prepare(
            "SELECT url, title, visit_count, last_visit_time FROM urls WHERE url IS NOT NULL ORDER BY last_visit_time DESC LIMIT 5000"
          )
          .all() as Array<Record<string, unknown>>;
        for (const row of rows) {
          const url = sanitizeHistoryUrl(String(row.url || ""));
          if (!url) {
            skipped += 1;
            continue;
          }
          const ms = row.last_visit_time ? chromiumTimeToUnixMs(row.last_visit_time as bigint | number) : 0;
          out.push({
            url,
            title: String(row.title || url).slice(0, 240),
            visitedAt: ms > 0 ? ms : Date.now(),
            visitCount: Number(row.visit_count ?? 1) || 1,
            source: "imported",
          });
        }
      }
      return { out, skipped };
    });

    mergePersistedHistory(entries.out);
    return { imported: entries.out.length, skipped: entries.skipped, failed: 0 };
  } catch (err) {
    if (err instanceof BrowserDbLockedError) {
      return { imported: 0, skipped: 0, failed: 0, locked: true, error: err.message };
    }
    return { imported: 0, skipped: 0, failed: 0, error: err instanceof Error ? err.message : String(err) };
  }
}
