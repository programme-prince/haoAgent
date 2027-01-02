import fs from "node:fs";
import path from "node:path";

const DEFAULT_DEBOUNCE_MS = 180;
const MAX_BATCH_PATHS = 64;

const IGNORED_SEGMENTS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  "__pycache__",
  ".next",
  ".turbo",
  "dist",
  "build",
  ".cache",
  ".parcel-cache",
]);

const IGNORED_BASENAMES: ReadonlySet<string> = new Set([
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini",
]);

export interface WorkspaceFilesChangedBatch {
  rootDir: string;
  paths: string[];
  dirs: string[];
  truncated: boolean;
}

export function shouldIgnoreWatchPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").trim();
  if (!norm) return true;
  const segments = norm.split("/").filter(Boolean);
  if (segments.length === 0) return true;
  for (const seg of segments) {
    if (IGNORED_SEGMENTS.has(seg)) return true;
  }
  const base = segments[segments.length - 1];
  if (IGNORED_BASENAMES.has(base)) return true;
  // Ignore common editor swap/temp files
  if (base.endsWith(".swp") || base.endsWith(".tmp") || base.startsWith(".#")) return true;
  return false;
}

export function normalizeWatchRelPath(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\/+/, "");
}

interface WatchedRootEntry {
  rootDir: string;
  watcher: fs.FSWatcher | null;
  degraded: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  pendingPaths: Set<string>;
  truncated: boolean;
  channels: Set<string>;
}

export interface WorkspaceWatcherManagerOptions {
  debounceMs?: number;
  maxBatchPaths?: number;
  onChange: (channelIds: readonly string[], batch: WorkspaceFilesChangedBatch) => void;
}

/**
 * Cross-platform workspace file watcher with debounce, noise filtering (.git, node_modules, etc.),
 * bounded batch emission, and graceful degradation when recursive `fs.watch` is unavailable
 * (e.g. certain Linux/container kernels or remote SSH workspaces).
 */
export class WorkspaceWatcherManager {
  private readonly entries = new Map<string, WatchedRootEntry>();
  private readonly channelToRoot = new Map<string, string>();
  private readonly debounceMs: number;
  private readonly maxBatchPaths: number;
  private readonly onChange: WorkspaceWatcherManagerOptions["onChange"];
  private closed = false;

  constructor(options: WorkspaceWatcherManagerOptions) {
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.maxBatchPaths = options.maxBatchPaths ?? MAX_BATCH_PATHS;
    this.onChange = options.onChange;
  }

  /** Subscribes a local channel to its workspace root. Safe to call repeatedly. */
  watchChannel(channelId: string, rootDir: string): { active: boolean; degraded: boolean } {
    if (this.closed || !channelId || !rootDir) return { active: false, degraded: true };
    let normalizedRoot = path.resolve(rootDir);
    if (process.platform === "win32") normalizedRoot = normalizedRoot.toLowerCase();

    const prevRoot = this.channelToRoot.get(channelId);
    if (prevRoot && prevRoot !== normalizedRoot) {
      this.unwatchChannel(channelId);
    }
    this.channelToRoot.set(channelId, normalizedRoot);

    let entry = this.entries.get(normalizedRoot);
    if (entry) {
      entry.channels.add(channelId);
      return { active: Boolean(entry.watcher), degraded: entry.degraded };
    }

    entry = {
      rootDir: path.resolve(rootDir),
      watcher: null,
      degraded: false,
      timer: null,
      pendingPaths: new Set(),
      truncated: false,
      channels: new Set([channelId]),
    };
    this.entries.set(normalizedRoot, entry);

    try {
      if (!fs.existsSync(entry.rootDir) || !fs.statSync(entry.rootDir).isDirectory()) {
        entry.degraded = true;
        return { active: false, degraded: true };
      }
      const fsWatcher = fs.watch(entry.rootDir, { recursive: true, persistent: false }, (_eventType, filename) => {
        if (!filename) return;
        const rel = normalizeWatchRelPath(String(filename));
        if (shouldIgnoreWatchPath(rel)) return;
        this.enqueueChange(entry!, rel);
      });
      fsWatcher.on("error", () => {
        // Degrade silently instead of crashing the daemon when OS watcher limits hit.
        entry!.degraded = true;
        try {
          fsWatcher.close();
        } catch {
          // ignore
        }
        entry!.watcher = null;
      });
      entry.watcher = fsWatcher;
      return { active: true, degraded: false };
    } catch {
      entry.degraded = true;
      return { active: false, degraded: true };
    }
  }

  unwatchChannel(channelId: string): void {
    const key = this.channelToRoot.get(channelId);
    if (!key) return;
    this.channelToRoot.delete(channelId);
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.channels.delete(channelId);
    if (entry.channels.size === 0) {
      if (entry.timer) clearTimeout(entry.timer);
      try {
        entry.watcher?.close();
      } catch {
        // ignore
      }
      this.entries.delete(key);
    }
  }

  private enqueueChange(entry: WatchedRootEntry, relPath: string): void {
    if (this.closed) return;
    if (entry.pendingPaths.size >= this.maxBatchPaths) {
      entry.truncated = true;
    } else {
      entry.pendingPaths.add(relPath);
    }
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => this.flush(entry), this.debounceMs);
  }

  private flush(entry: WatchedRootEntry): void {
    entry.timer = null;
    if (this.closed || entry.channels.size === 0 || entry.pendingPaths.size === 0) {
      entry.pendingPaths.clear();
      entry.truncated = false;
      return;
    }
    const paths = Array.from(entry.pendingPaths);
    const truncated = entry.truncated;
    entry.pendingPaths.clear();
    entry.truncated = false;

    const dirSet = new Set<string>();
    for (const p of paths) {
      const idx = p.lastIndexOf("/");
      dirSet.add(idx === -1 ? "" : p.slice(0, idx));
    }
    this.onChange(Array.from(entry.channels), {
      rootDir: entry.rootDir,
      paths,
      dirs: Array.from(dirSet),
      truncated,
    });
  }

  get activeRootCount(): number {
    return this.entries.size;
  }

  close(): void {
    this.closed = true;
    for (const entry of this.entries.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      try {
        entry.watcher?.close();
      } catch {
        // ignore
      }
    }
    this.entries.clear();
    this.channelToRoot.clear();
  }
}
