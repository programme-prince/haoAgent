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

/**
 * Writes cookies into the target Electron session partition using a hidden
 * auxiliary BrowserWindow + CDP `Network.setCookies` (batches of 250) with
 * `Network.getAllCookies` verification and per-cookie fallback.
 */
export async function writeCookiesViaCdp(
  partition: string,
  rawCookies: CdpCookieInput[]
): Promise<{ imported: number; skipped: number; failed: number }> {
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
    return { imported: 0, skipped, failed: 0 };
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

      for (let i = 0; i < filtered.length; i += BATCH_SIZE) {
        const batch = filtered.slice(i, i + BATCH_SIZE);
        await dbg.sendCommand("Network.setCookies", { cookies: batch }).catch(() => {});
      }

      // Verify persisted cookies and retry missing ones individually
      const existingRes = (await dbg.sendCommand("Network.getAllCookies")) as {
        cookies?: Array<{ name: string; domain: string; path: string }>;
      };
      const existingKeys = new Set(
        (existingRes.cookies ?? []).map((c) => `${c.domain}|${c.path}|${c.name}`)
      );

      let imported = 0;
      let failed = 0;
      for (const c of filtered) {
        const key = `${c.domain}|${c.path || "/"}|${c.name}`;
        if (existingKeys.has(key)) {
          imported += 1;
          continue;
        }
        try {
          const res = (await dbg.sendCommand("Network.setCookie", c)) as { success?: boolean } | undefined;
          if (res?.success === false) {
            failed += 1;
          } else {
            imported += 1;
          }
        } catch {
          failed += 1;
        }
      }

      await targetSession.cookies.flushStore();
      try {
        dbg.detach();
      } catch {
        // ignore
      }
      return { imported, skipped, failed };
    } finally {
      if (!auxWin.isDestroyed()) auxWin.destroy();
    }
  });
}
