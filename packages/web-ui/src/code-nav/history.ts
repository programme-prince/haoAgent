import type { NavHistoryEntry } from "./types.js";

const DEFAULT_MAX_HISTORY = 100;

function sameLocation(a: NavHistoryEntry, b: NavHistoryEntry): boolean {
  return (
    a.channelId === b.channelId &&
    a.scope === b.scope &&
    a.relPath === b.relPath &&
    a.line === b.line &&
    a.column === b.column
  );
}

/**
 * Bounded Back/Forward navigation stack modeled after IDE / Orca navigation history.
 * Supports Alt+Left / Alt+Right and mouse side buttons (buttons 3 / 4).
 */
export class NavHistoryStack {
  private entries: NavHistoryEntry[] = [];
  private cursor = -1;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly maxEntries = DEFAULT_MAX_HISTORY) {}

  get canGoBack(): boolean {
    return this.cursor > 0;
  }

  get canGoForward(): boolean {
    return this.cursor >= 0 && this.cursor < this.entries.length - 1;
  }

  get current(): NavHistoryEntry | null {
    return this.cursor >= 0 ? this.entries[this.cursor] ?? null : null;
  }

  get size(): number {
    return this.entries.length;
  }

  push(entry: NavHistoryEntry): void {
    const existing = this.current;
    if (existing && sameLocation(existing, entry)) return;

    // Discard any forward entries when navigating to a new location.
    if (this.cursor < this.entries.length - 1) {
      this.entries = this.entries.slice(0, this.cursor + 1);
    }
    this.entries.push({ ...entry });
    if (this.entries.length > this.maxEntries) {
      const overflow = this.entries.length - this.maxEntries;
      this.entries.splice(0, overflow);
    }
    this.cursor = this.entries.length - 1;
    this.emit();
  }

  back(): NavHistoryEntry | null {
    if (!this.canGoBack) return null;
    this.cursor -= 1;
    this.emit();
    return { ...this.entries[this.cursor] };
  }

  forward(): NavHistoryEntry | null {
    if (!this.canGoForward) return null;
    this.cursor += 1;
    this.emit();
    return { ...this.entries[this.cursor] };
  }

  clear(): void {
    if (this.entries.length === 0 && this.cursor === -1) return;
    this.entries = [];
    this.cursor = -1;
    this.emit();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors.
      }
    }
  }
}

export const globalNavHistory = new NavHistoryStack();
