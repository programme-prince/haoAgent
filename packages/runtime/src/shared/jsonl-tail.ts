import fs from "node:fs";

interface JsonlSnapshot<TState> {
  offset: number;
  size: number;
  mtime: number;
  ino: number;
  state: TState;
}

/**
 * Incremental JSONL tail reader with an inode/size/mtime LRU cache.
 * Consumes only newline-terminated lines so half-written UTF-8 records are safely deferred.
 */
export class IncrementalJsonlReader<TState, TContext = undefined> {
  private readonly snapshots = new Map<string, JsonlSnapshot<TState>>();

  constructor(
    private readonly options: {
      maxEntries?: number;
      createInitial: () => TState;
      cloneState: (state: TState) => TState;
      applyEntry: (state: TState, entry: Record<string, unknown>, context: TContext) => void;
    }
  ) {}

  async read(file: string, context: TContext): Promise<TState | null> {
    try {
      const stat = await fs.promises.stat(file);
      const cached = this.snapshots.get(file);
      if (cached?.ino === stat.ino && cached.size === stat.size && cached.mtime === stat.mtimeMs) {
        return cached.state;
      }

      const append = Boolean(cached && cached.ino === stat.ino && stat.size > cached.size);
      const start = append && cached ? cached.offset : 0;
      const state =
        append && cached ? this.options.cloneState(cached.state) : this.options.createInitial();

      let offset = start;
      if (start < stat.size) {
        const stream = fs.createReadStream(file, { start, end: stat.size - 1 });
        let fragments: Buffer[] = [];
        for await (const chunk of stream) {
          const bytes: Buffer = chunk;
          let from = 0;
          let end: number;
          while ((end = bytes.indexOf(10, from)) !== -1) {
            const tail = bytes.subarray(from, end);
            const line = fragments.length ? Buffer.concat([...fragments, tail]) : tail;
            fragments = [];
            try {
              const entry = JSON.parse(line.toString("utf8")) as unknown;
              if (entry && typeof entry === "object") {
                this.options.applyEntry(state, entry as Record<string, unknown>, context);
              }
            } catch {
              // Ignore malformed/incomplete lines, preserving prior state.
            }
            offset += line.length + 1;
            from = end + 1;
          }
          if (from < bytes.length) fragments.push(bytes.subarray(from));
        }
      }

      const maxEntries = this.options.maxEntries ?? 64;
      if (this.snapshots.size >= maxEntries) {
        const oldest = this.snapshots.keys().next().value;
        if (oldest !== undefined) this.snapshots.delete(oldest);
      }
      this.snapshots.set(file, { offset, size: stat.size, mtime: stat.mtimeMs, ino: stat.ino, state });
      return state;
    } catch {
      return null;
    }
  }
}
