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
  const defaults = snapshot.providers.map(({ provider, systemDefaultStatus, systemDefaultConnection }) => {
    const { quota: _quota, ...auth } = systemDefaultStatus ?? {};
    return [provider, auth, systemDefaultConnection];
  });
  return createHash("sha256").update(JSON.stringify(defaults)).digest("hex");
}

export function startAiAccountWatcher(options: {
  files: AiAccountWatchFile[];
  getSnapshot: () => Promise<AiAccountsSnapshot>;
  onChange: () => void;
  debounceMs?: number;
  pollMs?: number;
  watch?: typeof fs.watch;
}): { close: () => void } {
  const debounceMs = options.debounceMs ?? 500;
  const directories = new Map<string, Set<string>>();
  for (const { file } of options.files) {
    const dir = path.dirname(file);
    const names = directories.get(dir) ?? new Set<string>();
    names.add(path.basename(file));
    directories.set(dir, names);
  }
  const watchers = new Map<string, fs.FSWatcher>();
  let closed = false;
  let running = false;
  let rescan = false;
  let timer: NodeJS.Timeout | undefined;
  let firstHint: number | undefined;
  let filesFingerprint: string | undefined;
  let lastSnapshot: string | undefined;

  async function scan(): Promise<void> {
    if (closed) return;
    if (running) {
      rescan = true;
      return;
    }
    const current = JSON.stringify(options.files.map(fileFingerprint));
    if (current === filesFingerprint) return;
    running = true;
    try {
      const snapshot = snapshotFingerprint(await options.getSnapshot());
      if (closed) return;
      const changed = lastSnapshot !== undefined && snapshot !== lastSnapshot;
      filesFingerprint = current;
      lastSnapshot = snapshot;
      if (changed) options.onChange();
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
    for (const [dir, names] of directories) {
      if (watchers.has(dir)) continue;
      try {
        const watcher = (options.watch ?? fs.watch)(dir, { persistent: false }, (_, filename) => {
          if (!filename || names.has(filename.toString())) schedule();
        });
        watchers.set(dir, watcher);
        watcher.on("error", () => watcher.close());
        watcher.on("close", () => {
          if (watchers.get(dir) === watcher) watchers.delete(dir);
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
    close: () => {
      closed = true;
      clearTimeout(timer);
      clearInterval(poll);
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
    },
  };
}
