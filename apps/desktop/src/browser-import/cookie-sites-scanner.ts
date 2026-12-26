import { dtCurrent } from "../desktop-locale.js";
import type { BrowserImportCookieSite, BrowserImportSourceId } from "@haoagent/shared";
import { chromiumTimeToUnixMs, chromiumTimeToUnixSec, decryptChromiumValue, readChromiumMasterKey } from "./chromium-decrypt.js";
import { writeCookiesViaCdp, type CdpCookieInput } from "./cookie-writer-cdp.js";
import { findCookiesDbPath, resolveProfilePath } from "./profile-detector.js";
import { BrowserDbLockedError, withReadOnlySqliteSnapshot } from "./sqlite-snapshot.js";

const SECOND_LEVEL_TLDS = new Set(["co.uk", "org.uk", "gov.uk", "com.cn", "net.cn", "org.cn", "gov.cn", "com.hk", "co.jp", "com.tw", "com.au"]);

export function toRegistrableDomain(hostKey: string): string {
  const clean = hostKey.trim().toLowerCase().replace(/^\.+/, "");
  if (!clean) return "";
  if (/^\d+\.\d+\.\d+\.\d+$/.test(clean) || clean === "localhost") return clean;
  const parts = clean.split(".").filter(Boolean);
  if (parts.length <= 2) return clean;
  const lastTwo = parts.slice(-2).join(".");
  if (SECOND_LEVEL_TLDS.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return lastTwo;
}

function mapSameSite(raw: unknown): "Strict" | "Lax" | "None" | undefined {
  const n = Number(raw);
  if (n === 2) return "Strict";
  if (n === 1) return "Lax";
  if (n === 0) return "None";
  return undefined;
}

export function scanCookieSitesForProfile(
  browserId: BrowserImportSourceId,
  profileDir: string
): { sites: BrowserImportCookieSite[]; locked?: boolean; error?: string } {
  const resolved = resolveProfilePath(browserId, profileDir);
  if (!resolved) return { sites: [], error: dtCurrent("browserImport.profileNotFound") };
  const dbPath = findCookiesDbPath(resolved.profilePath, resolved.kind);
  if (!dbPath) return { sites: [] };

  try {
    return withReadOnlySqliteSnapshot(dbPath, resolved.browserName, (db) => {
      const nowMs = Date.now();
      const map = new Map<string, { count: number; hosts: Set<string> }>();

      const rows =
        resolved.kind === "firefox"
          ? (db.prepare("SELECT host AS host_key, expiry AS expires_val FROM moz_cookies").all() as Array<{
              host_key: string;
              expires_val: bigint | number;
            }>)
          : (db.prepare("SELECT host_key, expires_utc AS expires_val FROM cookies").all() as Array<{
              host_key: string;
              expires_val: bigint | number;
            }>);

      for (const row of rows) {
        const expVal = Number(row.expires_val ?? 0);
        if (expVal > 0) {
          const expMs = resolved.kind === "firefox" ? (expVal > 1e12 ? expVal : expVal * 1000) : chromiumTimeToUnixMs(expVal);
          if (expMs > 0 && expMs < nowMs) continue;
        }
        const host = String(row.host_key || "").trim();
        const domain = toRegistrableDomain(host);
        if (!domain) continue;
        let bucket = map.get(domain);
        if (!bucket) {
          bucket = { count: 0, hosts: new Set() };
          map.set(domain, bucket);
        }
        bucket.count += 1;
        bucket.hosts.add(host);
      }

      const sites: BrowserImportCookieSite[] = Array.from(map.entries())
        .map(([domain, b]) => ({ domain, count: b.count, hosts: Array.from(b.hosts) }))
        .sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));
      return { sites };
    });
  } catch (err) {
    if (err instanceof BrowserDbLockedError) {
      return { sites: [], locked: true, error: err.message };
    }
    return { sites: [], error: err instanceof Error ? err.message : String(err) };
  }
}

export async function importCookiesFromProfile(params: {
  browserId: BrowserImportSourceId;
  profileDir: string;
  partition: string;
  cookieSites?: string[];
}): Promise<{
  imported: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  v20SkippedCount: number;
  locked?: boolean;
  error?: string;
}> {
  const resolved = resolveProfilePath(params.browserId, params.profileDir);
  if (!resolved) {
    return {
      imported: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      failed: 0,
      v20SkippedCount: 0,
      error: dtCurrent("browserImport.profileNotFound"),
    };
  }
  const dbPath = findCookiesDbPath(resolved.profilePath, resolved.kind);
  if (!dbPath) {
    return { imported: 0, created: 0, updated: 0, skipped: 0, failed: 0, v20SkippedCount: 0 };
  }

  const siteFilter = Array.isArray(params.cookieSites)
    ? new Set(params.cookieSites.map((s) => s.toLowerCase()))
    : null;
  if (siteFilter && siteFilter.size === 0) {
    return { imported: 0, created: 0, updated: 0, skipped: 0, failed: 0, v20SkippedCount: 0 };
  }

  try {
    if (resolved.kind === "firefox") {
      const cookies = withReadOnlySqliteSnapshot(dbPath, resolved.browserName, (db) => {
        const rows = db
          .prepare("SELECT host, name, value, path, expiry, isSecure, isHttpOnly, sameSite FROM moz_cookies")
          .all() as Array<Record<string, unknown>>;
        const out: CdpCookieInput[] = [];
        const nowSec = Math.floor(Date.now() / 1000);
        for (const row of rows) {
          const domain = String(row.host || "");
          if (siteFilter && !siteFilter.has(toRegistrableDomain(domain))) continue;
          const expRaw = Number(row.expiry ?? 0);
          const expires = expRaw > 1e12 ? Math.floor(expRaw / 1000) : expRaw > 0 ? expRaw : undefined;
          if (expires && expires < nowSec) continue;
          out.push({
            domain,
            name: String(row.name || ""),
            value: String(row.value || ""),
            path: String(row.path || "/"),
            expires,
            secure: Number(row.isSecure) === 1,
            httpOnly: Number(row.isHttpOnly) === 1,
            sameSite: mapSameSite(row.sameSite),
          });
        }
        return out;
      });
      const written = await writeCookiesViaCdp(params.partition, cookies);
      return { ...written, v20SkippedCount: 0 };
    }

    const masterKey = await readChromiumMasterKey(resolved.userDataDir);
    if (!masterKey) {
      return {
        imported: 0,
        created: 0,
        updated: 0,
        skipped: 0,
        failed: 0,
        v20SkippedCount: 0,
        error: dtCurrent("browserImport.localStateUnreadable"),
      };
    }

    const extracted = withReadOnlySqliteSnapshot(dbPath, resolved.browserName, (db) => {
      let schemaVersion = 0;
      try {
        const metaRow = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as { value?: unknown } | undefined;
        if (metaRow?.value !== undefined) schemaVersion = Number(metaRow.value);
      } catch {
        schemaVersion = 0;
      }

      const rows = db
        .prepare(
          "SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite FROM cookies"
        )
        .all() as Array<Record<string, unknown>>;

      const cookies: CdpCookieInput[] = [];
      let v20SkippedCount = 0;
      let skipped = 0;
      const nowSec = Math.floor(Date.now() / 1000);

      for (const row of rows) {
        const hostKey = String(row.host_key || "");
        if (siteFilter && !siteFilter.has(toRegistrableDomain(hostKey))) continue;
        const expires = row.expires_utc ? chromiumTimeToUnixSec(row.expires_utc as bigint | number) : undefined;
        if (expires && expires < nowSec) {
          skipped += 1;
          continue;
        }
        let value = typeof row.value === "string" ? row.value : "";
        if (!value && row.encrypted_value instanceof Uint8Array && row.encrypted_value.byteLength > 0) {
          const dec = decryptChromiumValue(row.encrypted_value, masterKey, {
            cookieSchemaVersion: schemaVersion,
            hostKey,
          });
          if (!dec.ok) {
            if (dec.reason === "v20_app_bound") v20SkippedCount += 1;
            else skipped += 1;
            continue;
          }
          value = dec.value;
        }
        cookies.push({
          domain: hostKey,
          name: String(row.name || ""),
          value,
          path: String(row.path || "/"),
          expires,
          secure: Number(row.is_secure) === 1,
          httpOnly: Number(row.is_httponly) === 1,
          sameSite: mapSameSite(row.samesite),
        });
      }
      return { cookies, v20SkippedCount, skipped };
    });

    const written = await writeCookiesViaCdp(params.partition, extracted.cookies);
    return {
      imported: written.imported,
      created: written.created,
      updated: written.updated,
      skipped: written.skipped + extracted.skipped,
      failed: written.failed,
      v20SkippedCount: extracted.v20SkippedCount,
    };
  } catch (err) {
    if (err instanceof BrowserDbLockedError) {
      return {
        imported: 0,
        created: 0,
        updated: 0,
        skipped: 0,
        failed: 0,
        v20SkippedCount: 0,
        locked: true,
        error: err.message,
      };
    }
    return {
      imported: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      failed: 0,
      v20SkippedCount: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
