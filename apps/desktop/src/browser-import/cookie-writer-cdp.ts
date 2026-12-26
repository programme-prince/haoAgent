import { BrowserWindow, session } from "electron";

export interface CdpCookieInput {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
  url?: string;
}

// Device-bound Google cookies should never be copied between browsers/profiles.
const EXCLUDED_DEVICE_BOUND_COOKIES = new Set([
  "SIDCC",
  "__Secure-1PSIDCC",
  "__Secure-3PSIDCC",
  "__Secure-STRP",
  "AEC",
]);

const BATCH_SIZE = 250;
const partitionLocks = new Map<string, Promise<void>>();

async function withPartitionLock<T>(partition: string, fn: () => Promise<T>): Promise<T> {
  const prev = partitionLocks.get(partition) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((r) => {
    release = r;
  });
  const tail = prev.then(() => next);
  partitionLocks.set(partition, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (partitionLocks.get(partition) === tail) {
      partitionLocks.delete(partition);
    }
  }
}

export function shouldSkipDeviceBoundCookie(name: string, domain: string): boolean {
  if (!EXCLUDED_DEVICE_BOUND_COOKIES.has(name)) return false;
  return /(?:^|\.)google\./i.test(domain);
}

export interface CdpCookieSnapshot {
  name: string;
  value: string;
  domain: string;
  path: string;
  httpOnly?: boolean;
  secure?: boolean;
}

export interface CookieWriteResult {
  imported: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
}

function cookieKey(c: { domain: string; path?: string; name: string }): string {
  return `${c.domain.toLowerCase()}|${c.path || "/"}|${c.name}`;
}

function matchesExpectedCookie(actual: CdpCookieSnapshot | undefined, expected: CdpCookieInput): boolean {
  if (!actual) return false;
  // Compare strictly in memory; never log cookie values.
  if (actual.value !== expected.value) return false;
  if (Boolean(actual.httpOnly) !== Boolean(expected.httpOnly)) return false;
  if (Boolean(actual.secure) !== Boolean(expected.secure)) return false;
  return true;
}

/**
 * Classifies verified cookie writes purely in memory by comparing pre-write
 * and post-write snapshots against candidate values and security flags.
 */
export function classifyCookieWriteReadback(
  candidates: CdpCookieInput[],
  beforeCookies: CdpCookieSnapshot[],
  afterCookies: CdpCookieSnapshot[]
): { created: number; updated: number; failed: number; missing: CdpCookieInput[] } {
  const beforeMap = new Map<string, CdpCookieSnapshot>();
  for (const c of beforeCookies) beforeMap.set(cookieKey(c), c);

  const afterMap = new Map<string, CdpCookieSnapshot>();
  for (const c of afterCookies) afterMap.set(cookieKey(c), c);

  const uniqueCandidates = new Map<string, CdpCookieInput>();
  for (const candidate of candidates) {
    uniqueCandidates.set(cookieKey(candidate), candidate);
  }

  let created = 0;
  let updated = 0;
  let failed = 0;
  const missing: CdpCookieInput[] = [];

  for (const [key, candidate] of uniqueCandidates.entries()) {
    const actual = afterMap.get(key);
    if (!matchesExpectedCookie(actual, candidate)) {
      failed += 1;
      missing.push(candidate);
      continue;
    }
    if (beforeMap.has(key)) {
      updated += 1;
    } else {
      created += 1;
    }
  }

  return { created, updated, failed, missing };
}

/**
 * Writes cookies into the target Electron session partition using a hidden
 * auxiliary BrowserWindow + CDP `Network.setCookies` (batches of 250) with
 * in-memory `Network.getAllCookies` readback verification and per-cookie
 * fallback. Never logs cookie values or credentials.
 */
export async function writeCookiesViaCdp(
  partition: string,
  rawCookies: CdpCookieInput[]
): Promise<CookieWriteResult> {
  const filtered: CdpCookieInput[] = [];
  let skipped = 0;
  for (const c of rawCookies) {
    if (!c.name || !c.domain) {
      skipped += 1;
      continue;
    }
    if (shouldSkipDeviceBoundCookie(c.name, c.domain)) {
      skipped += 1;
      continue;
    }
    filtered.push({
      ...c,
      path: c.path || "/",
      sameSite: c.sameSite === "None" && !c.secure ? "Lax" : c.sameSite,
    });
  }

  if (filtered.length === 0) {
    return { imported: 0, created: 0, updated: 0, skipped, failed: 0 };
  }

  return withPartitionLock(partition, async () => {
    const targetSession = session.fromPartition(partition);
    const auxWin = new BrowserWindow({
      show: false,
      width: 1,
      height: 1,
      webPreferences: {
        partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    try {
      await auxWin.loadURL("data:text/html,");
      const dbg = auxWin.webContents.debugger;
      dbg.attach("1.3");
      await dbg.sendCommand("Network.enable");

      const beforeRes = (await dbg.sendCommand("Network.getAllCookies")) as {
        cookies?: CdpCookieSnapshot[];
      };
      const beforeCookies = beforeRes.cookies ?? [];

      for (let i = 0; i < filtered.length; i += BATCH_SIZE) {
        const batch = filtered.slice(i, i + BATCH_SIZE);
        await dbg.sendCommand("Network.setCookies", { cookies: batch }).catch(() => {});
      }

      // Verify persisted cookies against expected values/flags in memory
      const afterBatchRes = (await dbg.sendCommand("Network.getAllCookies")) as {
        cookies?: CdpCookieSnapshot[];
      };
      let readback = classifyCookieWriteReadback(
        filtered,
        beforeCookies,
        afterBatchRes.cookies ?? []
      );

      if (readback.missing.length > 0) {
        let anyRetried = false;
        for (const c of readback.missing) {
          try {
            const res = (await dbg.sendCommand("Network.setCookie", c)) as { success?: boolean } | undefined;
            if (res?.success !== false) {
              anyRetried = true;
            }
          } catch {
            // Leave unverified cookie counted as failed
          }
        }
        if (anyRetried) {
          const finalRes = (await dbg.sendCommand("Network.getAllCookies")) as {
            cookies?: CdpCookieSnapshot[];
          };
          readback = classifyCookieWriteReadback(
            filtered,
            beforeCookies,
            finalRes.cookies ?? []
          );
        }
      }

      await targetSession.cookies.flushStore();
      try {
        dbg.detach();
      } catch {
        // ignore
      }
      const imported = readback.created + readback.updated;
      return {
        imported,
        created: readback.created,
        updated: readback.updated,
        skipped,
        failed: readback.failed,
      };
    } finally {
      if (!auxWin.isDestroyed()) auxWin.destroy();
    }
  });
}
