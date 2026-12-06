import path from "node:path";
import chokidar, { type FSWatcher } from "chokidar";
import type { BotMemoryStore } from "./store.js";

/**
 * 监听 ~/.haoagent/bots/<botId>/MEMORY.md 的人工变更并自动增量同步 FTS5 索引
 */
export class MemoryFileWatcher {
  private watcher: FSWatcher | null = null;

  constructor(
    private readonly botsRootDir: string,
    private readonly store: BotMemoryStore,
    private readonly onSynced?: (botId: string, synced: number) => void
  ) {}

  start(): void {
    if (this.watcher) return;
    const globPattern = path.join(this.botsRootDir, "*", "MEMORY.md");
    this.watcher = chokidar.watch(globPattern, {
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 50 },
    });

    const handleChange = (filePath: string) => {
      const botId = path.basename(path.dirname(filePath));
      if (!botId) return;
      const { synced } = this.store.syncFromMarkdown(botId);
      this.onSynced?.(botId, synced);
    };

    this.watcher.on("change", handleChange);
    this.watcher.on("add", handleChange);
  }

  async stop(): Promise<void> {
    if (!this.watcher) return;
    await this.watcher.close();
    this.watcher = null;
  }
}
