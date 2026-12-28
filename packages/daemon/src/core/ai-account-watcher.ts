import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AiAccountsSnapshot } from "@haoagent/shared";

export interface AiAccountWatchFile {
  file: string;
  // A live SQLite database/WAL can be large and change during a read.
  metadataOnly?: boolean;
}

function fileFingerprint({ file, metadataOnly }: AiAccountWatchFile): string {
  try {
    const stat = fs.statSync(file, { bigint: true });
    if (!stat.isFile()) return "missing";
    if (metadataOnly || stat.size > 8_388_608n) {
      return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    }
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? "unavailable";
  }
}

function snapshotFingerprint(snapshot: AiAccountsSnapshot): string {
  // Ignore usage, quota and timestamps that can change independently of these files.
  const defaults = snapshot.providers.map(({ provider, systemDefaultStatus, systemDefaultConnection, accounts }) => {
    const { quota: _quota, ...auth } = systemDefaultStatus ?? {};
    const managedRoutes = accounts.flatMap(({ id, magpieRoute }) => magpieRoute ? [[id, magpieRoute]] : []);
    return [provider, auth, systemDefaultConnection, managedRoutes];
  });
  return createHash("sha256").update(JSON.stringify(defaults)).digest("hex");
}

export function startAiAccountWatcher(options: {
  files: AiAccountWatchFile[];
  getSnapshot: () => Promise<AiAccountsSnapshot>;
  onChange: (reason: "external" | "system-write") => void;
  debounceMs?: number;
  pollMs?: number;
  watch?: typeof fs.watch;
}): { close: () => void; systemConfigWritten: () => void } {
  const debounceMs = options.debounceMs ?? 500;
  const directories = new Map<string, Set<string>>();
  const normalizeName = (name: string) => process.platform === "win32" ? name.toLowerCase() : name;
  for (const { file } of options.files) {
    const dir = path.dirname(path.resolve(file));
    const names = directories.get(dir) ?? new Set<string>();
    names.add(normalizeName(path.basename(file)));
    directories.set(dir, names);
  }
  const watchers = new Map<string, { watcher: fs.FSWatcher; identity: string; names: Set<string> }>();
  let closed = false;
  let running = false;
  let rescan = false;
  let timer: NodeJS.Timeout | undefined;
  let firstHint: number | undefined;
  let filesFingerprint: string | undefined;
  let lastSnapshot: string | undefined;
  let systemWritesPending = 0;

  async function scan(): Promise<void> {
    if (closed) return;
    if (running) {
      rescan = true;
      return;
    }
    const current = JSON.stringify(options.files.map(fileFingerprint));
    const acknowledgedWrites = systemWritesPending;
    if (current === filesFingerprint && acknowledgedWrites === 0) return;
    const reason = acknowledgedWrites > 0 ? "system-write" : "external";
    running = true;
    try {
      const snapshot = snapshotFingerprint(await options.getSnapshot());
      if (closed) return;
      const changed = lastSnapshot !== undefined && snapshot !== lastSnapshot;
      filesFingerprint = current;
      lastSnapshot = snapshot;
      systemWritesPending -= acknowledgedWrites;
      if (changed || reason === "system-write") options.onChange(reason);
    } catch {
      // Retry on the next hint or poll. External errors may contain credentials.
    } finally {
      running = false;
      if (rescan) {
        rescan = false;
        schedule();
      }
    }
  }

  function schedule(): void {
    if (closed) return;
    const now = Date.now();
    firstHint ??= now;
    clearTimeout(timer);
    timer = setTimeout(() => {
      firstHint = undefined;
      timer = undefined;
      refreshWatches();
      void scan();
    }, Math.max(0, Math.min(debounceMs, firstHint + debounceMs * 3 - now)));
    timer.unref();
  }

  function refreshWatches(): void {
    const desired = new Map<string, { identity: string; names: Set<string> }>();
    function addWatch(dir: string, names: Set<string>): boolean {
      try {
        const stat = fs.statSync(dir, { bigint: true });
        if (!stat.isDirectory()) return false;
        const existing = desired.get(dir);
        if (existing) {
          for (const name of names) existing.names.add(name);
        } else {
          desired.set(dir, { identity: `${stat.dev}:${stat.ino}`, names: new Set(names) });
        }
        return true;
      } catch {
        return false;
      }
    }
    for (const [dir, names] of directories) {
      addWatch(dir, names);
      // Watching the nearest existing parent detects replacement of a watched
      // directory and creation of a directory missing at startup.
      let child = dir;
      for (let parent = path.dirname(child); parent !== child; parent = path.dirname(child)) {
        if (addWatch(parent, new Set([normalizeName(path.basename(child))]))) break;
        child = parent;
      }
    }
    for (const [dir, watch] of watchers) {
      if (desired.get(dir)?.identity === watch.identity) continue;
      watchers.delete(dir);
      watch.watcher.close();
    }
    for (const [dir, target] of desired) {
      const active = watchers.get(dir);
      if (active) {
        active.names = target.names;
        continue;
      }
      try {
        const watcher = (options.watch ?? fs.watch)(dir, { persistent: false }, (_, filename) => {
          if (!filename || watchers.get(dir)?.names.has(normalizeName(filename.toString()))) schedule();
        });
        watchers.set(dir, { watcher, ...target });
        watcher.on("error", () => watcher.close());
        watcher.on("close", () => {
          if (watchers.get(dir)?.watcher === watcher) watchers.delete(dir);
        });
      } catch {
        // The directory can appear later. Polling also covers missed rename events.
      }
    }
  }

  refreshWatches();
  void scan();
  const poll = setInterval(() => {
    refreshWatches();
    if (!timer) void scan();
  }, options.pollMs ?? 10_000);
  poll.unref();
  return {
    systemConfigWritten: () => {
      if (closed) return;
      systemWritesPending++;
      schedule();
    },
    close: () => {
      closed = true;
      clearTimeout(timer);
      clearInterval(poll);
      for (const { watcher } of watchers.values()) watcher.close();
      watchers.clear();
    },
  };
}
