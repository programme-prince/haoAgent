import { dtCurrent } from "../desktop-locale.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export class BrowserDbLockedError extends Error {
  readonly code = "BROWSER_DB_LOCKED";
  constructor(browserName: string) {
    super(dtCurrent("browserImport.dbLocked", { browser: browserName }));
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isLockError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
}

function copyFileWithRetry(src: string, dst: string, maxRetries = 5): void {
  let lastErr: unknown;
  for (let i = 0; i < maxRetries; i += 1) {
    try {
      fs.copyFileSync(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      if (!isLockError(err) || i === maxRetries - 1) throw err;
      sleepSync(80 * (i + 1));
    }
  }
  throw lastErr;
}

/**
 * Safely copies a SQLite DB (plus optional -wal, NEVER -shm) into an isolated
 * temp directory, opens it strictly read-only with hardened PRAGMAs via
 * Node's built-in `node:sqlite`, executes `fn`, and deletes the temp directory.
 */
export function withReadOnlySqliteSnapshot<T>(
  dbPath: string,
  browserName: string,
  fn: (db: DatabaseSync) => T
): T {
  const tmpDir = path.join(os.tmpdir(), `haoagent-browser-import-${crypto.randomUUID()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  const dstDb = path.join(tmpDir, path.basename(dbPath));
  let db: DatabaseSync | null = null;
  try {
    try {
      copyFileWithRetry(dbPath, dstDb);
      const walSrc = `${dbPath}-wal`;
      if (fs.existsSync(walSrc)) {
        copyFileWithRetry(walSrc, `${dstDb}-wal`, 2);
      }
    } catch (err) {
      if (isLockError(err)) {
        throw new BrowserDbLockedError(browserName);
      }
      throw err;
    }

    db = new DatabaseSync(dstDb, { readOnly: true, readBigInts: true });
    db.exec("PRAGMA query_only = ON;");
    db.exec("PRAGMA trusted_schema = OFF;");
    return fn(db);
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
}
