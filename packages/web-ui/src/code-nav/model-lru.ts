import type { editor as MonacoEditorNS } from "monaco-editor";

export const DEFAULT_MAX_LRU_MODELS = 30;
export const DEFAULT_MAX_VIEW_STATES = 120;

interface ModelLruEntry {
  modelPath: string;
  dispose: () => void;
  pinned: boolean;
}

/**
 * Bounded LRU cache for Monaco background/peek models.
 * Attached or dirty models are marked `pinned` so eviction never destroys active editing state.
 */
export class MonacoModelLruCache {
  private readonly entries = new Map<string, ModelLruEntry>();

  constructor(private readonly maxModels = DEFAULT_MAX_LRU_MODELS) {}

  get size(): number {
    return this.entries.size;
  }

  has(modelPath: string): boolean {
    return this.entries.has(modelPath);
  }

  touch(modelPath: string, dispose: () => void, pinned = false): void {
    const existing = this.entries.get(modelPath);
    if (existing) {
      this.entries.delete(modelPath);
      this.entries.set(modelPath, { modelPath, dispose, pinned: pinned || existing.pinned });
    } else {
      this.entries.set(modelPath, { modelPath, dispose, pinned });
    }
    this.evict();
  }

  setPinned(modelPath: string, pinned: boolean): void {
    const existing = this.entries.get(modelPath);
    if (!existing) return;
    existing.pinned = pinned;
    if (!pinned) this.evict();
  }

  remove(modelPath: string, invokeDispose = true): boolean {
    const existing = this.entries.get(modelPath);
    if (!existing) return false;
    this.entries.delete(modelPath);
    if (invokeDispose) {
      try {
        existing.dispose();
      } catch {
        // Model may already be disposed.
      }
    }
    return true;
  }

  private evict(): void {
    if (this.entries.size <= this.maxModels) return;
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.maxModels) break;
      if (entry.pinned) continue;
      this.entries.delete(key);
      try {
        entry.dispose();
      } catch {
        // Ignore already-disposed models.
      }
    }
  }

  clear(): void {
    for (const entry of this.entries.values()) {
      try {
        entry.dispose();
      } catch {
        // Ignore already-disposed models.
      }
    }
    this.entries.clear();
  }
}

/**
 * Bounded LRU store for Monaco `ICodeEditorViewState` so switching tabs (and even reloads)
 * preserves scroll offset, cursor position, selection, and fold state.
 * Writes are throttled (150ms) to localStorage with a bounded 60-entry JSON payload.
 */
const VIEW_STATE_STORAGE_KEY = "haoagent.monaco.viewStates.v1";
const MAX_PERSISTED_VIEW_STATES = 60;

export class EditorViewStateCache {
  private readonly states = new Map<string, MonacoEditorNS.ICodeEditorViewState>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private hydrated = false;

  constructor(private readonly maxEntries = DEFAULT_MAX_VIEW_STATES, private readonly persist = false) {}

  private hydrate(): void {
    if (this.hydrated || !this.persist) return;
    this.hydrated = true;
    try {
      const raw = globalThis.localStorage?.getItem(VIEW_STATE_STORAGE_KEY);
      if (!raw) return;
      const entries = JSON.parse(raw) as Array<[string, MonacoEditorNS.ICodeEditorViewState]>;
      if (!Array.isArray(entries)) return;
      for (const [key, state] of entries) {
        if (typeof key === "string" && state && typeof state === "object") {
          this.states.set(key, state);
        }
      }
    } catch {
      // Ignore corrupt or unavailable localStorage.
    }
  }

  private schedulePersist(): void {
    if (!this.persist || this.persistTimer !== null) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      try {
        const list = Array.from(this.states.entries()).slice(-MAX_PERSISTED_VIEW_STATES);
        globalThis.localStorage?.setItem(VIEW_STATE_STORAGE_KEY, JSON.stringify(list));
      } catch {
        // Ignore storage quota errors.
      }
    }, 150);
  }

  save(key: string, viewState: MonacoEditorNS.ICodeEditorViewState | null | undefined): void {
    if (!key || !viewState) return;
    this.hydrate();
    this.states.delete(key);
    this.states.set(key, viewState);
    while (this.states.size > this.maxEntries) {
      const oldest = this.states.keys().next().value;
      if (oldest === undefined) break;
      this.states.delete(oldest);
    }
    this.schedulePersist();
  }

  get(key: string): MonacoEditorNS.ICodeEditorViewState | null {
    this.hydrate();
    const state = this.states.get(key);
    if (!state) return null;
    this.states.delete(key);
    this.states.set(key, state);
    return state;
  }

  delete(key: string): void {
    this.hydrate();
    this.states.delete(key);
    this.schedulePersist();
  }

  clear(): void {
    this.states.clear();
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.persist) {
      try {
        globalThis.localStorage?.removeItem(VIEW_STATE_STORAGE_KEY);
      } catch {
        // ignore
      }
    }
  }
}

export const globalModelLru = new MonacoModelLruCache();
export const globalViewStateCache = new EditorViewStateCache(DEFAULT_MAX_VIEW_STATES, true);
