/**
 * Auto-save hold lock (modeled after Orca's `editor-autosave-holds.ts`).
 * Pauses automatic saving while a Bot or external tool holds/writes a file in that
 * channel/workspace so auto-save never clobbers in-flight changes.
 * Holds auto-expire after 120s to avoid deadlocking the editor permanently.
 */
export const MAX_AUTOSAVE_HOLD_MS = 120_000;

interface HoldEntry {
  holderId: string;
  expiresAt: number;
}

class AutoSaveHoldRegistry {
  private readonly holds = new Map<string, Map<string, HoldEntry>>();
  private readonly listeners = new Set<() => void>();

  acquire(scopeKey: string, holderId: string, ttlMs = MAX_AUTOSAVE_HOLD_MS): () => void {
    const safeTtl = Math.max(100, Math.min(ttlMs, MAX_AUTOSAVE_HOLD_MS));
    let map = this.holds.get(scopeKey);
    if (!map) {
      map = new Map();
      this.holds.set(scopeKey, map);
    }
    map.set(holderId, { holderId, expiresAt: Date.now() + safeTtl });
    this.emit();
    return () => this.release(scopeKey, holderId);
  }

  release(scopeKey: string, holderId: string): void {
    const map = this.holds.get(scopeKey);
    if (!map) return;
    if (map.delete(holderId)) {
      if (map.size === 0) this.holds.delete(scopeKey);
      this.emit();
    }
  }

  isHeld(scopeKey: string, now = Date.now()): boolean {
    const map = this.holds.get(scopeKey);
    if (!map || map.size === 0) return false;
    let active = false;
    for (const [id, entry] of map) {
      if (now >= entry.expiresAt) {
        map.delete(id);
      } else {
        active = true;
      }
    }
    if (map.size === 0) this.holds.delete(scopeKey);
    return active;
  }

  clear(): void {
    if (this.holds.size === 0) return;
    this.holds.clear();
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
        // isolate subscriber errors
      }
    }
  }
}

export const autoSaveHolds = new AutoSaveHoldRegistry();
