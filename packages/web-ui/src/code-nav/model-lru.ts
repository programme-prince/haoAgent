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
 * Bounded LRU store for Monaco `ICodeEditorViewState` so switching tabs preserves
 * scroll offset, cursor position, selection, and fold state.
 */
export class EditorViewStateCache {
  private readonly states = new Map<string, MonacoEditorNS.ICodeEditorViewState>();

  constructor(private readonly maxEntries = DEFAULT_MAX_VIEW_STATES) {}

  save(key: string, viewState: MonacoEditorNS.ICodeEditorViewState | null | undefined): void {
    if (!key || !viewState) return;
    this.states.delete(key);
    this.states.set(key, viewState);
    while (this.states.size > this.maxEntries) {
      const oldest = this.states.keys().next().value;
      if (oldest === undefined) break;
      this.states.delete(oldest);
    }
  }

  get(key: string): MonacoEditorNS.ICodeEditorViewState | null {
    const state = this.states.get(key);
    if (!state) return null;
    this.states.delete(key);
    this.states.set(key, state);
    return state;
  }

  delete(key: string): void {
    this.states.delete(key);
  }

  clear(): void {
    this.states.clear();
  }
}

export const globalModelLru = new MonacoModelLruCache();
export const globalViewStateCache = new EditorViewStateCache();
